import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { run } from '../src/cli.ts'
import { edges, fakeRailway } from './fake-railway.ts'

let server: Awaited<ReturnType<typeof fakeRailway>> | undefined
afterEach(async () => {
  await server?.close()
  server = undefined
})

/** Run the CLI and keep what it prints. */
async function cli(args: string[], env: Record<string, string>) {
  const lines: string[] = []
  const code = await run(args, { env, print: line => lines.push(line) })
  return { code, out: lines.join('\n') }
}

/** Write a stack spec with these services to a JSON file. Returns its path. */
function specFile(services: Record<string, unknown>) {
  const file = join(mkdtempSync(join(tmpdir(), 'railyard-')), 'stack.json')
  writeFileSync(file, JSON.stringify({ projectId: 'p1', environmentId: 'e1', services }))
  return file
}

describe('the railyard CLI', () => {
  it('prints the usage and fails with no command', async () => {
    const { code, out } = await cli([], {})
    expect(code).toBe(1)
    expect(out).toMatch(/railyard deploy <spec.json>/)
    expect(out).toMatch(/railyard envs <project-id>/)
  })

  it.each(['deploy', 'envs', 'destroy p1'])('prints the usage and fails for `%s`', async line => {
    const { code, out } = await cli(line.split(' '), {})
    expect(code).toBe(1)
    expect(out).toMatch(/^usage:/)
  })

  it('lists the PR environments of a project', async () => {
    server = await fakeRailway({
      environments: () =>
        edges([
          {
            id: 'e9',
            name: 'pr-12',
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
            ]),
          },
        ]),
    })
    const { code, out } = await cli(['envs', 'p1'], {
      RAILWAY_API_TOKEN: 't',
      RAILYARD_ENDPOINT: server.endpoint,
    })
    expect(code).toBe(0)
    expect(out).toBe('pr-12  #12  SUCCESS  https://web-pr-12.up.railway.app')
  })

  it('lists a PR environment that has no PR number, no deploy and no URL', async () => {
    server = await fakeRailway({
      environments: () =>
        edges([{ id: 'e9', name: 'pr-12', meta: null, serviceInstances: edges([]) }]),
    })
    const { code, out } = await cli(['envs', 'p1'], {
      RAILWAY_API_TOKEN: 't',
      RAILYARD_ENDPOINT: server.endpoint,
    })
    expect(code).toBe(0)
    expect(out).toBe('pr-12  #?  NO DEPLOY')
  })

  it('deploys a stack from a JSON spec', async () => {
    server = await fakeRailway({
      project: () => ({
        id: 'p1',
        name: 'bench',
        environments: edges([]),
        services: edges([{ id: 's1', name: 'web' }]),
      }),
      environment: () => ({ volumeInstances: edges([]) }),
      serviceInstance: () => ({ source: { image: 'nginx:1', repo: null } }),
    })
    const file = specFile({ web: { image: 'nginx:1' } })
    const { code, out } = await cli(['deploy', file], {
      RAILWAY_API_TOKEN: 't',
      RAILYARD_ENDPOINT: server.endpoint,
    })
    expect(code).toBe(0)
    expect(out).toBe('web  no change')
  })

  it('prints the changes and the deployment of each service', async () => {
    server = await fakeRailway({
      project: () => ({
        id: 'p1',
        name: 'bench',
        environments: edges([]),
        services: edges([{ id: 's1', name: 'web' }]),
      }),
      environment: () => ({ volumeInstances: edges([]) }),
      serviceInstance: () => ({ source: { image: 'nginx:1', repo: null } }),
      serviceInstanceUpdate: () => true,
      variables: () => ({}),
      variableCollectionUpsert: () => true,
      serviceInstanceDeployV2: () => 'd7',
    })
    const file = specFile({ web: { image: 'nginx:2', variables: { MODE: 'live' } } })
    const { code, out } = await cli(['deploy', file], {
      RAILWAY_API_TOKEN: 't',
      RAILYARD_ENDPOINT: server.endpoint,
    })
    expect(code).toBe(0)
    expect(out).toBe('web  source, variables  deployment d7')
  })
})
