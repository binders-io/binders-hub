import { CreateMicrovmAuthTokenCommand, GetMicrovmImageCommand, LambdaMicrovmsClient, RunMicrovmCommand, TerminateMicrovmCommand } from '@aws-sdk/client-lambda-microvms'
import { log } from '../logger.ts'
import { relayKeyHeader } from '../../../shared/relay.ts'
import type { RelayChannel } from './relay.ts'
import type { RunBackend, RunLaunch } from './runs.ts'

// Cloud runs on a cloud's machines that start before they're told what they're for: Azure Container Apps dynamic
// sessions, Cloudflare Containers and AWS Lambda MicroVMs. Each boots binders-machine in its session mode
// (machine/session.mjs, BINDERS_SESSION_PORT): it waits for the hub's start, with the run's variables in its body, runs
// that one job, and ends. The hub starts it, asks how it's doing, and stops it through each cloud's own way in.
//
// Its machines reach the hub at its address, or, for a hub they can't reach (one on a private network), the hub reaches
// them: what they ask of the hub then comes back over the relay's channel (shared/relay.ts), which the hub opens through
// the same way in, as a WebSocket where the cloud passes one and as an exchange of POSTs where it may not (Azure's).

/** What a machine in session mode says of its run. */
interface SessionStatus {
  state: 'idle' | 'running' | 'ended'
  code?: number
}

/** A machine's way in, for one run: where its session server is, and the headers that reach it. */
interface Way {
  url: (path: string) => string
  headers: () => Promise<Record<string, string>>
}

/** Who reaches whom, for a session cloud: its machines the hub, or the hub its machines. */
export type Reach = 'machine' | 'hub'

/** What all three share: starting a run on its machine, asking it how it's doing, and the words for its failures. */
abstract class SessionBackend implements RunBackend {
  abstract readonly id: string
  abstract readonly kind: RunBackend['kind']
  abstract readonly label: string
  readonly reach: Reach
  protected fetchImpl: typeof fetch

  constructor(fetchImpl?: typeof fetch, reach: Reach = 'machine') {
    this.fetchImpl = fetchImpl ?? fetch
    this.reach = reach
  }

  /** How the relay's channel goes through this cloud's way in: a WebSocket, unless it says otherwise. */
  protected relayKind: RelayChannel['kind'] = 'ws'

  async channel(ref: string, key: string): Promise<RelayChannel> {
    const way = await this.way(ref)
    const url = way.url('/relay')
    const headers = { ...(await way.headers()), [relayKeyHeader]: key }
    return this.relayKind === 'ws' ? { kind: 'ws', url: url.replace(/^http/, 'ws'), headers } : { kind: 'exchange', url, headers }
  }

  ready() {
    return true
  }

  /** The way into a run's machine, made or found. */
  protected abstract way(ref: string): Promise<Way>
  /** A machine for a run, made where the cloud needs one made first (a MicroVM); its ref. */
  protected async make(launch: RunLaunch): Promise<string> {
    return launch.id
  }

  async start(launch: RunLaunch) {
    const ref = await this.make(launch)
    const way = await this.way(ref)
    const answer = await this.fetchImpl(way.url('/start'), { method: 'POST', headers: { ...(await way.headers()), 'content-type': 'application/json' }, body: JSON.stringify({ env: launch.env }), signal: AbortSignal.timeout(5 * 60_000) })
    if (!answer.ok) {
      await this.stop(ref).catch(() => undefined)
      throw new Error(`its machine didn’t take the run (${answer.status}): ${(await answer.text().catch(() => '')).slice(0, 300)}`)
    }
    return { ref }
  }

  async alive(ref: string) {
    try {
      const way = await this.way(ref)
      const answer = await this.fetchImpl(way.url('/status'), { headers: await way.headers(), signal: AbortSignal.timeout(20_000) })
      if (answer.status === 404 || answer.status === 400) return false
      if (!answer.ok) return undefined
      return ((await answer.json()) as SessionStatus).state !== 'ended'
    } catch {
      return undefined
    }
  }

