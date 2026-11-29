import type { CloudSize } from '../../../shared/work.ts'
import { AzureToken, type AzureAuth } from './sessions.ts'
import type { RunBackend, RunLaunch } from './runs.ts'

// Cloud runs on Azure Container Apps Jobs: an execution of one manual job for each run, started through Azure's
// resource manager with the run's variables, and nothing running between them. Its machines reach the hub (a job takes
// no requests): at the hub's address, or at its private one, from a network that reaches it (the job's environment in a
// subnet peered with the hub's; cloud/azure). binders-machine boots straight into its run (no session mode).

const api = '2026-07-01'

/** Cores and memory for each size, within what the Consumption profile gives a replica (4 cores, 8 GiB at most). */
const sizes: Record<CloudSize, { cpu: number; memory: string }> = {
  small: { cpu: 1, memory: '2Gi' },
  medium: { cpu: 2, memory: '4Gi' },
  large: { cpu: 4, memory: '8Gi' },
}

/** An execution as Azure has it. */
interface Execution {
  name?: string
  properties?: { status?: string }
}

export class AzureJobs implements RunBackend {
  readonly kind = 'azure' as const
  readonly pricing = 'azure-jobs' as const
  readonly reach = 'machine' as const
  readonly id: string
  readonly label: string
  /** Where its machines reach the hub. */
  readonly hubUrl?: string
  private job: string
  private image?: string
  private token: AzureToken
  private fetchImpl: typeof fetch

  /** `job` is the job's resource id; `hubUrl`, the hub's address as its machines reach it (the hub's own, unsaid). */
  constructor(options: { name?: string; job: string; auth: AzureAuth; hubUrl?: string; image?: string; fetch?: typeof fetch }) {
    if (!/^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.()-]+\/providers\/Microsoft\.App\/jobs\/[\w-]+$/i.test(options.job)) throw new Error('That isn’t a Container Apps job’s resource id.')
    this.job = options.job
    this.fetchImpl = options.fetch ?? fetch
    this.token = new AzureToken(options.auth, 'https://management.azure.com/', this.fetchImpl)
    this.hubUrl = options.hubUrl?.replace(/\/+$/, '')
    this.image = options.image
    const name = this.job.split('/').at(-1)!
    this.id = `azure:${options.name ?? name}`
    this.label = `Azure Container Apps Jobs (${options.name ?? name})`
  }

  ready() {
    return true
  }

  /** What a run of a size gets: within the Consumption profile's limits. */
  resources(size: CloudSize) {
    const got = sizes[size] ?? sizes.medium
    return { cpus: got.cpu, memoryGb: Number.parseFloat(got.memory) }
  }

  private async arm(path: string, init: RequestInit = {}) {
    const url = path.startsWith('https://') ? path : `https://management.azure.com${this.job}${path}${path.includes('?') ? '&' : '?'}api-version=${api}`
    return this.fetchImpl(url, { ...init, headers: { authorization: `Bearer ${await this.token.get()}`, ...(init.body ? { 'content-type': 'application/json' } : {}) }, signal: AbortSignal.timeout(60_000) })
  }

  /** Whether the hub reaches the job with what it was given. */
  async check(): Promise<string | undefined> {
    try {
      const answer = await this.arm('')
      if (answer.status === 401 || answer.status === 403) return 'Azure turned the hub away from the job: give the identity it signs in with the Container Apps Jobs Operator role on it.'
      if (!answer.ok) return `Azure answered ${answer.status} for the job: is that its resource id?`
      return undefined
    } catch (error) {
      return `The hub didn’t reach Azure: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /**
   * An execution of the job for the run: its whole template given (an override replaces all of it), the run's variables
   * in its container's environment, and the execution's name as the run's ref.
   */
  async start(launch: RunLaunch) {
    const size = sizes[launch.size] ?? sizes.medium
    const env = Object.entries(launch.env).filter(([name]) => name !== 'BINDERS_RELAY_KEY').map(([name, value]) => ({ name, value }))
    const body = { containers: [{ name: 'machine', image: this.image ?? launch.image, env, resources: { cpu: size.cpu, memory: size.memory } }] }
    let answer = await this.arm('/start', { method: 'POST', body: JSON.stringify(body) })
    if (!answer.ok) throw new Error(`Azure didn’t start the job (${answer.status}): ${(await answer.text().catch(() => '')).slice(0, 300)}`)
    // Accepted for later: Azure says where the execution will be, and when to ask.
    for (let i = 0; answer.status === 202 && i < 30; i++) {
      const location = answer.headers.get('location')
      if (!location) break
      await new Promise((done) => setTimeout(done, Math.min(10, Number(answer.headers.get('retry-after')) || 2) * 1000))
      answer = await this.arm(location)
      if (!answer.ok && answer.status !== 202) throw new Error(`Azure didn’t say how the job’s start went (${answer.status})`)
    }
    const execution = (await answer.json().catch(() => ({}))) as Execution & { id?: string }
    const name = execution.name ?? execution.id?.split('/').at(-1)
    if (!name) throw new Error('Azure didn’t say which execution it started.')
    return { ref: name }
  }

  async alive(ref: string) {
    try {
      const answer = await this.arm(`/executions/${encodeURIComponent(ref)}`)
      if (answer.status === 404) return false
      if (!answer.ok) return undefined
      const status = ((await answer.json()) as Execution).properties?.status
      if (status === 'Running' || status === 'Processing') return true
      if (status === 'Succeeded' || status === 'Failed' || status === 'Stopped' || status === 'Degraded') return false
      return undefined
    } catch {
      return undefined
    }
  }

  async stop(ref: string) {
    const answer = await this.arm(`/executions/${encodeURIComponent(ref)}/stop`, { method: 'POST' })
    if (!answer.ok && answer.status !== 404) throw new Error(`Azure didn’t stop the job’s execution (${answer.status})`)
  }
}
