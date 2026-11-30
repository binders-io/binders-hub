import type { KV } from '../kv.ts'
import { Refused } from '../hub.ts'
import type { Sealer } from '../secrets.ts'
import { readHistory, type Backends, type RunBackend } from './runs.ts'
import { AzureSessions, CloudflareContainers, LambdaMicroVMs } from './sessions.ts'
import { AzureJobs } from './jobs.ts'
import { AzureInstances } from './aci.ts'
import { ratesFrom, type Rates } from './cost.ts'

// The clouds a hub's admins set up from its Settings (Cloud runs), beside any its environment sets: each a backend for
// cloud runs, kept in the hub's store with its secret sealed, checked when it's added, and usable at once.

export type CloudKind = 'azure' | 'cloudflare' | 'aws'

/** A cloud as it's kept and shown: everything but its secret. */
export interface CloudConfig {
  id: string
  kind: CloudKind
  name: string
  /** Azure: the session pool's management endpoint. Cloudflare: the Worker's address. */
  endpoint?: string
  /** Azure Container Apps Jobs: the job's resource id (its machines reach the hub; nothing runs between runs). */
  job?: string
  /** Azure Container Instances: the resource group the hub makes a container group in for each run. */
  group?: string
  /** Where its machines reach the hub, when not at the hub's own address: its private one, from a network of its own. */
  hubUrl?: string
  /** Azure: how the hub signs in, as its VM's own identity or a service principal. */
  identity?: 'managed' | 'principal'
  tenant?: string
  clientId?: string
  /** AWS: where, which MicroVM image and version, the role a MicroVM runs as, its way out, and its session port. */
  region?: string
  image?: string
  version?: string
  role?: string
  connector?: string
  port?: number
  /**
   * Who reaches whom: its machines reach the hub at its address (`machine`, as clouds kept before this was asked are),
   * or the hub reaches them, and they reach it back through the relay (`hub`).
   */
  reach?: 'machine' | 'hub'
  /** Its prices, where an admin gave its own (a discount, another region): the list prices otherwise (cost.ts). */
  rates?: Rates
  /** Being taken out of its cloud since then (a teardown under way): no run goes to it meanwhile. */
  removing?: string
  addedBy: string
  addedAt: string
}

export interface CloudView extends CloudConfig {
  ready: boolean
  hasSecret: boolean
}

const listKey = 'cloud-clouds'
const secretKey = (id: string) => `cloud-cloud-secret:${id}`
const text = (value: unknown, most = 400) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, most) : undefined)
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'cloud'

/** A cloud's backend from how it's kept, with its secret. */
export function backendOf(config: CloudConfig, secret: string | undefined, fetchImpl?: typeof fetch): RunBackend {
  const reach = config.reach ?? 'machine'
  if (config.kind === 'azure') {
    const auth = config.identity === 'managed' ? { managed: true as const, ...(config.clientId ? { clientId: config.clientId } : {}) } : { tenant: config.tenant!, clientId: config.clientId!, secret: secret ?? '' }
    if (config.group) return withId(new AzureInstances({ group: config.group, region: config.region ?? 'eastus', auth, name: config.name, ...(config.image ? { image: config.image } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) }), config.id)
    if (config.job) return withId(new AzureJobs({ job: config.job, auth, name: config.name, ...(config.hubUrl ? { hubUrl: config.hubUrl } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) }), config.id)
    return withId(new AzureSessions({ endpoint: config.endpoint!, auth, name: config.name, reach, ...(fetchImpl ? { fetch: fetchImpl } : {}) }), config.id)
  }
  if (config.kind === 'cloudflare') return withId(new CloudflareContainers({ url: config.endpoint!, secret: secret ?? '', name: config.name, reach, ...(fetchImpl ? { fetch: fetchImpl } : {}) }), config.id)
  // Its keys, sealed as one: the IAM user its setup made for the hub.
  const keys = secret ? (JSON.parse(secret) as { accessKeyId: string; secretAccessKey: string }) : undefined
  return withId(new LambdaMicroVMs({ region: config.region!, image: config.image!, version: config.version, role: config.role!, connector: config.connector, port: config.port, name: config.name, reach, ...(config.hubUrl ? { hubUrl: config.hubUrl } : {}), ...(keys ? { credentials: keys } : {}), ...(fetchImpl ? { fetch: fetchImpl } : {}) }), config.id)
}

/** The backend under the id the store gave it, whatever the cloud would call itself. */
function withId(backend: RunBackend, id: string): RunBackend {
  Object.defineProperty(backend, 'id', { value: id })
  return backend
}