  abstract stop(ref: string): Promise<void>
}

// Azure Container Apps dynamic sessions ----------------------------------------------------------------------------

/** How the hub gets a token for Azure's session pools: a service principal's secret, or the identity of the VM it's on. */
export type AzureAuth = { tenant: string; clientId: string; secret: string } | { managed: true; clientId?: string }

/**
 * Tokens from Entra for one of Azure's resources (`https://dynamicsessions.io` for session pools,
 * `https://management.azure.com/` for its resource manager), as a service principal or as the VM the hub is on, each
 * kept until shortly before it runs out.
 */
export class AzureToken {
  private auth: AzureAuth
  private resource: string
  private fetchImpl: typeof fetch
  private kept?: { value: string; until: number }

  constructor(auth: AzureAuth, resource: string, fetchImpl: typeof fetch = fetch) {
    this.auth = auth
    this.resource = resource
    this.fetchImpl = fetchImpl
  }

  async get(): Promise<string> {
    if (this.kept && this.kept.until > Date.now() + 60_000) return this.kept.value
    let answer: Response
    if ('managed' in this.auth) {
      const query = new URLSearchParams({ 'api-version': '2018-02-01', resource: this.resource, ...(this.auth.clientId ? { client_id: this.auth.clientId } : {}) })
      answer = await this.fetchImpl(`http://169.254.169.254/metadata/identity/oauth2/token?${query}`, { headers: { Metadata: 'true' }, signal: AbortSignal.timeout(10_000) })
    } else {
      answer = await this.fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(this.auth.tenant)}/oauth2/v2.0/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: this.auth.clientId, client_secret: this.auth.secret, scope: `${this.resource.replace(/\/+$/, '')}/.default` }),
        signal: AbortSignal.timeout(15_000),
      })
    }
    if (!answer.ok) throw new Error(`Azure didn’t give the hub a token for ${new URL(this.resource).hostname} (${answer.status})`)
    const got = (await answer.json()) as { access_token: string; expires_in?: number | string }
    this.kept = { value: got.access_token, until: Date.now() + (Number(got.expires_in) || 3000) * 1000 }
    return got.access_token
  }
}

/**
 * A session pool of custom containers (binders-machine, target port 8080): each run a session of its own, by its run's
 * id as the identifier, allocated on the hub's first request and stopped when the run ends. The pool's size is its own:
 * every session gets the pool's cores and memory.
 */
export class AzureSessions extends SessionBackend {
  readonly kind = 'azure' as const
  readonly pricing = 'azure-sessions' as const
  readonly id: string
  readonly label: string
  private endpoint: string
  private token: AzureToken

  // The pool's way in isn't said to pass WebSockets or held answers through to a session: plain POSTs it is.
  protected relayKind: RelayChannel['kind'] = 'exchange'

  /** Every session gets the pool's size, whatever the run asked (its setup makes 2 cores, 4 GiB). */
  resources() {
    return { cpus: 2, memoryGb: 4 }
  }

  constructor(options: { name?: string; endpoint: string; auth: AzureAuth; reach?: Reach; fetch?: typeof fetch }) {
    super(options.fetch, options.reach)
    this.endpoint = options.endpoint.replace(/\/+$/, '')
    this.token = new AzureToken(options.auth, 'https://dynamicsessions.io', this.fetchImpl)
    const pool = new URL(this.endpoint).hostname.split('.')[0]
    this.id = `azure:${options.name ?? pool}`
    this.label = `Azure Container Apps sessions (${options.name ?? pool})`
  }

  /** A token for https://dynamicsessions.io, kept until shortly before it runs out. */
  private bearer() {
    return this.token.get()
  }

