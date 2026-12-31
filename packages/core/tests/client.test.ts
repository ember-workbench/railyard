import { afterEach, describe, expect, it } from 'vitest'
import { createClient, dashboardUrl, RailwayError, resolveToken } from '@railyard-ts/core'
import { edges, fakeRailway } from './fake-railway.ts'

type Input = Record<string, unknown>

let server: Awaited<ReturnType<typeof fakeRailway>> | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

describe('resolveToken', () => {
  it('uses the token of the options first, as an account token', () => {
    expect(resolveToken({ token: 't' }, { RAILWAY_TOKEN: 'p' })).toEqual({
      token: 't',
      type: 'account',
    })
  })

  it('uses the token type of the options', () => {
    expect(resolveToken({ token: 't', tokenType: 'project' }, {})).toEqual({
      token: 't',
      type: 'project',
    })
  })

  it('reads RAILWAY_API_TOKEN as an account token', () => {
    expect(resolveToken({}, { RAILWAY_API_TOKEN: 'a' })).toEqual({ token: 'a', type: 'account' })
  })

  it('reads RAILWAY_TOKEN as a project token', () => {
    expect(resolveToken({}, { RAILWAY_TOKEN: 'p' })).toEqual({ token: 'p', type: 'project' })
  })

  it('refuses both env vars, as the Railway CLI does', () => {
    expect(() => resolveToken({}, { RAILWAY_TOKEN: 'p', RAILWAY_API_TOKEN: 'a' })).toThrow(
      /only one/,
    )
  })

  it('refuses no token', () => {
    expect(() => resolveToken({}, {})).toThrow(/RAILWAY_API_TOKEN/)
  })
})

