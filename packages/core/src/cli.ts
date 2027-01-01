#!/usr/bin/env node
import { readFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createClient, resolveToken } from './client'
import { deployStack } from './deploy'
import type { PrEnvironment, RailwayClient } from './client'
import type { ServiceResult, StackSpec } from './deploy'

const USAGE = `usage:
  railyard deploy <spec.json>   create or update the services of the spec
  railyard envs <project-id>    list the PR environments of a project

The token comes from RAILWAY_API_TOKEN (account or workspace) or RAILWAY_TOKEN (project).`

interface Io {
  env: Record<string, string | undefined>
  print: (line: string) => void
}

type Command = (railway: RailwayClient, target: string) => Promise<string[]>

const prLine = ({ name, pr, status, url }: PrEnvironment) =>
  `${name}  #${pr.number ?? '?'}  ${status ?? 'NO DEPLOY'}  ${url ?? ''}`.trim()

const serviceLine = ({ name, changes, deploymentId }: ServiceResult) => {
  const deployment = deploymentId ? `  deployment ${deploymentId}` : ''
  return `${name}  ${changes.join(', ') || 'no change'}${deployment}`
}

/** Each command gives the lines to print. */
const COMMANDS = new Map<string | undefined, Command>([
  ['envs', async (railway, projectId) => (await railway.prEnvironments(projectId)).map(prLine)],
  [
    'deploy',
    async (railway, file) => {
      const spec = JSON.parse(await readFile(file, 'utf8')) as StackSpec
      return (await deployStack(railway, spec)).services.map(serviceLine)
    },
  ],
])

/** The client of the token and the endpoint in `env`. A test does not use the real environment. */
function clientOf(env: Io['env']): RailwayClient {
  const { token, type } = resolveToken({}, env)
  const endpoint = env.RAILYARD_ENDPOINT
  return createClient({ token, tokenType: type, ...(endpoint && { endpoint }) })
}

/** Run one CLI command. Returns the exit code. */
export async function run(args: string[], { env, print }: Io): Promise<number> {
  const [name, target] = args
  const command = COMMANDS.get(name)
  if (!command || !target) {
    print(USAGE)
    return 1
  }
  for (const line of await command(clientOf(env), target)) print(line)
  return 0
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv.slice(2), { env: process.env, print: line => console.log(line) }).then(
    code => process.exit(code),
    (error: Error) => {
      console.error(error.message)
      process.exit(1)
    },
  )
}