  protected async way(ref: string): Promise<Way> {
    return {
      url: (path) => `${this.endpoint}${path}?identifier=${encodeURIComponent(ref)}`,
      headers: async () => ({ authorization: `Bearer ${await this.bearer()}` }),
    }
  }

  /** Whether the hub reaches the pool with what it was given: a token, then the pool's list of sessions. */
  async check(): Promise<string | undefined> {
    try {
      const answer = await this.fetchImpl(`${this.endpoint}/.management/listSessions?api-version=2025-02-02-preview&skip=0`, { method: 'POST', headers: { authorization: `Bearer ${await this.bearer()}` }, signal: AbortSignal.timeout(20_000) })
      if (answer.status === 401 || answer.status === 403) return 'Azure turned the hub away from the pool: give the identity it signs in with the Azure ContainerApps Session Executor role on it.'
      if (!answer.ok) return `The session pool answered ${answer.status}: is that its management endpoint?`
      return undefined
    } catch (error) {
      return `The hub didn’t reach the session pool: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async stop(ref: string) {
    const answer = await this.fetchImpl(`${this.endpoint}/.management/stopSession?api-version=2025-02-02-preview&identifier=${encodeURIComponent(ref)}`, { method: 'POST', headers: { authorization: `Bearer ${await this.bearer()}` }, signal: AbortSignal.timeout(30_000) })
    if (!answer.ok && answer.status !== 400 && answer.status !== 404) throw new Error(`Azure didn’t stop the session (${answer.status})`)
  }
}

// Cloudflare Containers ----------------------------------------------------------------------------------------------

/**
 * Containers behind a Worker of yours (cloud/cloudflare): each run a container instance of its own, by the run's id,
 * reached through the Worker with the secret both ends hold, and stopped through it.
 */
export class CloudflareContainers extends SessionBackend {
  readonly kind = 'cloudflare' as const
  readonly pricing = 'cloudflare' as const
  readonly id: string
  readonly label: string
  private url: string
  private secret: string

  constructor(options: { name?: string; url: string; secret: string; reach?: Reach; fetch?: typeof fetch }) {
    super(options.fetch, options.reach)
    this.url = options.url.replace(/\/+$/, '')
    this.secret = options.secret
    const host = new URL(this.url).hostname
    this.id = `cloudflare:${options.name ?? host.split('.')[0]}`
    this.label = `Cloudflare Containers (${options.name ?? host})`
  }

  protected async way(ref: string): Promise<Way> {
    return { url: (path) => `${this.url}${path}?run=${encodeURIComponent(ref)}`, headers: async () => ({ authorization: `Bearer ${this.secret}` }) }
  }

  /** Every container is the application's instance type (standard-4: 4 vCPUs, 12 GiB), whatever the run asked. */
  resources() {
    return { cpus: 4, memoryGb: 12 }
  }

  /** Whether the Worker takes the hub's secret: it turns a run's id that can't be one away after the secret, never before. */
  async check(): Promise<string | undefined> {
    try {
      const answer = await this.fetchImpl(`${this.url}/status?run=x`, { headers: { authorization: `Bearer ${this.secret}` }, signal: AbortSignal.timeout(20_000) })
      if (answer.status === 401) return 'The Worker turned the secret away: it isn’t the BINDERS_SECRET it holds.'
      if (answer.status !== 400) return `The Worker answered ${answer.status}: is it Binders’ (cloud/cloudflare)?`
      return undefined
    } catch (error) {
      return `The hub didn’t reach the Worker: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async stop(ref: string) {
    const way = await this.way(ref)
    const answer = await this.fetchImpl(way.url('/stop'), { method: 'POST', headers: await way.headers(), signal: AbortSignal.timeout(30_000) })
    if (!answer.ok && answer.status !== 404) throw new Error(`Cloudflare didn’t stop the container (${answer.status})`)
  }
}

// AWS Lambda MicroVMs ------------------------------------------------------------------------------------------------

/** How the backend reaches AWS: the SDK's send, so a test stands in for it. */
export type AwsSend = (command: RunMicrovmCommand | TerminateMicrovmCommand | CreateMicrovmAuthTokenCommand | GetMicrovmImageCommand) => Promise<unknown>

/**
 * A MicroVM for each run, from a MicroVM image of binders-machine (its setup made it, cloud/aws), through AWS's own SDK
 * with the keys its setup made for the hub (or, set by the hub's environment, whatever credentials its machine has).
 * Each request to its session server carries a short-lived proxy token, asked for as it's needed, and names the port
 * when it isn't 8080. Its ref keeps its id and its endpoint, so a hub that restarts can still reach it.
 */
export class LambdaMicroVMs extends SessionBackend {
  readonly kind = 'aws' as const
  readonly pricing = 'aws' as const
  readonly id: string
  readonly label: string
  private image: string
  private version?: string
  private role: string
  private connector?: string
  private port: number
  private send: AwsSend
  private tokens = new Map<string, { value: string; until: number }>()
  /** Where its MicroVMs reach the hub: its private address, from the VPC their connector puts them in. */
  readonly hubUrl?: string

  constructor(options: { name?: string; region: string; image: string; version?: string; role: string; connector?: string; port?: number; credentials?: { accessKeyId: string; secretAccessKey: string }; reach?: Reach; hubUrl?: string; send?: AwsSend; fetch?: typeof fetch }) {
    super(options.fetch, options.reach)
    this.hubUrl = options.hubUrl?.replace(/\/+$/, '')
    this.image = options.image
    this.version = options.version
    this.role = options.role
    this.connector = options.connector
    this.port = options.port ?? 8080
    if (options.send) this.send = options.send
    else {
      const client = new LambdaMicrovmsClient({ region: options.region, ...(options.credentials ? { credentials: options.credentials } : {}) })
      this.send = (command) => client.send(command as never)
    }
    this.id = `aws:${options.name ?? options.region}`
    this.label = `AWS Lambda MicroVMs (${options.name ?? options.region})`
  }

  /** A MicroVM of its image: 4 GB (its setup's minimum), 2 vCPUs at Lambda's 2 GB a vCPU. */
  resources() {
    return { cpus: 2, memoryGb: 4 }
  }

  /** Whether the hub reaches the MicroVM image with the keys it has. */
  async check(): Promise<string | undefined> {
    try {
      await this.send(new GetMicrovmImageCommand({ imageIdentifier: this.image }))
      return undefined
    } catch (error) {
      return `AWS didn’t let the hub reach the MicroVM image: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  protected async make(launch: RunLaunch) {
    const made = (await this.send(new RunMicrovmCommand({
      imageIdentifier: this.image, ...(this.version ? { imageVersion: this.version } : {}), executionRoleArn: this.role,
      // Every field of an idle policy is required. Idle past the run's time it suspends, and a suspended one ends at once
      // (0): the hub stops a run itself, and nothing resumes one.
      idlePolicy: { maxIdleDurationSeconds: Math.max(60, Math.min(launch.minutes * 60, 8 * 3600)), suspendedDurationSeconds: 0, autoResumeEnabled: false },
      ...(this.connector ? { egressNetworkConnectors: [this.connector] } : {}),
    }))) as { microvmId?: string; endpoint?: string }
    if (!made.microvmId || !made.endpoint) throw new Error('AWS didn’t say which MicroVM it started, or where.')
    return JSON.stringify({ id: made.microvmId, endpoint: made.endpoint })
  }

  private async proxyToken(id: string) {
    const kept = this.tokens.get(id)
    if (kept && kept.until > Date.now() + 60_000) return kept.value
    const got = (await this.send(new CreateMicrovmAuthTokenCommand({ microvmIdentifier: id, expirationInMinutes: 60, allowedPorts: [{ port: this.port }] }))) as { authToken?: Record<string, string> }
    const value = got.authToken?.['X-aws-proxy-auth']
    if (!value) throw new Error('AWS didn’t give the hub a token to reach the MicroVM.')
    this.tokens.set(id, { value, until: Date.now() + 55 * 60_000 })
    return value
  }

  protected async way(ref: string): Promise<Way> {
    const { id, endpoint } = JSON.parse(ref) as { id: string; endpoint: string }
    return {
      url: (path) => `https://${endpoint}${path}`,
      headers: async () => ({ 'X-aws-proxy-auth': await this.proxyToken(id), ...(this.port === 8080 ? {} : { 'X-aws-proxy-port': String(this.port) }) }),
    }
  }

  async stop(ref: string) {
    const { id } = JSON.parse(ref) as { id: string }
    this.tokens.delete(id)
    await this.send(new TerminateMicrovmCommand({ microvmIdentifier: id })).catch((error: Error) => {
      if (error.name !== 'ResourceNotFoundException' && !/not ?found/i.test(error.message)) throw error
    })
  }
}

/** The clouds this hub is set up with, from its environment (README, "Cloud runs"): a backend for each that's whole. */
export function cloudsFrom(env: NodeJS.ProcessEnv): RunBackend[] {
  const out: RunBackend[] = []
  const reachOf = (name: string): Reach => (env[`BINDERS_CLOUD_${name}_REACH`] === 'hub' ? 'hub' : 'machine')
  if (env.BINDERS_CLOUD_AZURE_ENDPOINT) {
    const auth: AzureAuth | undefined = env.BINDERS_CLOUD_AZURE_CLIENT_SECRET && env.BINDERS_CLOUD_AZURE_TENANT_ID && env.BINDERS_CLOUD_AZURE_CLIENT_ID
      ? { tenant: env.BINDERS_CLOUD_AZURE_TENANT_ID, clientId: env.BINDERS_CLOUD_AZURE_CLIENT_ID, secret: env.BINDERS_CLOUD_AZURE_CLIENT_SECRET }
      : env.BINDERS_CLOUD_AZURE_IDENTITY === 'managed' ? { managed: true, ...(env.BINDERS_CLOUD_AZURE_CLIENT_ID ? { clientId: env.BINDERS_CLOUD_AZURE_CLIENT_ID } : {}) } : undefined
    if (auth) out.push(new AzureSessions({ endpoint: env.BINDERS_CLOUD_AZURE_ENDPOINT, auth, name: env.BINDERS_CLOUD_AZURE_NAME, reach: reachOf('AZURE') }))
    else log.warn('BINDERS_CLOUD_AZURE_ENDPOINT is set, but not how the hub signs in to it (a service principal, or BINDERS_CLOUD_AZURE_IDENTITY=managed)')
  }
  if (env.BINDERS_CLOUD_CLOUDFLARE_URL && env.BINDERS_CLOUD_CLOUDFLARE_SECRET) out.push(new CloudflareContainers({ url: env.BINDERS_CLOUD_CLOUDFLARE_URL, secret: env.BINDERS_CLOUD_CLOUDFLARE_SECRET, name: env.BINDERS_CLOUD_CLOUDFLARE_NAME, reach: reachOf('CLOUDFLARE') }))
  if (env.BINDERS_CLOUD_AWS_IMAGE && env.BINDERS_CLOUD_AWS_ROLE && env.BINDERS_CLOUD_AWS_REGION) {
    out.push(new LambdaMicroVMs({ region: env.BINDERS_CLOUD_AWS_REGION, image: env.BINDERS_CLOUD_AWS_IMAGE, version: env.BINDERS_CLOUD_AWS_IMAGE_VERSION, role: env.BINDERS_CLOUD_AWS_ROLE, connector: env.BINDERS_CLOUD_AWS_CONNECTOR, port: Number(env.BINDERS_CLOUD_AWS_PORT) || undefined, name: env.BINDERS_CLOUD_AWS_NAME, reach: reachOf('AWS') }))
  }
  return out
}