describe('the client', () => {
  it('sends an account token as a bearer token', async () => {
    server = await fakeRailway({ projects: () => edges([{ id: 'p1', name: 'bench' }]) })
    const railway = createClient({ token: 'secret', endpoint: server.endpoint })
    expect(await railway.projects()).toEqual([{ id: 'p1', name: 'bench' }])
    expect(server.calls[0]!.headers.authorization).toBe('Bearer secret')
    expect(server.calls[0]!.headers['project-access-token']).toBeUndefined()
  })

  it('sends a project token in Project-Access-Token', async () => {
    server = await fakeRailway({ projects: () => edges([]) })
    const railway = createClient({ token: 'p', tokenType: 'project', endpoint: server.endpoint })
    await railway.projects()
    expect(server.calls[0]!.headers['project-access-token']).toBe('p')
    expect(server.calls[0]!.headers.authorization).toBeUndefined()
  })

  it('throws a RailwayError with the GraphQL errors', async () => {
    server = await fakeRailway({
      project: () => {
        throw new Error('Project not found')
      },
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    const error = await railway.project('nope').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(RailwayError)
    expect((error as RailwayError).message).toMatch(/Project not found/)
  })

  it('sends a valid query from each method, and gives its answer', async () => {
    const named = { id: 'x1', name: 'bench' }
    const environment = { id: 'e1', name: 'pr-12', isEphemeral: true }
    const scope = { projectId: 'p1', environmentId: 'e1', serviceId: 's1' }
    const at = { id: 'd1', projectId: 'p1', serviceId: 's1', environmentId: 'e1' }
    const logsUrl = 'https://railway.com/project/p1/service/s1?environmentId=e1&id=d1'
    const domains = {
      serviceDomains: [{ id: 'sd1', domain: 'a.up.railway.app' }],
      customDomains: [],
    }
    const volume = { id: 'vi1', mountPath: '/data', serviceId: 's1', volumeId: 'v1' }
    const trigger = { id: 't1', repository: 'acme/app', branch: 'main' }
    const log = { timestamp: '2026-12-09T00:00:00Z', message: 'up', severity: null }
    type Client = ReturnType<typeof createClient>
    type Method = Exclude<keyof Client, 'request'>
    /** Each method: its call, the data of the server for its root field, and its answer. */
    const methods: Record<Method, [(r: Client) => Promise<unknown>, Input, unknown]> = {
      projects: [r => r.projects(), { projects: edges([named]) }, [named]],
      project: [
        r => r.project('p1'),
        { project: { ...named, environments: edges([environment]), services: edges([named]) } },
        { ...named, environments: [environment], services: [named] },
      ],
      createProject: [r => r.createProject({ name: 'bench' }), { projectCreate: named }, named],
      environments: [
        r => r.environments('p1', { ephemeral: true }),
        { environments: edges([environment]) },
        [environment],
      ],
      prEnvironments: [r => r.prEnvironments('p1'), { environments: edges([]) }, []],
      createEnvironment: [
        r => r.createEnvironment({ projectId: 'p1', name: 'pr-12', ephemeral: true }),
        { environmentCreate: environment },
        environment,
      ],
      deleteEnvironment: [r => r.deleteEnvironment('e1'), { environmentDelete: true }, true],
      createService: [
        r => r.createService({ projectId: 'p1', environmentId: 'e1', name: 'bench' }),
        { serviceCreate: named },
        named,
      ],
      serviceSource: [
        r => r.serviceSource('s1', 'e1'),
        { serviceInstance: { source: { image: 'nginx:1', repo: null } } },
        { image: 'nginx:1', repo: null },
      ],
      updateServiceSource: [
        r => r.updateServiceSource('s1', 'e1', { image: 'nginx:2' }),
        { serviceInstanceUpdate: true },
        true,
      ],
      deploymentTriggers: [
        r => r.deploymentTriggers(scope),
        { deploymentTriggers: edges([trigger]) },
        [trigger],
      ],
      updateDeploymentTriggerBranch: [
        r => r.updateDeploymentTriggerBranch('t1', 'release'),
        { deploymentTriggerUpdate: { id: 't1' } },
        undefined,
      ],
      autoDeploy: [
        r => r.autoDeploy(scope),
        { serviceInstanceAutoDeployStatus: { enabled: true } },
        true,
      ],
      setAutoDeploy: [
        r => r.setAutoDeploy({ ...scope, enabled: false }),
        { serviceInstanceAutoDeployUpdate: { enabled: false } },
        false,
      ],
      variables: [r => r.variables(scope), { variables: { A: '1' } }, { A: '1' }],
      upsertVariables: [
        r => r.upsertVariables({ ...scope, variables: { A: '1' } }),
        { variableCollectionUpsert: true },
        true,
      ],
      volumes: [
        r => r.volumes('e1'),
        { environment: { volumeInstances: edges([volume]) } },
        [volume],
      ],
      createVolume: [
        r => r.createVolume({ ...scope, mountPath: '/data' }),
        { volumeCreate: named },
        named,
      ],
      domains: [r => r.domains(scope), { domains }, domains],
      createServiceDomain: [
        r => r.createServiceDomain({ environmentId: 'e1', serviceId: 's1' }),
        { serviceDomainCreate: domains.serviceDomains[0] },
        domains.serviceDomains[0],
      ],
      createCustomDomain: [
        r => r.createCustomDomain({ ...scope, domain: 'otel.example.com' }),
        { customDomainCreate: { id: 'cd1', domain: 'otel.example.com' } },
        { id: 'cd1', domain: 'otel.example.com' },
      ],
      deploy: [r => r.deploy('s1', 'e1'), { serviceInstanceDeployV2: 'd1' }, 'd1'],
      deployment: [r => r.deployment('d1'), { deployment: at }, { ...at, logsUrl }],
      deployments: [
        r => r.deployments({ projectId: 'p1' }),
        { deployments: edges([at]) },
        [{ ...at, logsUrl }],
      ],
      deploymentLogs: [r => r.deploymentLogs('d1'), { deploymentLogs: [log] }, [log]],
      buckets: [r => r.buckets('p1'), { project: { buckets: edges([named]) } }, [named]],
      createBucket: [
        r => r.createBucket({ projectId: 'p1', environmentId: 'e1', name: 'bench' }),
        { bucketCreate: named },
        named,
      ],
    }
    for (const [name, [call, data, answer]] of Object.entries(methods)) {
      const handlers = Object.entries(data).map(([field, value]) => [field, () => value])
      server = await fakeRailway(Object.fromEntries(handlers))
      const railway = createClient({ token: 't', endpoint: server.endpoint })
      expect(await call(railway), name).toEqual(answer)
      expect(server.fields(), name).toEqual(Object.keys(data))
      await server.close()
    }
  })

  it('gets the error of the schema for a query that is not valid', async () => {
    server = await fakeRailway({ project: () => ({ id: 'p1' }) })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    await expect(railway.request('query { project(id: "p1") { nope } }')).rejects.toThrow(
      /Cannot query field "nope"/,
    )
  })

  it('gets a project with its environments and services', async () => {
    server = await fakeRailway({
      project: ({ id }) => ({
        id,
        name: 'bench',
        environments: edges([{ id: 'e1', name: 'production', isEphemeral: false }]),
        services: edges([{ id: 's1', name: 'clickhouse' }]),
      }),
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    expect(await railway.project('p1')).toEqual({
      id: 'p1',
      name: 'bench',
      environments: [{ id: 'e1', name: 'production', isEphemeral: false }],
      services: [{ id: 's1', name: 'clickhouse' }],
    })
  })

  it('lists the PR environments with their status and URL', async () => {
    server = await fakeRailway({
      environments: ({ projectId }) => {
        expect(projectId).toBe('p1')
        return edges([
          {
            id: 'e9',
            name: 'bench-pr-12',
            meta: { prNumber: 12, prRepo: 'joegaudet/kiln', prTitle: 'Add X', branch: 'feat/x' },
            serviceInstances: edges([
              {
                serviceId: 's1',
                serviceName: 'web',
                latestDeployment: { id: 'd1', status: 'SUCCESS' },
                domains: {
                  serviceDomains: [{ domain: 'web-pr-12.up.railway.app' }],
                  customDomains: [],
                },
              },
              {
                serviceId: 's2',
                serviceName: 'worker',
                latestDeployment: { id: 'd2', status: 'BUILDING' },
                domains: { serviceDomains: [], customDomains: [] },
              },
            ]),
          },
        ])
      },
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    const prs = await railway.prEnvironments('p1')
    expect(server.calls[0]!.query).toMatch(/isEphemeral: true/)
    expect(prs).toEqual([
      {
        id: 'e9',
        name: 'bench-pr-12',
        pr: { number: 12, repo: 'joegaudet/kiln', title: 'Add X', branch: 'feat/x' },
        status: 'BUILDING',
        url: 'https://web-pr-12.up.railway.app',
        services: [
          {
            serviceId: 's1',
            name: 'web',
            deploymentId: 'd1',
            status: 'SUCCESS',
            url: 'https://web-pr-12.up.railway.app',
          },
          { serviceId: 's2', name: 'worker', deploymentId: 'd2', status: 'BUILDING', url: null },
        ],
      },
    ])
  })

  it('creates a service from an image, with its variables', async () => {
    server = await fakeRailway({
      serviceCreate: ({ input }) => ({ id: 's1', name: (input as { name: string }).name }),
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    const service = await railway.createService({
      projectId: 'p1',
      environmentId: 'e1',
      name: 'clickhouse',
      source: { image: 'clickhouse/clickhouse-server:25.3' },
      variables: { CLICKHOUSE_DB: 'bench' },
    })
    expect(service).toEqual({ id: 's1', name: 'clickhouse' })
    expect(server.calls[0]!.variables.input).toEqual({
      projectId: 'p1',
      environmentId: 'e1',
      name: 'clickhouse',
      source: { image: 'clickhouse/clickhouse-server:25.3' },
      variables: { CLICKHOUSE_DB: 'bench' },
    })
  })

  it('gets a deployment with its status, URL and dashboard link', async () => {
    server = await fakeRailway({
      deployment: ({ id }) => ({
        id,
        status: 'SUCCESS',
        url: 'web.up.railway.app',
        staticUrl: null,
        projectId: 'p1',
        serviceId: 's1',
        environmentId: 'e1',
      }),
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    const deployment = await railway.deployment('d1')
    expect(deployment.status).toBe('SUCCESS')
    expect(deployment.logsUrl).toBe(
      'https://railway.com/project/p1/service/s1?environmentId=e1&id=d1',
    )
  })

  it('leaves the service out of the dashboard link of a deployment that has none', () => {
    expect(dashboardUrl({ id: 'd1', projectId: 'p1', serviceId: null, environmentId: 'e1' })).toBe(
      'https://railway.com/project/p1?environmentId=e1&id=d1',
    )
  })

  it('reads the logs of a deployment', async () => {
    server = await fakeRailway({
      deploymentLogs: ({ deploymentId, limit }) => {
        expect(deploymentId).toBe('d1')
        expect(limit).toBe(2)
        return [
          { timestamp: '2026-12-09T00:00:00Z', message: 'ready', severity: 'info' },
          { timestamp: '2026-12-09T00:00:01Z', message: 'up', severity: null },
        ]
      },
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    expect((await railway.deploymentLogs('d1', { limit: 2 })).map(l => l.message)).toEqual([
      'ready',
      'up',
    ])
  })

  it('lists and creates buckets', async () => {
    server = await fakeRailway({
      project: () => ({ buckets: edges([{ id: 'b1', name: 'traces' }]) }),
      bucketCreate: ({ input }) => ({ id: 'b2', name: (input as { name: string }).name }),
    })
    const railway = createClient({ token: 't', endpoint: server.endpoint })
    expect(await railway.buckets('p1')).toEqual([{ id: 'b1', name: 'traces' }])
    expect(
      await railway.createBucket({ projectId: 'p1', environmentId: 'e1', name: 'logs' }),
    ).toEqual({ id: 'b2', name: 'logs' })
  })
})
