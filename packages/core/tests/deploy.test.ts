import { afterEach, describe, expect, it } from 'vitest'
import { createClient, deployStack } from '@railyard-ts/core'
import type { StackSpec } from '@railyard-ts/core'
import { edges, fakeRailway } from './fake-railway.ts'
import type { Handler } from './fake-railway.ts'

type Input = Record<string, unknown>

/** A Railway project in memory: the fake server reads and changes it. */
function railwayState() {
  const state = {
    services: [] as {
      id: string
      name: string
      image?: string
      repo?: string
      branch?: string
      autoDeploy: boolean
      vars: Input
    }[],
    volumes: [] as { id: string; serviceId: string; mountPath: string }[],
    serviceDomains: [] as { id: string; serviceId: string; domain: string }[],
    customDomains: [] as { id: string; serviceId: string; domain: string }[],
    deploys: [] as string[],
  }
  const service = (id: unknown) => state.services.find(s => s.id === id)!
  const counts: Record<string, number> = {}
  const id = (prefix: string) => `${prefix}${(counts[prefix] = (counts[prefix] ?? 0) + 1)}`
  const handlers = {
    project: () => ({
      id: 'p1',
      name: 'bench',
      environments: edges([{ id: 'e1', name: 'production', isEphemeral: false }]),
      services: edges(state.services.map(({ id, name }) => ({ id, name }))),
    }),
    serviceCreate: ({ input }: Input) => {
      const { name, source, variables, branch } = input as {
        name: string
        source: { image?: string; repo?: string }
        variables?: Input
        branch?: string
      }
      // A repo service gets a deploy trigger on its branch, or on main.
      const created = {
        id: id('s'),
        name,
        ...source,
        ...(source.repo && { branch: branch ?? 'main' }),
        autoDeploy: true,
        vars: { ...variables },
      }
      state.services.push(created)
      return { id: created.id, name }
    },
    serviceInstance: ({ serviceId }: Input) => {
      const { image, repo } = service(serviceId)
      return { source: { image: image ?? null, repo: repo ?? null } }
    },
    serviceInstanceUpdate: ({ serviceId, input }: Input) => {
      Object.assign(service(serviceId), (input as { source: Input }).source)
      return true
    },
    deploymentTriggers: ({ serviceId }: Input) => {
      const { id, repo, branch } = service(serviceId)
      return edges(repo ? [{ id: `t-${id}`, repository: repo, branch }] : [])
    },
    deploymentTriggerUpdate: ({ id, input }: Input) => {
      const target = state.services.find(s => `t-${s.id}` === id)!
      target.branch = (input as { branch: string }).branch
      return { id }
    },
    serviceConnect: ({ id, input }: Input) => {
      const { repo, branch } = input as { repo: string; branch: string }
      Object.assign(service(id), { repo, branch, image: undefined })
      return { id, name: service(id).name }
    },
    serviceInstanceAutoDeployStatus: ({ serviceId }: Input) => ({
      enabled: service(serviceId).autoDeploy,
    }),
    serviceInstanceAutoDeployUpdate: ({ input }: Input) => {
      const { serviceId, enabled } = input as { serviceId: string; enabled: boolean }
      service(serviceId).autoDeploy = enabled
      return { enabled }
    },
    variables: ({ serviceId }: Input) => service(serviceId).vars,
    variableCollectionUpsert: ({ input }: Input) => {
      const { serviceId, variables, skipDeploys } = input as Input
      expect(skipDeploys).toBe(true)
      Object.assign(service(serviceId).vars, variables)
      return true
    },
    environment: () => ({
      volumeInstances: edges(state.volumes.map(v => ({ ...v, volumeId: `v-${v.id}` }))),
    }),
    volumeCreate: ({ input }: Input) => {
      const { serviceId, mountPath } = input as { serviceId: string; mountPath: string }
      state.volumes.push({ id: id('vi'), serviceId, mountPath })
      return { id: id('v'), name: 'volume' }
    },
    domains: ({ serviceId }: Input) => ({
      serviceDomains: state.serviceDomains.filter(d => d.serviceId === serviceId),
      customDomains: state.customDomains.filter(d => d.serviceId === serviceId),
    }),
    serviceDomainCreate: ({ input }: Input) => {
      const { serviceId } = input as { serviceId: string }
      const domain = {
        id: id('sd'),
        serviceId,
        domain: `${service(serviceId).name}.up.railway.app`,
      }
      state.serviceDomains.push(domain)
      return domain
    },
    customDomainCreate: ({ input }: Input) => {
      const { serviceId, domain } = input as { serviceId: string; domain: string }
      const created = { id: id('cd'), serviceId, domain }
      state.customDomains.push(created)
      return created
    },
    serviceInstanceDeployV2: ({ serviceId }: Input) => {
      state.deploys.push(serviceId as string)
      return `d${state.deploys.length}`
    },
  }
  return { state, handlers }
}

