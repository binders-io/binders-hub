import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { KV } from '../kv.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import type { CloudStore } from './store.ts'

// Setting a cloud up in one paste (Settings → Cloud runs). The hub makes a one-time code and a line to paste in the
// cloud's own shell (Azure Cloud Shell, AWS CloudShell), signed in there already: the line fetches a script with the
// code in it, which makes what the hub needs with the cloud's own CLI, says each step to the hub as it goes, and gives
// the hub what it made. The hub then connects the cloud itself (CloudStore) and the page shows it ready. Nobody types
// an endpoint, an id or a key.

export type SetupKind = 'azure' | 'aws' | 'cloudflare'
export type SetupState = 'waiting' | 'running' | 'connecting' | 'choosing' | 'done' | 'failed'

export interface SetupView {
  code: string
  kind: SetupKind
  region?: string
  state: SetupState
  steps: { at: string; text: string }[]
  error?: string
  /** The cloud it made, once connected. */
  cloud?: string
  /** Cloudflare accounts to choose from, when the token reaches more than one. */
  accounts?: { id: string; name: string }[]
}

interface Kept extends SetupView {
  by: string
  at: string
}

/** Where session pools run, of Azure's regions (its sessions documentation), most asked for first. */
export const azureRegions: [string, string][] = [
  ['eastus', 'East US'], ['eastus2', 'East US 2'], ['westus2', 'West US 2'], ['westus3', 'West US 3'], ['centralus', 'Central US'],
  ['northcentralus', 'North Central US'], ['southcentralus', 'South Central US'], ['canadacentral', 'Canada Central'], ['brazilsouth', 'Brazil South'],
  ['northeurope', 'North Europe'], ['westeurope', 'West Europe'], ['uksouth', 'UK South'], ['francecentral', 'France Central'],
  ['germanywestcentral', 'Germany West Central'], ['swedencentral', 'Sweden Central'], ['switzerlandnorth', 'Switzerland North'],
  ['norwayeast', 'Norway East'], ['polandcentral', 'Poland Central'], ['italynorth', 'Italy North'], ['australiaeast', 'Australia East'],
  ['southeastasia', 'Southeast Asia'], ['eastasia', 'East Asia'], ['japaneast', 'Japan East'], ['koreacentral', 'Korea Central'],
  ['centralindia', 'Central India'], ['uaenorth', 'UAE North'], ['southafricanorth', 'South Africa North'],
]

/** Where Lambda MicroVMs run (AWS's launch and its first expansion). */
export const awsRegions: [string, string][] = [
  ['us-east-1', 'US East (N. Virginia)'], ['us-east-2', 'US East (Ohio)'], ['us-west-2', 'US West (Oregon)'], ['eu-west-1', 'Europe (Ireland)'],
  ['eu-central-1', 'Europe (Frankfurt)'], ['ap-northeast-1', 'Asia Pacific (Tokyo)'], ['ap-southeast-1', 'Asia Pacific (Singapore)'],
  ['ap-southeast-2', 'Asia Pacific (Sydney)'], ['ap-south-1', 'Asia Pacific (Mumbai)'], ['eu-west-2', 'Europe (London)'],
]

const keepSeconds = 3600
const keyOf = (code: string) => `cloud-setup:${code}`
const words: Record<SetupKind, string> = { azure: 'Azure', aws: 'AWS', cloudflare: 'Cloudflare' }

/** The cloud's own shell, signed in already, where the line is pasted. */
export function shellFor(kind: 'azure' | 'aws', region: string) {
  return kind === 'azure' ? 'https://shell.azure.com/bash' : `https://${region}.console.aws.amazon.com/cloudshell/home?region=${region}`
}

/**
 * The hub's own managed identity, when it runs on an Azure VM that has one: its object id, from a token Azure's
 * instance metadata gives it. Undefined anywhere else, quickly.
 */
export async function azurePrincipal(fetchImpl: typeof fetch = fetch): Promise<string | undefined> {
  try {
    const answer = await fetchImpl('http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fmanagement.azure.com%2F', { headers: { Metadata: 'true' }, signal: AbortSignal.timeout(2_000) })
    if (!answer.ok) return undefined
    const token = ((await answer.json()) as { access_token?: string }).access_token ?? ''
    const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { oid?: string }
    return claims.oid && /^[0-9a-f-]{36}$/i.test(claims.oid) ? claims.oid : undefined
  } catch {
    return undefined
  }
}

export interface CloudSetupsOptions {
  kv: KV
  clouds: CloudStore
  /** The hub's address, as a cloud's shell reaches it. */
  publicUrl: string
  /** The machine image the cloud runs. */
  image: string
  /** The hub's own Azure identity, when it has one (azurePrincipal). */
  principal?: () => Promise<string | undefined>
  /** How long to keep trying a cloud that was just made, while its permissions reach it: tries, and the wait between. */
  connecting?: { tries: number; waitMs: number }
}

export class CloudSetups {
  private o: CloudSetupsOptions

  constructor(options: CloudSetupsOptions) {
    this.o = options
  }

  private async load(code: string): Promise<Kept | undefined> {
    if (!/^[\w-]{20,64}$/.test(code)) return undefined
    const kept = await this.o.kv.get(keyOf(code)).catch(() => null)
    return kept ? (JSON.parse(kept) as Kept) : undefined
  }

