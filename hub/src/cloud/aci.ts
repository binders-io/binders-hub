import { randomBytes } from 'node:crypto'
import { request as httpsRequest } from 'node:https'
import { relayKeyHeader } from '../../../shared/relay.ts'
import type { CloudSize } from '../../../shared/work.ts'
import { AzureToken, type AzureAuth } from './sessions.ts'
import { runCertificate } from './selfSigned.ts'
import type { RelayChannel } from './relay.ts'
import type { RunBackend, RunLaunch } from './runs.ts'

// Cloud runs on Azure Container Instances: a container group of binders-machine for each run, made through Azure's
// resource manager when the run starts and removed when it ends, billed by the second while it runs and nothing
// between runs. Its machine has a public address, which the hub reaches (the relay, for a hub the machine can't reach),
// and which the hub alone may use: the machine serves HTTPS with a certificate the hub made for the run and pins, and
// answers only requests with the run's session key, both given in the container's secure environment.

const api = '2023-05-01'

/** Cores and memory for each size, within what a container group gets (4 cores, 16 GB, in most regions). */
const sizes: Record<CloudSize, { cpu: number; memoryInGB: number }> = {
  small: { cpu: 1, memoryInGB: 2 },
  medium: { cpu: 2, memoryInGB: 4 },
  large: { cpu: 4, memoryInGB: 8 },
}

/** What the hub keeps of a run's container: its name, address, the certificate it pins, and the session's key. */
interface Ref {
  name: string
  ip: string
  cert: string
  key: string
}

/** A fetch over HTTPS that trusts one certificate alone, whatever the address: the run's, which the hub made. */
export function pinnedFetch(cert: string): typeof fetch {
  return (async (input: string | URL, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const body = typeof init.body === 'string' ? init.body : undefined
    return new Promise<Response>((done, fail) => {
      const request = httpsRequest({ host: url.hostname, port: url.port || 443, path: `${url.pathname}${url.search}`, method: init.method ?? 'GET', headers: { ...(init.headers as Record<string, string>), ...(body ? { 'content-length': String(Buffer.byteLength(body)) } : {}) }, ca: cert, checkServerIdentity: () => undefined, timeout: 60_000 }, (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => done(new Response(chunks.length ? Buffer.concat(chunks) : null, { status: response.statusCode ?? 502, headers: response.headers as Record<string, string> })))
        response.on('error', fail)
      })
      request.on('timeout', () => request.destroy(new Error('the machine didn’t answer in time')))
      request.on('error', fail)
      init.signal?.addEventListener('abort', () => request.destroy(new Error('aborted')), { once: true })
      request.end(body)
    })
  }) as typeof fetch
}

export class AzureInstances implements RunBackend {
  readonly kind = 'azure' as const
  readonly pricing = 'azure-aci' as const
  readonly reach = 'hub' as const
  /** A run's container group is removed when its run ends, however it ended. */
  readonly cleanup = true
  readonly id: string
  readonly label: string
  private group: string
  private region: string
  private image?: string
  private token: AzureToken
  private fetchImpl: typeof fetch
  private machineFetch: (cert: string) => typeof fetch
  private waitMs: number
  /** The port its machine serves its session on (8443). */
  private port: number

