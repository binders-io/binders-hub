import { createDecipheriv, createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { gzipSync } from 'node:zlib'
import type { KV } from '../kv.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import type { CloudConfig, CloudStore } from './store.ts'

// Setting a cloud up in one paste (Settings → Cloud runners). The hub makes a one-time code and a line to paste in the
// cloud's own shell (Azure Cloud Shell, AWS CloudShell), signed in there already: the line is the whole script, with the
// code in it, which makes what the hub needs with the cloud's own CLI, says each step to the hub as it goes, and gives
// the hub what it made. The hub then connects the cloud itself (CloudStore) and the page shows it ready. Nobody types
// an endpoint, an id or a key. A shell that can't reach the hub (a hub on a private network) ends with one line to paste
// back in the page instead: what it made, sealed to a key the hub made for this setup alone (openSealed).

export type SetupKind = 'azure' | 'aws' | 'cloudflare'
export type SetupState = 'waiting' | 'running' | 'connecting' | 'choosing' | 'done' | 'failed'

export interface SetupView {
  code: string
  kind: SetupKind
  region?: string
  /** Who reaches whom, for the cloud it makes: the hub its machines, or they the hub. */
  reach: 'machine' | 'hub'
  /** Where its machines reach the hub, when they do and not at its own address (its private one). */
  hubUrl?: string
  state: SetupState
  steps: { at: string; text: string }[]
  error?: string
  /** The cloud it made, once connected. */
  cloud?: string
  /** Cloudflare accounts to choose from, when the token reaches more than one. */
  accounts?: { id: string; name: string }[]
  /** A cloud being taken out of its cloud (a teardown, not a setup): its id, forgotten by the hub when it's done. */
  removing?: string
}

/** A cloud's subscription and resource group, from any of its Azure resource ids or addresses. */
export function azureScope(config: Pick<CloudConfig, 'group' | 'job' | 'endpoint'>) {
  for (const text of [config.group, config.job, config.endpoint]) {
    const found = /\/subscriptions\/([0-9a-f-]{36})\/resourceGroups\/([\w.()-]+)/i.exec(text ?? '')
    if (found) return { subscription: found[1]!, group: found[2]! }
  }
  return undefined
}

/** An AWS cloud's account, from its role's or its image's ARN. */
export const awsAccount = (config: Pick<CloudConfig, 'role' | 'image'>) => /^arn:aws[\w-]*:[\w-]+:[\w-]*:(\d{12}):/.exec(config.role ?? config.image ?? '')?.[1]

interface Kept extends SetupView {
  by: string
  at: string
  /** The private half of the key a paste-back is sealed to, for this setup alone: never shown. */
  seal?: string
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
/** What comes before an X25519 key's 32 bytes in its public key's DER (SubjectPublicKeyInfo). */
const x25519Spki = Buffer.from('302a300506032b656e032100', 'hex')
/** What a paste-back starts with. */
export const pastePrefix = 'binders-setup:'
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

/**
 * A paste-back opened: what a setup's script made, which it sealed to this setup's key with OpenSSL (scripts/common.sh:
 * its own X25519 key, then AES-256-CBC and HMAC-SHA256 with keys from SHA-512 of the shared secret), or why not.
 */
export function openSealed(line: string, privateKey: string): Record<string, unknown> {
  const raw = Buffer.from(line.trim().replace(/^binders-setup:/, '').replace(/\s+/g, ''), 'base64')
  if (raw.length < 32 + 16 + 32 + 16) throw new Refused('That isn’t the line the setup gave you: paste all of it.')
  const theirs = createPublicKey({ key: Buffer.concat([x25519Spki, raw.subarray(0, 32)]), format: 'der', type: 'spki' })
  const iv = raw.subarray(32, 48)
  const mac = raw.subarray(48, 80)
  const sealed = raw.subarray(80)
  const keys = createHash('sha512').update(diffieHellman({ privateKey: createPrivateKey(privateKey), publicKey: theirs })).digest()
  const want = createHmac('sha256', keys.subarray(32)).update(Buffer.concat([iv, sealed])).digest()
  if (!timingSafeEqual(want, mac)) throw new Refused('That line wasn’t sealed for this setup: paste the one its own line gave you.')
  const decipher = createDecipheriv('aes-256-cbc', keys.subarray(0, 32), iv)
  const opened = Buffer.concat([decipher.update(sealed), decipher.final()]).toString('utf8')
  const result = JSON.parse(opened) as unknown
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Refused('That line holds nothing the hub can use.')
  return result as Record<string, unknown>
}

/** Where the hub runs, as its machine's own metadata says (never a credential): for a cloud's network to reach it. */
export interface HubFacts {
  /** An Azure VM: its resource id and private address. */
  azure?: { vm: string; ip: string }
  /** An EC2 instance: its VPC, subnet, security groups and private address. */
  aws?: { vpc: string; subnet: string; groups: string[]; ip: string }
}

/** The hub's facts, asked of Azure's instance metadata, else AWS's (IMDSv2), each quickly; nothing anywhere else. */
export async function hubFacts(fetchImpl: typeof fetch = fetch): Promise<HubFacts> {
  const quick = { signal: AbortSignal.timeout(2_000) }
  try {
    const answer = await fetchImpl('http://169.254.169.254/metadata/instance?api-version=2021-02-01', { headers: { Metadata: 'true' }, ...quick })
    if (answer.ok) {
      const meta = (await answer.json()) as { compute?: { resourceId?: string }; network?: { interface?: { ipv4?: { ipAddress?: { privateIpAddress?: string }[] } }[] } }
      const vm = meta.compute?.resourceId
      const ip = meta.network?.interface?.[0]?.ipv4?.ipAddress?.[0]?.privateIpAddress
      if (vm && ip && /^\/subscriptions\/[\w-]+\/resourceGroups\/[\w.()-]+\/providers\/Microsoft\.Compute\/virtualMachines\/[\w.-]+$/i.test(vm)) return { azure: { vm, ip } }
    }
  } catch {
    // Not on Azure.
  }
  try {
    const token = await (await fetchImpl('http://169.254.169.254/latest/api/token', { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '60' }, ...quick })).text()
    const ask = async (path: string) => {
      const answer = await fetchImpl(`http://169.254.169.254/latest/meta-data/${path}`, { headers: { 'X-aws-ec2-metadata-token': token }, signal: AbortSignal.timeout(2_000) })
      if (!answer.ok) throw new Error(String(answer.status))
      return (await answer.text()).trim()
    }
    const mac = await ask('mac')
    const at = `network/interfaces/macs/${mac}`
    const [vpc, subnet, groups, ip] = await Promise.all([ask(`${at}/vpc-id`), ask(`${at}/subnet-id`), ask(`${at}/security-group-ids`), ask('local-ipv4')])
    if (/^vpc-[0-9a-f]+$/.test(vpc) && /^subnet-[0-9a-f]+$/.test(subnet)) return { aws: { vpc, subnet, groups: groups.split(/\s+/).filter((g) => /^sg-[0-9a-f]+$/.test(g)), ip } }
  } catch {
    // Not on AWS.
  }
  return {}
}

export interface CloudSetupsOptions {
  kv: KV
  clouds: CloudStore
  /** The hub's address, as a cloud's shell reaches it. */
  publicUrl: string
  /** The machine image the cloud runs. */
  image: string
  /**
   * The image as the cloud is to run it: by its digest now (oci.ts, pinnedImage), so a cloud that keeps an old image
   * under a tag doesn't run that. Unsaid, the image as it's named.
   */
  pin?: (image: string) => Promise<string>
  /** The hub's own Azure identity, when it has one (azurePrincipal). */
  principal?: () => Promise<string | undefined>
  /** Where the hub runs (hubFacts), and the port it listens on: for machines on a network of their own to reach it. */
  facts?: () => Promise<HubFacts>
  port?: number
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

  /**
   * A setup begun for Azure or AWS: its code, the line to paste (the whole script, so a shell that can't reach the hub
   * has it all the same), the script as it reads, and the shell to paste it in.
   */
  async start(by: string, kind: SetupKind, region: string, reach: 'machine' | 'hub' = 'hub', hubUrl?: string) {
    if (kind !== 'azure' && kind !== 'aws') throw new Refused('Azure and AWS are set up from their own shell; Cloudflare with a token.')
    if (reach !== 'machine' && reach !== 'hub') throw new Refused('Say who reaches whom: the machines the hub, or the hub the machines.')
    let address: string | undefined
    if (reach === 'machine' && hubUrl) {
      try {
        const url = new URL(hubUrl)
        if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error()
        address = url.origin
      } catch {
        throw new Refused('Give the hub’s address as its machines reach it: an http or https address.')
      }
    }
    const regions = kind === 'azure' ? azureRegions : awsRegions
    if (!regions.some(([id]) => id === region)) throw new Refused(`Choose one of the regions where ${words[kind]} has ${kind === 'azure' ? 'session pools' : 'MicroVMs'}.`)
    const code = randomBytes(18).toString('base64url')
    const pair = generateKeyPairSync('x25519')
    const kept: Kept = { code, kind, region, reach, ...(address ? { hubUrl: address } : {}), by, at: new Date().toISOString(), state: 'waiting', steps: [], seal: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() }
    await this.save(kept)
    const script = await this.script(kept, pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'))
    return { code, command: `echo ${gzipSync(script, { level: 9 }).toString('base64')} | base64 -d | gunzip | bash`, script, open: shellFor(kind, region) }
  }

  /** What a setup's page shows. */
  async view(code: string): Promise<SetupView | undefined> {
    const kept = await this.load(code)
    if (!kept) return undefined
    const { by: _by, at: _at, seal: _seal, ...view } = kept
    return view
  }

  /** A setup's script, with the hub, the code, its region, the image and the key to seal with filled in; nothing secret. */
  private async script(kept: Kept, seal: string): Promise<string> {
    const read = (name: string) => readFile(new URL(`./scripts/${name}.sh`, import.meta.url), 'utf8')
    const [template, common] = await Promise.all([read(kept.kind), read('common')])
    const principal = kept.kind === 'azure' ? ((await this.o.principal?.()) ?? '') : ''
    const image = this.o.pin ? await this.o.pin(this.o.image).catch((error: Error) => {
      log.warn({ image: this.o.image, why: error.message }, 'The machine image’s digest wasn’t found: the setup names it by its tag')
      return this.o.image
    }) : this.o.image
    // Where the hub is, for a network of the cloud's own to reach it: its VM (Azure) or its VPC (AWS), and its address.
    const facts = kept.reach === 'machine' ? await this.o.facts?.().catch(() => ({}) as HubFacts) : undefined
    const values: Record<string, string> = {
      __HUB__: this.o.publicUrl, __CODE__: kept.code, __REGION__: kept.region ?? '', __IMAGE__: image, __PRINCIPAL__: principal, __REACH__: kept.reach, __SEAL__: seal,
      __HUB_ADDRESS__: kept.hubUrl ?? '', __HUB_VM__: facts?.azure?.vm ?? '', __HUB_VPC__: facts?.aws?.vpc ?? '', __HUB_SUBNET__: facts?.aws?.subnet ?? '', __HUB_GROUPS__: facts?.aws?.groups.join(' ') ?? '',
    }
    for (const value of Object.values(values)) if (/['\n\\]/.test(value)) throw new Refused('A setup value can’t go in the script as it is.')
    return template.replace('# __COMMON__\n', common).replace(/__(HUB_ADDRESS|HUB_VM|HUB_VPC|HUB_SUBNET|HUB_GROUPS|HUB|CODE|REGION|IMAGE|PRINCIPAL|REACH|SEAL)__/g, (name) => values[name] ?? '')
  }

  /** The hub's private address, where it has one (an Azure VM, an EC2 instance), for a cloud's machines on its network. */
  async privateAddress(): Promise<{ azure?: string; aws?: string }> {
    const facts = await this.o.facts?.().catch(() => ({}) as HubFacts)
    const port = this.o.port ?? 4400
    return { ...(facts?.azure ? { azure: `http://${facts.azure.ip}:${port}` } : {}), ...(facts?.aws ? { aws: `http://${facts.aws.ip}:${port}` } : {}) }
  }

  /** A setup's paste-back: what its script made, sealed to its key, opened and connected as a report of it would be. */
  async paste(code: string, line: string) {
    const kept = await this.load(code)
    if (!kept || kept.state === 'done' || !kept.seal) throw new Refused('That setup is over, or was never begun: make another line.')
    const result = openSealed(line, kept.seal)
    if (kept.removing) return this.finishTeardown(kept)
    await this.step(kept, `Connecting the hub to ${words[kept.kind]}`, 'connecting')
    void this.connect(kept, result)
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
      if (kept.removing) await this.finishTeardown(kept)
      else {
        await this.step(kept, `Connecting the hub to ${words[kept.kind]}`, 'connecting')
        void this.connect(kept, body.result as Record<string, unknown>)
      }
    }
    return true
  }

  /** A cloud made by a setup, connected: added (in place of one it made before), and tried until it answers. */
  async connect(kept: Kept, result: Record<string, unknown>) {
    const { tries, waitMs } = this.o.connecting ?? { tries: 16, waitMs: 15_000 }
    const input = { ...result, kind: kept.kind, reach: kept.reach ?? 'machine', ...(kept.reach === 'machine' && kept.hubUrl ? { hubUrl: kept.hubUrl } : {}), name: `${words[kept.kind]} ${kept.region ?? ''}`.trim() }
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

  /**
   * A cloud taken out of its cloud, not only off the hub: a line for the cloud's own shell (scripts/*-teardown.sh) that
   * deletes what its setup made there, and tells the hub, which forgets the cloud (finishTeardown). `others` are the
   * hub's other clouds: an AWS account another still uses keeps its roles and IAM user.
   */
  async startTeardown(by: string, cloud: CloudConfig, others: CloudConfig[]) {
    if (cloud.kind !== 'azure' && cloud.kind !== 'aws') throw new Refused('Only an Azure or AWS cloud is taken out from its own shell.')
    const values: Record<string, string> = { __HUB__: this.o.publicUrl }
    if (cloud.kind === 'azure') {
      const scope = azureScope(cloud)
      if (!scope) throw new Refused('The hub doesn’t know which subscription and resource group this cloud is in: remove it from the hub only, and delete the resource group binders-runs yourself.')
      // Every Azure cloud in a subscription is in its one group binders-runs: while another on the hub is, the group,
      // its network and a service principal they share stay. The hub's firewall rule has one name for every job.
      const sharing = others.filter((o) => o.id !== cloud.id && o.kind === 'azure' && azureScope(o)?.subscription === scope.subscription && azureScope(o)?.group === scope.group)
      const network = !!cloud.job && !sharing.some((o) => o.job)
      // A job's network was peered with the hub's: the teardown takes that peering off the hub's network too.
      const facts = network ? await this.o.facts?.().catch(() => ({}) as HubFacts) : undefined
      Object.assign(values, {
        __SUBSCRIPTION__: scope.subscription,
        __GROUP__: scope.group,
        __KEEP_GROUP__: sharing.length ? '1' : '0',
        __CLIENT_ID__: cloud.identity === 'principal' && !sharing.some((o) => o.clientId === cloud.clientId) ? cloud.clientId ?? '' : '',
        __HUB_VM__: facts?.azure?.vm ?? '',
        __KEEP_RULE__: others.some((o) => o.id !== cloud.id && o.kind === 'azure' && o.job) ? '1' : '0',
      })
    } else {
      const account = awsAccount(cloud) ?? ''
      const shared = !!account && others.some((o) => o.id !== cloud.id && o.kind === 'aws' && awsAccount(o) === account)
      Object.assign(values, { __REGION__: cloud.region ?? '', __ACCOUNT__: account, __KEEP_IAM__: shared ? '1' : '0' })
    }
    const code = randomBytes(18).toString('base64url')
    const pair = generateKeyPairSync('x25519')
    const kept: Kept = { code, kind: cloud.kind, ...(cloud.region ? { region: cloud.region } : {}), reach: cloud.reach ?? 'machine', by, at: new Date().toISOString(), state: 'waiting', steps: [], seal: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), removing: cloud.id }
    await this.save(kept)
    Object.assign(values, { __CODE__: code, __SEAL__: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64') })
    for (const value of Object.values(values)) if (/['\n\\]/.test(value)) throw new Refused('A value of this cloud can’t go in the script as it is.')
    const read = (name: string) => readFile(new URL(`./scripts/${name}.sh`, import.meta.url), 'utf8')
    const [template, common] = await Promise.all([read(`${cloud.kind}-teardown`), read('common')])
    const script = template.replace('# __COMMON__\n', common).replace(/__([A-Z_]+)__/g, (name) => values[name] ?? name)
    return { code, command: `echo ${gzipSync(script, { level: 9 }).toString('base64')} | base64 -d | gunzip | bash`, script, open: shellFor(cloud.kind, cloud.region ?? '') }
  }

  /** A teardown done: the cloud forgotten by the hub, and said so. */
  private async finishTeardown(kept: Kept) {
    const id = kept.removing!
    if (this.o.clouds.list().some((c) => c.id === id)) await this.o.clouds.remove(id)
    kept.cloud = id
    await this.step(kept, `Done: what Binders made in ${words[kept.kind]} is deleted, and the hub has forgotten the cloud`, 'done')
    log.info({ cloud: id }, 'A cloud was taken out of its cloud and off the hub')
  }

  /** A setup the hub does itself, from a token (Cloudflare): begun with its first step said. */
  async begin(by: string, kind: SetupKind, first: string, reach: 'machine' | 'hub' = 'hub') {
    const code = randomBytes(18).toString('base64url')
    const kept: Kept = { code, kind, reach, by, at: new Date().toISOString(), state: 'running', steps: [] }
    await this.step(kept, first)
    return { kept, code }
  }

  /** A step of a setup the hub does itself, said; or its end. */
  async say(kept: Kept, text: string, state?: SetupState, extra: Partial<Kept> = {}) {
    Object.assign(kept, extra)
    await this.step(kept, text, state)
  }

}