/** The Benchdog stack: ClickHouse with a volume, and the OTel Collector with a public domain. */
const benchdog = (image = 'clickhouse/clickhouse-server:25.3'): StackSpec => ({
  projectId: 'p1',
  environmentId: 'e1',
  services: {
    clickhouse: {
      image,
      variables: { CLICKHOUSE_DB: 'benchdog' },
      volume: { mountPath: '/var/lib/clickhouse' },
    },
    collector: {
      image: 'otel/opentelemetry-collector-contrib:0.120.0',
      variables: { CLICKHOUSE_URL: 'http://clickhouse.railway.internal:8123' },
      domain: { port: 4318, custom: 'otel.example.com' },
    },
  },
})

const MUTATIONS = [
  'serviceCreate',
  'serviceInstanceUpdate',
  'variableCollectionUpsert',
  'volumeCreate',
  'serviceDomainCreate',
  'customDomainCreate',
  'serviceInstanceDeployV2',
  'deploymentTriggerUpdate',
  'serviceConnect',
  'serviceInstanceAutoDeployUpdate',
]

let server: Awaited<ReturnType<typeof fakeRailway>> | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

/**
 * Start the fake server. `deploy` deploys a stack and gives the result of its first service.
 * `mutations` gives the changes that the last `deploy` sent to Railway, in order.
 */
async function start(handlers: Record<string, Handler>) {
  const { calls, endpoint } = (server = await fakeRailway(handlers))
  const railway = createClient({ token: 't', endpoint })
  let before = 0
  return {
    deploy: async (services: StackSpec['services']) => {
      before = calls.length
      const spec = { projectId: 'p1', environmentId: 'e1', services }
      return (await deployStack(railway, spec)).services[0]!
    },
    mutations: () =>
      calls
        .slice(before)
        .flatMap(call => call.fields)
        .filter(field => MUTATIONS.includes(field)),
  }
}