  /** `group` is the resource group's id the hub may make container groups in. */
  constructor(options: { name?: string; group: string; region: string; auth: AzureAuth; image?: string; fetch?: typeof fetch; machineFetch?: (cert: string) => typeof fetch; waitMs?: number; port?: number }) {
    if (!/^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.()-]+$/i.test(options.group)) throw new Error('That isn’t a resource group’s id.')
    this.group = options.group
    this.region = options.region
    this.image = options.image
    this.fetchImpl = options.fetch ?? fetch
    this.machineFetch = options.machineFetch ?? pinnedFetch
    this.token = new AzureToken(options.auth, 'https://management.azure.com/', this.fetchImpl)
    this.waitMs = options.waitMs ?? 2_000
    this.port = options.port ?? 8443
    const name = this.group.split('/').at(-1)!
    this.id = `azure:${options.name ?? name}`
    this.label = `Azure Container Instances (${options.name ?? name})`
  }

  ready() {
    return true
  }

  resources(size: CloudSize) {
    const got = sizes[size] ?? sizes.medium
    return { cpus: got.cpu, memoryGb: got.memoryInGB }
  }

  private async arm(path: string, init: RequestInit = {}) {
    return this.fetchImpl(`https://management.azure.com${this.group}${path}${path.includes('?') ? '&' : '?'}api-version=${path.startsWith('/providers') ? api : '2021-04-01'}`, { ...init, headers: { authorization: `Bearer ${await this.token.get()}`, ...(init.body ? { 'content-type': 'application/json' } : {}) }, signal: AbortSignal.timeout(60_000) })
  }

  private groupPath(name: string) {
    return `/providers/Microsoft.ContainerInstance/containerGroups/${encodeURIComponent(name)}`
  }

  /** Whether the hub may make container groups in the resource group. */
  async check(): Promise<string | undefined> {
    try {
      const answer = await this.arm('/providers/Microsoft.ContainerInstance/containerGroups')
      if (answer.status === 401 || answer.status === 403) return 'Azure turned the hub away from the resource group: give the identity it signs in with the Contributor role on it.'
      if (!answer.ok) return `Azure answered ${answer.status} for the resource group: is that its id?`
      return undefined
    } catch (error) {
      return `The hub didn’t reach Azure: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  private async wait(ms = this.waitMs) {
    await new Promise((done) => setTimeout(done, ms))
  }

  /**
   * The run's container group, made and running, its address known; then the run's start, over HTTPS to its machine,
   * tried until its session server listens.
   */
  async start(launch: RunLaunch) {
    const name = `binders-${launch.id}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 63)
    const size = sizes[launch.size] ?? sizes.medium
    const certificate = runCertificate(name)
    const sessionKey = randomBytes(24).toString('base64url')
    const body = {
      location: this.region,
      properties: {
        osType: 'Linux',
        restartPolicy: 'Never',
        sku: 'Standard',
        containers: [{
          name: 'machine',
          properties: {
            image: this.image ?? launch.image,
            resources: { requests: { cpu: size.cpu, memoryInGB: size.memoryInGB } },
            ports: [{ port: this.port, protocol: 'TCP' }],
            environmentVariables: [
              { name: 'BINDERS_SESSION_PORT', value: String(this.port) },
              { name: 'BINDERS_SESSION_TLS_CERT', value: certificate.cert },
              { name: 'BINDERS_SESSION_TLS_KEY', secureValue: certificate.key },
              { name: 'BINDERS_SESSION_KEY', secureValue: sessionKey },
            ],
          },
        }],
        ipAddress: { type: 'Public', ports: [{ port: this.port, protocol: 'TCP' }] },
      },
    }
    const made = await this.arm(this.groupPath(name), { method: 'PUT', body: JSON.stringify(body) })
    if (!made.ok) throw new Error(`Azure didn’t make its container (${made.status}): ${(await made.text().catch(() => '')).slice(0, 300)}`)
    try {
      // Its address, once Azure has one for it (a minute or two, with the image to pull).
      let ip: string | undefined
      for (let i = 0; i < 150 && !ip; i++) {
        const got = (await (await this.arm(this.groupPath(name))).json().catch(() => ({}))) as { properties?: { provisioningState?: string; ipAddress?: { ip?: string }; instanceView?: { state?: string } } }
        if (got.properties?.provisioningState === 'Failed') throw new Error('Azure couldn’t start its container: see the resource group in the portal.')
        if (got.properties?.ipAddress?.ip && got.properties.instanceView?.state === 'Running') ip = got.properties.ipAddress.ip
        else await this.wait()
      }
      if (!ip) throw new Error('its container didn’t get an address in time')
      const ref: Ref = { name, ip, cert: certificate.cert, key: sessionKey }
      const machine = this.machineFetch(certificate.cert)
      let why = ''
      for (let i = 0; i < 60; i++) {
        try {
          const answer = await machine(`https://${ip}:${this.port}/start`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders-session': sessionKey }, body: JSON.stringify({ env: launch.env }) })
          if (answer.ok) return { ref: JSON.stringify(ref) }
          why = `${answer.status}: ${(await answer.text().catch(() => '')).slice(0, 200)}`
          if (answer.status !== 502 && answer.status !== 503) break
        } catch (error) {
          why = (error as Error).message
        }
        await this.wait()
      }
      throw new Error(`its machine didn’t take the run (${why})`)
    } catch (error) {
      await this.remove(name).catch(() => undefined)
      throw error
    }
  }

  async alive(ref: string) {
    const { name } = JSON.parse(ref) as Ref
    try {
      const answer = await this.arm(this.groupPath(name))
      if (answer.status === 404) return false
      if (!answer.ok) return undefined
      const got = (await answer.json()) as { properties?: { instanceView?: { state?: string } } }
      const state = got.properties?.instanceView?.state
      if (state === 'Running' || state === 'Pending') return true
      if (state === 'Succeeded' || state === 'Failed' || state === 'Stopped' || state === 'Terminated') return false
      return undefined
    } catch {
      return undefined
    }
  }

  private async remove(name: string) {
    const answer = await this.arm(this.groupPath(name), { method: 'DELETE' })
    if (!answer.ok && answer.status !== 404) throw new Error(`Azure didn’t remove its container (${answer.status})`)
  }

  /** Its container group, removed: stopped if it runs, and gone either way, so nothing of it is billed or left. */
  async stop(ref: string) {
    await this.remove((JSON.parse(ref) as Ref).name)
  }

  /** The relay's channel to its machine: a WebSocket over HTTPS to its address, the run's certificate pinned. */
  async channel(ref: string, relayKey: string): Promise<RelayChannel> {
    const { ip, cert, key } = JSON.parse(ref) as Ref
    return { kind: 'ws', url: `wss://${ip}:${this.port}/relay`, headers: { 'x-binders-session': key, [relayKeyHeader]: relayKey }, ca: cert }
  }
}