/** A cloud as a hub admin asked for it, checked: its fields whole and of the right shape, or why not. */
export function cloudFrom(input: Record<string, unknown>, by: string): { config: CloudConfig; secret?: string } {
  const kind = input.kind
  if (kind !== 'azure' && kind !== 'cloudflare' && kind !== 'aws') throw new Refused('Choose Azure Container Apps sessions, Cloudflare Containers or AWS Lambda MicroVMs.')
  const name = text(input.name, 60) ?? (kind === 'azure' ? 'Azure' : kind === 'cloudflare' ? 'Cloudflare' : 'AWS')
  if (input.reach !== undefined && input.reach !== 'machine' && input.reach !== 'hub') throw new Refused('Say who reaches whom: the machines the hub, or the hub the machines.')
  const reach = input.reach === 'hub' ? ('hub' as const) : undefined
  // Where its machines reach the hub, when not at its own address (a private one): http too, on a network of its own.
  let hubUrl: string | undefined
  if (input.hubUrl !== undefined && input.hubUrl !== '') {
    try {
      const url = new URL(String(input.hubUrl))
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error()
      hubUrl = url.origin
    } catch {
      throw new Refused('Give the hub’s address as its machines reach it: an http or https address.')
    }
  }
  const base = { id: `${kind}:${slug(name)}`, kind, name, ...(reach ? { reach } : {}), ...(hubUrl && !reach ? { hubUrl } : {}), addedBy: by, addedAt: new Date().toISOString() } as CloudConfig
  const https = (value: unknown, what: string, host?: RegExp) => {
    const url = text(value, 500)
    let parsed: URL
    try {
      parsed = new URL(url ?? '')
    } catch {
      throw new Refused(`Give ${what}: an https address.`)
    }
    if (parsed.protocol !== 'https:' || (host && !host.test(parsed.hostname))) throw new Refused(`That isn’t ${what}.`)
    return parsed.origin
  }
  const arn = (value: unknown, what: string, optional = false) => {
    const found = text(value, 300)
    if (!found && optional) return undefined
    if (!found || !/^arn:aws[\w-]*:[\w-]+:[\w-]*:\d*:[\w:/.+=@-]+$/.test(found)) throw new Refused(`Give ${what}: an ARN.`)
    return found
  }
  if (kind === 'azure') {
    // Container Instances (a resource group), a Container Apps job (its resource id) or a session pool (its endpoint).
    const group = text(input.group, 300)
    if (group && !/^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.()-]+$/i.test(group)) throw new Refused('That isn’t a resource group’s id.')
    const region = text(input.region, 40)
    if (group && (!region || !/^[a-z0-9]+$/.test(region))) throw new Refused('Say which Azure region its containers run in, such as eastus2.')
    const image = text(input.image, 300)
    if (image && !/^[\w.-]+(:\d+)?\/[\w./-]+(@sha256:[0-9a-f]{64}|:[\w.-]+)$/.test(image)) throw new Refused('That isn’t an image’s name.')
    const job = text(input.job, 400)
    if (job && !/^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.()-]+\/providers\/Microsoft\.App\/jobs\/[\w-]+$/i.test(job)) throw new Refused('That isn’t a Container Apps job’s resource id.')
    if (job && reach) throw new Refused('A Container Apps job takes no requests: its machines reach the hub, so the hub can’t reach them.')
    const place = group ? { group, region, ...(image ? { image } : {}) } : job ? { job } : { endpoint: https(input.endpoint, 'the session pool’s management endpoint', /\.azurecontainerapps\.io$/) }
    if (input.identity === 'managed') return { config: { ...base, ...place, identity: 'managed', ...(text(input.clientId, 80) ? { clientId: text(input.clientId, 80) } : {}) } }
    const tenant = text(input.tenant, 80)
    const clientId = text(input.clientId, 80)
    const secret = text(input.secret, 400)
    if (!tenant || !clientId || !secret) throw new Refused('A service principal needs its tenant, its client id and a secret: or have the hub sign in as its VM’s own identity.')
    return { config: { ...base, ...place, identity: 'principal', tenant, clientId }, secret }
  }
  if (kind === 'cloudflare') {
    const endpoint = https(input.endpoint, 'your Worker’s address')
    const secret = text(input.secret, 400)
    if (!secret || secret.length < 16) throw new Refused('Give the secret your Worker holds (BINDERS_SECRET), sixteen characters at least.')
    return { config: { ...base, endpoint }, secret }
  }
  const region = text(input.region, 30)
  if (!region || !/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Refused('Give the AWS region its MicroVMs run in, such as eu-west-1.')
  const port = Number(input.port)
  const accessKeyId = text(input.accessKeyId, 128)
  const secretAccessKey = text(input.secretAccessKey, 256)
  if (!!accessKeyId !== !!secretAccessKey || (accessKeyId && !/^A[KS]IA[A-Z0-9]{12,}$/.test(accessKeyId))) throw new Refused('Give the hub’s AWS keys whole: an access key id and its secret.')
  return {
    ...(accessKeyId ? { secret: JSON.stringify({ accessKeyId, secretAccessKey }) } : {}),
    config: {
      ...base, region, image: arn(input.image, 'the MicroVM image'), role: arn(input.role, 'the role its MicroVMs run as'),
      ...(arn(input.connector, 'its network connector', true) ? { connector: arn(input.connector, 'its network connector', true) } : {}),
      ...(text(input.version, 20) ? { version: text(input.version, 20) } : {}),
      ...(Number.isInteger(port) && port > 0 && port < 65536 ? { port } : {}),
    },
  }
}