describe('deployStack', () => {
  it('creates each service, its volume and its domains, then deploys it', async () => {
    const { state, handlers } = railwayState()
    server = await fakeRailway(handlers)
    const railway = createClient({ token: 't', endpoint: server.endpoint })

    const result = await deployStack(railway, benchdog())

    expect(state.services.map(s => [s.name, s.image, s.vars])).toEqual([
      ['clickhouse', 'clickhouse/clickhouse-server:25.3', { CLICKHOUSE_DB: 'benchdog' }],
      [
        'collector',
        'otel/opentelemetry-collector-contrib:0.120.0',
        { CLICKHOUSE_URL: 'http://clickhouse.railway.internal:8123' },
      ],
    ])
    expect(state.volumes).toMatchObject([{ serviceId: 's1', mountPath: '/var/lib/clickhouse' }])
    expect(state.serviceDomains.map(d => d.domain)).toEqual(['collector.up.railway.app'])
    expect(state.customDomains.map(d => d.domain)).toEqual(['otel.example.com'])
    expect(state.deploys).toEqual(['s1', 's2'])
    expect(result.services).toEqual([
      {
        name: 'clickhouse',
        serviceId: 's1',
        changes: ['create', 'volume'],
        deploymentId: 'd1',
        url: null,
      },
      {
        name: 'collector',
        serviceId: 's2',
        changes: ['create', 'service domain', 'custom domain'],
        deploymentId: 'd2',
        url: 'https://otel.example.com',
      },
    ])
  })

  it('changes nothing on a second run with the same spec', async () => {
    const { state, handlers } = railwayState()
    server = await fakeRailway(handlers)
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    await deployStack(railway, benchdog())
    const before = server.calls.length

    const result = await deployStack(railway, benchdog())

    const second = server.calls.slice(before).flatMap(call => call.fields)
    expect(second.filter(field => MUTATIONS.includes(field))).toEqual([])
    expect(result.services.map(s => [s.name, s.changes, s.deploymentId])).toEqual([
      ['clickhouse', [], null],
      ['collector', [], null],
    ])
    expect(state.deploys).toHaveLength(2)
  })

  it('updates a changed image and changed variables, then deploys once', async () => {
    const { state, handlers } = railwayState()
    server = await fakeRailway(handlers)
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    await deployStack(railway, benchdog())
    const before = server.calls.length

    const spec = benchdog('clickhouse/clickhouse-server:25.8')
    spec.services.clickhouse!.variables = { CLICKHOUSE_DB: 'benchdog', CLICKHOUSE_USER: 'bench' }
    const result = await deployStack(railway, spec)

    const second = server.calls.slice(before).flatMap(call => call.fields)
    expect(second.filter(field => MUTATIONS.includes(field))).toEqual([
      'serviceInstanceUpdate',
      'variableCollectionUpsert',
      'serviceInstanceDeployV2',
    ])
    expect(server.calls.find(c => c.fields[0] === 'variableCollectionUpsert')!.variables).toEqual({
      input: {
        projectId: 'p1',
        environmentId: 'e1',
        serviceId: 's1',
        variables: { CLICKHOUSE_USER: 'bench' },
        skipDeploys: true,
      },
    })
    expect(state.services[0]!.image).toBe('clickhouse/clickhouse-server:25.8')
    expect(result.services[0]!.changes).toEqual(['source', 'variables'])
    expect(state.deploys).toEqual(['s1', 's2', 's1'])
  })

  it('refuses a service with no image and no repo', async () => {
    const railway = createClient({ token: 't', endpoint: 'http://127.0.0.1:1' })
    await expect(
      deployStack(railway, { projectId: 'p1', environmentId: 'e1', services: { web: {} } }),
    ).rejects.toThrow(/web: set image or repo/)
  })

  it('refuses a branch on an image service', async () => {
    const railway = createClient({ token: 't', endpoint: 'http://127.0.0.1:1' })
    await expect(
      deployStack(railway, {
        projectId: 'p1',
        environmentId: 'e1',
        services: { web: { image: 'nginx:1', branch: 'main' } },
      }),
    ).rejects.toThrow(/web: branch and autoDeploy need a repo/)
  })

  describe('a repo service on a branch', () => {
    const collector = (branch: string, autoDeploy?: boolean): StackSpec => ({
      projectId: 'p1',
      environmentId: 'e1',
      services: {
        collector: {
          repo: 'joegaudet/benchdog',
          branch,
          ...(autoDeploy !== undefined && { autoDeploy }),
        },
      },
    })

    it('creates the service on the branch, with auto-deploy off', async () => {
      const { state, handlers } = railwayState()
      server = await fakeRailway(handlers)
      const railway = createClient({ token: 't', endpoint: server.endpoint })

      const result = await deployStack(railway, collector('release', false))

      expect(server.calls.find(c => c.fields[0] === 'serviceCreate')!.variables.input).toEqual({
        projectId: 'p1',
        environmentId: 'e1',
        name: 'collector',
        source: { repo: 'joegaudet/benchdog' },
        branch: 'release',
      })
      expect(state.services[0]).toMatchObject({ branch: 'release', autoDeploy: false })
      expect(result.services[0]!.changes).toEqual(['create', 'auto-deploy'])
    })

    it('changes nothing on a second run with the same branch', async () => {
      const { handlers } = railwayState()
      server = await fakeRailway(handlers)
      const railway = createClient({ token: 't', endpoint: server.endpoint })
      await deployStack(railway, collector('release', false))
      const before = server.calls.length

      const result = await deployStack(railway, collector('release', false))

      const second = server.calls.slice(before).flatMap(call => call.fields)
      expect(second.filter(field => MUTATIONS.includes(field))).toEqual([])
      expect(server.calls.slice(before).some(c => /^\s*mutation/.test(c.query))).toBe(false)
      expect(result.services[0]!.changes).toEqual([])
    })

    it('moves the deploy trigger to a new branch, then deploys once', async () => {
      const { state, handlers } = railwayState()
      server = await fakeRailway(handlers)
      const railway = createClient({ token: 't', endpoint: server.endpoint })
      await deployStack(railway, collector('release'))
      const before = server.calls.length

      const result = await deployStack(railway, collector('release-2'))

      const second = server.calls.slice(before).flatMap(call => call.fields)
      expect(second.filter(field => MUTATIONS.includes(field))).toEqual([
        'deploymentTriggerUpdate',
        'serviceInstanceDeployV2',
      ])
      expect(state.services[0]!.branch).toBe('release-2')
      expect(result.services[0]!.changes).toEqual(['branch'])
    })

    it('connects an image service to the repo and the branch', async () => {
      const { state, handlers } = railwayState()
      server = await fakeRailway(handlers)
      const railway = createClient({ token: 't', endpoint: server.endpoint })
      await deployStack(railway, {
        projectId: 'p1',
        environmentId: 'e1',
        services: { collector: { image: 'otel/opentelemetry-collector-contrib:0.120.0' } },
      })
      const before = server.calls.length

      const result = await deployStack(railway, collector('release'))

      const second = server.calls.slice(before).flatMap(call => call.fields)
      expect(second.filter(field => MUTATIONS.includes(field))).toEqual([
        'serviceConnect',
        'serviceInstanceDeployV2',
      ])
      expect(state.services[0]).toMatchObject({ repo: 'joegaudet/benchdog', branch: 'release' })
      expect(result.services[0]!.changes).toEqual(['source'])
    })

    it('connects the service to a different repo', async () => {
      const { state, handlers } = railwayState()
      const { deploy, mutations } = await start(handlers)
      await deploy({ collector: { repo: 'joegaudet/benchdog' } })

      const { changes } = await deploy({ collector: { repo: 'joegaudet/kiln' } })

      expect(mutations()).toEqual(['serviceConnect', 'serviceInstanceDeployV2'])
      expect(state.services[0]!.repo).toBe('joegaudet/kiln')
      expect(changes).toEqual(['source'])
    })

    it('keeps the branch of the service when the spec has no branch', async () => {
      const { state, handlers } = railwayState()
      const { deploy, mutations } = await start(handlers)
      await deploy({ collector: { repo: 'joegaudet/benchdog', branch: 'release' } })

      const { changes } = await deploy({ collector: { repo: 'joegaudet/benchdog' } })

      expect(mutations()).toEqual([])
      expect(state.services[0]!.branch).toBe('release')
      expect(changes).toEqual([])
    })

    it('moves the trigger of the repo of the spec, not the trigger of a different repo', async () => {
      const { handlers } = railwayState()
      const moved: Input[] = []
      const { deploy } = await start({
        ...handlers,
        deploymentTriggers: () =>
          edges([
            { id: 't-docs', repository: 'joegaudet/docs', branch: 'main' },
            { id: 't-benchdog', repository: 'joegaudet/benchdog', branch: 'main' },
          ]),
        deploymentTriggerUpdate: variables => {
          moved.push(variables)
          return { id: variables.id }
        },
      })
      await deploy({ collector: { repo: 'joegaudet/benchdog' } })

      const { changes } = await deploy({
        collector: { repo: 'joegaudet/benchdog', branch: 'release' },
      })

      expect(moved).toEqual([{ id: 't-benchdog', input: { branch: 'release' } }])
      expect(changes).toEqual(['branch'])
    })

    it('connects the repo again when the service has no trigger', async () => {
      const { state, handlers } = railwayState()
      const { deploy, mutations } = await start({
        ...handlers,
        deploymentTriggers: () => edges([]),
      })
      await deploy({ collector: { repo: 'joegaudet/benchdog' } })

      const { changes } = await deploy({
        collector: { repo: 'joegaudet/benchdog', branch: 'release' },
      })

      expect(mutations()).toEqual(['serviceConnect', 'serviceInstanceDeployV2'])
      expect(state.services[0]!.branch).toBe('release')
      expect(changes).toEqual(['branch'])
    })

    it('changes auto-deploy on an existing service with no deploy', async () => {
      const { state, handlers } = railwayState()
      const { deploy, mutations } = await start(handlers)
      await deploy({ collector: { repo: 'joegaudet/benchdog' } })

      const { changes, deploymentId } = await deploy({
        collector: { repo: 'joegaudet/benchdog', autoDeploy: false },
      })

      expect(mutations()).toEqual(['serviceInstanceAutoDeployUpdate'])
      expect(state.services[0]!.autoDeploy).toBe(false)
      expect(changes).toEqual(['auto-deploy'])
      expect(deploymentId).toBeNull()
    })
  })

  it('refuses autoDeploy on an image service', async () => {
    const { handlers } = railwayState()
    const { deploy } = await start(handlers)
    await expect(deploy({ web: { image: 'nginx:1', autoDeploy: false } })).rejects.toThrow(
      /web: branch and autoDeploy need a repo/,
    )
  })

  it('sets the image of an existing service that has no source', async () => {
    const { state, handlers } = railwayState()
    state.services.push({ id: 's9', name: 'web', autoDeploy: true, vars: {} })
    const { deploy } = await start({ ...handlers, serviceInstance: () => ({ source: null }) })

    const { changes } = await deploy({ web: { image: 'nginx:1' } })

    expect(state.services[0]!.image).toBe('nginx:1')
    expect(changes).toEqual(['source'])
  })

  describe('the volume of a service', () => {
    it('is created when a different service has a volume on the same path', async () => {
      const { state, handlers } = railwayState()
      const { deploy } = await start(handlers)
      await deploy({ postgres: { image: 'postgres:17', volume: { mountPath: '/data' } } })

      const { changes } = await deploy({
        redis: { image: 'redis:8', volume: { mountPath: '/data' } },
      })

      expect(changes).toEqual(['create', 'volume'])
      expect(state.volumes.map(v => [v.serviceId, v.mountPath])).toEqual([
        ['s1', '/data'],
        ['s2', '/data'],
      ])
    })

    it('is created when the service has a volume on a different path only', async () => {
      const { state, handlers } = railwayState()
      const { deploy } = await start(handlers)
      await deploy({ redis: { image: 'redis:8', volume: { mountPath: '/old' } } })

      const { changes } = await deploy({
        redis: { image: 'redis:8', volume: { mountPath: '/data' } },
      })

      expect(changes).toEqual(['volume'])
      expect(state.volumes.map(v => v.mountPath)).toEqual(['/old', '/data'])
    })
  })

  describe('the domains of a service', () => {
    const inputOf = (field: string) =>
      server!.calls.find(call => call.fields[0] === field)!.variables.input

    it('send their traffic to the port of the spec', async () => {
      const { handlers } = railwayState()
      const { deploy } = await start(handlers)

      await deploy({ web: { image: 'nginx:1', domain: { port: 8080, custom: 'example.com' } } })

      expect(inputOf('serviceDomainCreate')).toEqual({
        environmentId: 'e1',
        serviceId: 's1',
        targetPort: 8080,
      })
      expect(inputOf('customDomainCreate')).toEqual({
        projectId: 'p1',
        environmentId: 'e1',
        serviceId: 's1',
        domain: 'example.com',
        targetPort: 8080,
      })
    })

    it('let Railway find the port when the spec has no port', async () => {
      const { handlers } = railwayState()
      const { deploy } = await start(handlers)

      const { url } = await deploy({ web: { image: 'nginx:1', domain: {} } })

      expect(inputOf('serviceDomainCreate')).toEqual({ environmentId: 'e1', serviceId: 's1' })
      expect(url).toBe('https://web.up.railway.app')
    })

    it('are added to an existing service with no deploy', async () => {
      const { handlers } = railwayState()
      const { deploy, mutations } = await start(handlers)
      await deploy({ web: { image: 'nginx:1' } })

      const first = await deploy({ web: { image: 'nginx:1', domain: {} } })
      expect(mutations()).toEqual(['serviceDomainCreate'])
      expect(first).toMatchObject({ changes: ['service domain'], deploymentId: null })

      const second = await deploy({ web: { image: 'nginx:1', domain: { custom: 'example.com' } } })
      expect(mutations()).toEqual(['customDomainCreate'])
      expect(second).toMatchObject({ changes: ['custom domain'], deploymentId: null })
    })

    it('get a new custom domain when the service has a different one', async () => {
      const { state, handlers } = railwayState()
      const { deploy } = await start(handlers)
      await deploy({ web: { image: 'nginx:1', domain: { custom: 'old.example.com' } } })

      const { changes, url } = await deploy({
        web: { image: 'nginx:1', domain: { custom: 'new.example.com' } },
      })

      expect(changes).toEqual(['custom domain'])
      expect(state.customDomains.map(d => d.domain)).toEqual(['old.example.com', 'new.example.com'])
      expect(url).toBe('https://new.example.com')
    })
  })
})
