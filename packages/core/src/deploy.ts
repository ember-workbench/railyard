import type { RailwayClient, ServiceSource, Variables, VolumeInstance } from './client'

export interface ServiceSpec {
  /** A Docker image, for example `clickhouse/clickhouse-server:25.3`. Set this or `repo`. */
  image?: string
  /** A GitHub repo, `owner/name`. Set this or `image`. */
  repo?: string
  /** The branch of `repo` that deploys. Without it, Railway uses the default branch. */
  branch?: string
  /** For a repo: `false` stops a deploy on each push to the branch. Not set: no change. */
  autoDeploy?: boolean
  /** Variables to set. Railyard does not delete a variable that is not in the spec. */
  variables?: Variables
  /** One volume, mounted at `mountPath`. */
  volume?: { mountPath: string }
  /** A public `*.up.railway.app` domain on `port`, and optionally a custom domain. */
  domain?: { port?: number; custom?: string }
}

export interface StackSpec {
  projectId: string
  environmentId: string
  /** The services, by name. Railyard finds an existing service by its name. */
  services: Record<string, ServiceSpec>
}

export type Change =
  | 'create'
  | 'source'
  | 'branch'
  | 'auto-deploy'
  | 'variables'
  | 'volume'
  | 'service domain'
  | 'custom domain'

/** These changes do not need a deploy. Each other change does. */
const NO_DEPLOY: Change[] = ['auto-deploy', 'service domain', 'custom domain']

export interface ServiceResult {
  name: string
  serviceId: string
  /** What this run changed. Empty when the service already matched the spec. */
  changes: Change[]
  /** The deployment that this run started, or null when nothing changed that needs a deploy. */
  deploymentId: string | null
  /** The custom domain, else the service domain, else null. */
  url: string | null
}

const sourceOf = (name: string, spec: ServiceSpec): ServiceSource => {
  if (spec.repo) return { repo: spec.repo, ...(spec.branch && { branch: spec.branch }) }
  if (spec.branch !== undefined || spec.autoDeploy !== undefined)
    throw new Error(`railyard: ${name}: branch and autoDeploy need a repo`)
  if (spec.image) return { image: spec.image }
  throw new Error(`railyard: ${name}: set image or repo`)
}

/** One service in one environment. */
interface Scope {
  projectId: string
  environmentId: string
  serviceId: string
}

type Source = Awaited<ReturnType<RailwayClient['serviceSource']>>

const isSource = (current: Source, source: ServiceSource) =>
  current?.image === ('image' in source ? source.image : null) &&
  current?.repo === ('repo' in source ? source.repo : null)

/** Move the deploy trigger of the repo to the branch of the spec. */
async function updateBranch(
  railway: RailwayClient,
  scope: Scope,
  source: { repo: string; branch: string },
): Promise<Change[]> {
  const triggers = await railway.deploymentTriggers(scope)
  const trigger = triggers.find(t => t.repository === source.repo) ?? triggers[0]
  if (trigger?.branch === source.branch) return []
  if (trigger) await railway.updateDeploymentTriggerBranch(trigger.id, source.branch)
  // A repo service with no trigger: connect it again, with the branch.
  else await railway.updateServiceSource(scope.serviceId, scope.environmentId, source)
  return ['branch']
}

/** Change the image, the repo or the branch of an existing service. */
async function updateSource(
  railway: RailwayClient,
  scope: Scope,
  source: ServiceSource,
): Promise<Change[]> {
  const { serviceId, environmentId } = scope
  if (!isSource(await railway.serviceSource(serviceId, environmentId), source)) {
    await railway.updateServiceSource(serviceId, environmentId, source)
    return ['source']
  }
  if (!('repo' in source) || !source.branch) return []
  return updateBranch(railway, scope, { repo: source.repo, branch: source.branch })
}

/** Set the variables that do not have the value of the spec. */
async function updateVariables(
  railway: RailwayClient,
  scope: Scope,
  variables: Variables | undefined,
): Promise<Change[]> {
  if (!variables) return []
  const now = await railway.variables(scope)
  const changed = Object.entries(variables).filter(([key, value]) => now[key] !== value)
  if (!changed.length) return []
  await railway.upsertVariables({
    ...scope,
    variables: Object.fromEntries(changed),
    skipDeploys: true,
  })
  return ['variables']
}

async function updateAutoDeploy(
  railway: RailwayClient,
  scope: Scope,
  enabled: boolean | undefined,
): Promise<Change[]> {
  if (enabled === undefined || (await railway.autoDeploy(scope)) === enabled) return []
  await railway.setAutoDeploy({ ...scope, enabled })
  return ['auto-deploy']
}