  private async save(kept: Kept) {
    await this.o.kv.set(keyOf(kept.code), JSON.stringify(kept), keepSeconds)
  }

  private async step(kept: Kept, text: string, state?: SetupState) {
    kept.steps = [...kept.steps, { at: new Date().toISOString(), text: text.slice(0, 300) }].slice(-40)
    if (state) kept.state = state
    await this.save(kept)
  }

  /** A setup begun for Azure or AWS: its code, the line to paste, and the shell to paste it in. */
  async start(by: string, kind: SetupKind, region: string) {
    if (kind !== 'azure' && kind !== 'aws') throw new Refused('Azure and AWS are set up from their own shell; Cloudflare with a token.')
    const regions = kind === 'azure' ? azureRegions : awsRegions
    if (!regions.some(([id]) => id === region)) throw new Refused(`Choose one of the regions where ${words[kind]} has ${kind === 'azure' ? 'session pools' : 'MicroVMs'}.`)
    const code = randomBytes(18).toString('base64url')
    await this.save({ code, kind, region, by, at: new Date().toISOString(), state: 'waiting', steps: [] })
    return { code, command: `curl -fsSL ${this.o.publicUrl}/cloud/setup/${code} | bash`, open: shellFor(kind, region) }
  }

  /** What a setup's page shows. */
  async view(code: string): Promise<SetupView | undefined> {
    const kept = await this.load(code)
    if (!kept) return undefined
    const { by: _by, at: _at, ...view } = kept
    return view
  }

  /** The script for a setup's code, with the hub, the code, its region and the image filled in; nothing secret in it. */
  async script(code: string): Promise<string | undefined> {
    const kept = await this.load(code)
    if (!kept || (kept.kind !== 'azure' && kept.kind !== 'aws') || kept.state === 'done') return undefined
    const template = await readFile(new URL(`./scripts/${kept.kind}.sh`, import.meta.url), 'utf8')
    const principal = kept.kind === 'azure' ? ((await this.o.principal?.()) ?? '') : ''
    const values: Record<string, string> = { __HUB__: this.o.publicUrl, __CODE__: code, __REGION__: kept.region ?? '', __IMAGE__: this.o.image, __PRINCIPAL__: principal }
    for (const value of Object.values(values)) if (/['\n\\]/.test(value)) throw new Refused('A setup value can’t go in the script as it is.')
    return template.replace(/__(HUB|CODE|REGION|IMAGE|PRINCIPAL)__/g, (name) => values[name] ?? '')
  }

  /**
   * What a setup's script says: a step it's on, that it failed and why, or what it made. What it made is checked and
   * connected by the hub, which keeps trying a while: a role given a moment ago takes a few minutes to reach the hub.
   */
  async report(code: string, body: { step?: unknown; failed?: unknown; result?: unknown }) {
    const kept = await this.load(code)
    if (!kept || kept.state === 'done') return false
    if (typeof body.step === 'string') await this.step(kept, body.step, 'running')
    else if (typeof body.failed === 'string') {
      kept.error = body.failed.slice(0, 400)
      await this.step(kept, kept.error, 'failed')
    } else if (body.result && typeof body.result === 'object') {
      await this.step(kept, `Connecting the hub to ${words[kept.kind]}`, 'connecting')
      void this.connect(kept, body.result as Record<string, unknown>)
    }
    return true
  }

  /** A cloud made by a setup, connected: added (in place of one it made before), and tried until it answers. */
  async connect(kept: Kept, result: Record<string, unknown>) {
    const { tries, waitMs } = this.o.connecting ?? { tries: 16, waitMs: 15_000 }
    const input = { ...result, kind: kept.kind, name: `${words[kept.kind]} ${kept.region ?? ''}`.trim() }
    let why = ''
    for (let i = 0; i < tries; i++) {
      try {
        const cloud = await this.o.clouds.add(kept.by, input, { replace: true })
        kept.cloud = cloud.id
        delete kept.error
        await this.step(kept, `Connected: ${words[kept.kind]} is ready for cloud runs`, 'done')
        log.info({ cloud: cloud.id }, 'A cloud was set up from its shell')
        return
      } catch (error) {
        why = error instanceof Error ? error.message : String(error)
        if (i === 0) await this.step(kept, `Waiting for ${words[kept.kind]} to let the hub in (a role takes a few minutes to arrive)`)
        await new Promise((done) => setTimeout(done, waitMs))
      }
    }
    kept.error = why
    await this.step(kept, `The hub couldn’t connect: ${why}`, 'failed')
  }

  /** A setup the hub does itself, from a token (Cloudflare): begun with its first step said. */
  async begin(by: string, kind: SetupKind, first: string) {
    const code = randomBytes(18).toString('base64url')
    const kept: Kept = { code, kind, by, at: new Date().toISOString(), state: 'running', steps: [] }
    await this.step(kept, first)
    return { kept, code }
  }

  /** A step of a setup the hub does itself, said; or its end. */
  async say(kept: Kept, text: string, state?: SetupState, extra: Partial<Kept> = {}) {
    Object.assign(kept, extra)
    await this.step(kept, text, state)
  }

}