export class CloudStore {
  private kv: KV
  private sealer: Sealer
  private backends: Backends
  private clouds: CloudConfig[] = []
  private fetchImpl?: typeof fetch

  constructor(options: { kv: KV; sealer: Sealer; backends: Backends; fetch?: typeof fetch }) {
    this.kv = options.kv
    this.sealer = options.sealer
    this.backends = options.backends
    this.fetchImpl = options.fetch
  }

  private async secretOf(id: string) {
    const sealed = await this.kv.get(secretKey(id)).catch(() => null)
    if (!sealed) return undefined
    try {
      return this.sealer.open(sealed)
    } catch {
      return undefined
    }
  }

  /** The clouds kept, each a backend again. */
  async load() {
    const kept = await this.kv.get(listKey).catch(() => null)
    this.clouds = kept ? (JSON.parse(kept) as CloudConfig[]) : []
    for (const config of this.clouds) if (!config.removing) this.backends.add(backendOf(config, await this.secretOf(config.id), this.fetchImpl))
    return this
  }

  list(): CloudView[] {
    return this.clouds.map((c) => ({ ...c, ready: this.backends.get(c.id)?.ready() ?? false, hasSecret: c.identity !== 'managed' }))
  }

  /**
   * A cloud added: checked that the hub reaches it with what it was given, kept, and a backend at once. With replace,
   * one of the same name (a setup run again) gives way to it, once the new one answers.
   */
  async add(by: string, input: Record<string, unknown>, options: { replace?: boolean } = {}) {
    const { config, secret } = cloudFrom(input, by)
    const there = this.clouds.some((c) => c.id === config.id) || !!this.backends.get(config.id)
    if (there && !options.replace) throw new Refused(`There’s a ${config.name} already: give this one another name, or remove that one first.`)
    const backend = backendOf(config, secret, this.fetchImpl)
    const wrong = await (backend as RunBackend & { check?: () => Promise<string | undefined> }).check?.()
    if (wrong) throw new Refused(wrong)
    if (there) {
      this.clouds = this.clouds.filter((c) => c.id !== config.id)
      this.backends.remove(config.id)
    }
    if (secret) await this.kv.set(secretKey(config.id), this.sealer.seal(secret))
    else await this.kv.del(secretKey(config.id))
    this.clouds.push(config)
    await this.kv.set(listKey, JSON.stringify(this.clouds))
    this.backends.add(backend)
    return config
  }

  /** A cloud's own prices, or back to the list prices (none given). */
  async setRates(id: string, input: Record<string, unknown>) {
    const config = this.clouds.find((c) => c.id === id)
    if (!config) throw new Refused('That cloud was set up by the hub’s environment, or isn’t on this hub: its prices are the list prices.')
    let rates: Rates
    try {
      rates = ratesFrom(input)
    } catch (error) {
      throw new Refused((error as Error).message)
    }
    if (Object.keys(rates).length) config.rates = rates
    else delete config.rates
    await this.kv.set(listKey, JSON.stringify(this.clouds))
    return config
  }

  /** A Binder's runs kept from `from` to `to` (months), from the hub's store, where cloud runs keep them. */
  history(binder: string, from: string, to: string) {
    return readHistory(this.kv, binder, from, to)
  }

  /** When a cloud was set up here, for what it costs with nothing running since. */
  addedAt(id: string) {
    return this.clouds.find((c) => c.id === id)?.addedAt
  }

  /** The prices an admin gave a cloud, if any. */
  ratesOf(id: string): Rates | undefined {
    return this.clouds.find((c) => c.id === id)?.rates
  }

  /** One cloud, as kept. */
  get(id: string) {
    return this.clouds.find((c) => c.id === id)
  }

  /**
   * A cloud being taken out of its cloud: no run goes to it from now on (its backend is gone), and it says so; or, its
   * teardown let go, it's a backend again.
   */
  async setRemoving(id: string, removing: boolean) {
    const config = this.clouds.find((c) => c.id === id)
    if (!config) throw new Refused('No such cloud.')
    if (removing) {
      config.removing = new Date().toISOString()
      this.backends.remove(id)
    } else {
      delete config.removing
      if (!this.backends.get(id)) this.backends.add(backendOf(config, await this.secretOf(id), this.fetchImpl))
    }
    await this.kv.set(listKey, JSON.stringify(this.clouds))
    return config
  }

  async remove(id: string) {
    if (!this.clouds.some((c) => c.id === id)) throw new Refused('No such cloud.')
    this.clouds = this.clouds.filter((c) => c.id !== id)
    await this.kv.set(listKey, JSON.stringify(this.clouds))
    await this.kv.del(secretKey(id))
    this.backends.remove(id)
  }
}