/** Create the volume, if the service does not have one on the mount path. */
async function addVolume(
  railway: RailwayClient,
  scope: Scope,
  { mountPath, volumes }: { mountPath: string | undefined; volumes: VolumeInstance[] },
): Promise<Change[]> {
  if (!mountPath) return []
  if (volumes.some(v => v.serviceId === scope.serviceId && v.mountPath === mountPath)) return []
  await railway.createVolume({ ...scope, mountPath })
  return ['volume']
}

/** Create the service domain and the custom domain that the service does not have. */
async function addDomains(
  railway: RailwayClient,
  scope: Scope,
  spec: ServiceSpec['domain'],
): Promise<{ changes: Change[]; url: string | null }> {
  if (!spec) return { changes: [], url: null }
  const { port, custom } = spec
  const { environmentId, serviceId } = scope
  const target = port ? { targetPort: port } : {}
  const changes: Change[] = []
  const domains = await railway.domains(scope)
  let generated = domains.serviceDomains[0]?.domain
  if (!generated) {
    generated = (await railway.createServiceDomain({ environmentId, serviceId, ...target })).domain
    changes.push('service domain')
  }
  if (custom && !domains.customDomains.some(d => d.domain === custom)) {
    await railway.createCustomDomain({ ...scope, domain: custom, ...target })
    changes.push('custom domain')
  }
  return { changes, url: `https://${custom ?? generated}` }
}

/** A service of the spec, with its source. */
interface Planned {
  name: string
  service: ServiceSpec
  source: ServiceSource
}

/** The state of the project before the run. */
interface Existing {
  /** The ID of each service, by name. */
  services: Map<string, string>
  volumes: VolumeInstance[]
}

/** Create the service, or update the source and the variables of the existing service. */
async function createOrUpdate(
  railway: RailwayClient,
  { projectId, environmentId }: StackSpec,
  { name, service, source, serviceId }: Planned & { serviceId: string | undefined },
): Promise<{ scope: Scope; changes: Change[] }> {
  if (!serviceId) {
    const { variables } = service
    const created = await railway.createService({
      projectId,
      environmentId,
      name,
      source,
      ...(variables && { variables }),
    })
    return { scope: { projectId, environmentId, serviceId: created.id }, changes: ['create'] }
  }
  const scope = { projectId, environmentId, serviceId }
  const changes = await updateSource(railway, scope, source)
  changes.push(...(await updateVariables(railway, scope, service.variables)))
  return { scope, changes }
}

/** Make one service match its spec. Then deploy it, if a change needs a deploy. */
async function deployService(
  railway: RailwayClient,
  stack: StackSpec,
  planned: Planned & { existing: Existing },
): Promise<ServiceResult> {
  const { name, service, existing } = planned
  const { scope, changes } = await createOrUpdate(railway, stack, {
    ...planned,
    serviceId: existing.services.get(name),
  })
  changes.push(...(await updateAutoDeploy(railway, scope, service.autoDeploy)))
  const volume = { mountPath: service.volume?.mountPath, volumes: existing.volumes }
  changes.push(...(await addVolume(railway, scope, volume)))
  const domains = await addDomains(railway, scope, service.domain)
  changes.push(...domains.changes)

  const { serviceId, environmentId } = scope
  const deploy = changes.some(c => !NO_DEPLOY.includes(c))
  return {
    name,
    serviceId,
    changes,
    deploymentId: deploy ? await railway.deploy(serviceId, environmentId) : null,
    url: domains.url,
  }
}

/**
 * Create or update the services of a stack, so that they match the spec. A second run with
 * the same spec changes nothing and starts no deploy. A changed service gets one deploy, after
 * all its changes: variable changes skip their own deploys.
 */
export async function deployStack(
  railway: RailwayClient,
  spec: StackSpec,
): Promise<{ services: ServiceResult[] }> {
  // Check each source before the first change.
  const plan: Planned[] = Object.entries(spec.services).map(([name, service]) => ({
    name,
    service,
    source: sourceOf(name, service),
  }))
  const { services } = await railway.project(spec.projectId)
  const existing: Existing = {
    services: new Map(services.map(s => [s.name, s.id])),
    volumes: await railway.volumes(spec.environmentId),
  }
  const results: ServiceResult[] = []
  for (const planned of plan)
    results.push(await deployService(railway, spec, { ...planned, existing }))
  return { services: results }
}
