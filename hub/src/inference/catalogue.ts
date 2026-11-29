import type { KV } from '../kv.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import type { Sealer } from '../secrets.ts'
import type { MachineView } from '../brain/machines.ts'
import { isGateway, jobsOf } from '../brain/autoPick.ts'
import { onOwnNetwork } from '../brain/settings.ts'
import { onThisNetwork, refusal } from '../tell.ts'
import { providerWords, splitModelId, type CatalogueModel, type HubJob, type ModelApi, type ProviderKind, type ProviderView } from '../../../shared/inference.ts'

// The hub's inference catalogue (shared/inference.ts): every provider of models it has, kept in the hub's own store with
// its key sealed, and every model each offers. Anthropic and OpenAI by a key; Azure OpenAI or Foundry by its resource,
// its deployments typed in; any server that speaks OpenAI's chat API by its address; and each model server on the hub's
// machines (and gateways there), found as they link rather than added. A provider added from a Binder is that Binder's
// alone until a hub admin shares it, so one Binder's key isn't spent for every Binder.

interface StoredModel {
  name: string
  api?: ModelApi
  jobs?: HubJob[]
  hidden?: boolean
  contextWindow?: number
  maxOutput?: number
}

interface StoredProvider {
  id: string
  kind: Exclude<ProviderKind, 'machine' | 'gateway'>
  name: string
  baseUrl?: string
  /** Its key, sealed. */
  key?: string
  scope?: { binder: string }
  addedBy: string
  addedAt: string
  /** Models typed in (Azure's deployments, or any by hand), and what's said of listed ones. */
  models: StoredModel[]
  /** What it listed, when it last did. */
  listed?: StoredModel[]
  listedAt?: string
  listError?: string
}

const storeKey = 'inference'
const kinds = ['anthropic', 'openai', 'azure', 'compatible'] as const
const defaultBase: Partial<Record<StoredProvider['kind'], string>> = { anthropic: 'https://api.anthropic.com', openai: 'https://api.openai.com/v1' }
const slug = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 32) || 'provider'
const text = (value: unknown, most = 300) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, most) : undefined)

/** What a model a provider lists is for, and the API it's asked in, from its name. */
export function guessModel(kind: ProviderKind, name: string): Pick<StoredModel, 'api' | 'jobs'> {
  if (kind === 'anthropic') return { api: 'anthropic', jobs: ['chat'] }
  const lower = name.toLowerCase()
  // As the hub tells your machines' models apart (autoPick.ts), with names the clouds use besides.
  const known = jobsOf(name, 'openai') as HubJob[]
  if (/embed/.test(lower) || (known.length && !known.includes('chat') && known.includes('embeddings'))) return { jobs: ['embeddings'] }
  if (/whisper|transcri/.test(lower) || (known.length && !known.includes('chat') && known.includes('transcription'))) return { jobs: known.includes('speech') ? ['transcription', 'speech'] : ['transcription'] }
  if (/tts|speech|kokoro/.test(lower) || (known.length && !known.includes('chat') && known.includes('speech'))) return { jobs: ['speech'] }
  if (kind === 'openai' && /^(gpt-5|o\d|codex)/.test(lower)) return { api: 'openai-responses', jobs: ['chat'] }
  return { api: 'openai-chat', jobs: ['chat'] }
}

/** What's wrong with an address a person gave a provider, in words; nothing when it's fine. */
export function whatsWrongWithAddress(address: string, admin: boolean): string | undefined {
  let url: URL
  try {
    url = new URL(address)
  } catch {
    return 'Give its address: https://….'
  }
  if (url.username || url.password) return 'The address can’t have a name or password in it.'
  if ((url.protocol === 'http:' || url.protocol === 'https:') && onThisNetwork(url.hostname)) {
    return admin ? undefined : `${url.hostname} is on this hub’s own machine or network, which only a hub admin can have a model reached at.`
  }
  return refusal(address)
}

/** A model as the hub reaches it (Inference.resolve): never sent anywhere. */
export interface Resolved {
  model: CatalogueModel
  api: ModelApi
  /** Its address; none for Anthropic's own. */
  baseURL?: string
  apiKey?: string
  /** On one of the hub's machines: reached through it. */
  machine?: string
  /** Anthropic's own: it takes Anthropic's server-side fallback. */
  native?: boolean
}

export interface InferenceOptions {
  kv: KV
  sealer: Sealer
  /** The hub's machines, whose model servers and gateways are providers of their own. */
  machines?: () => MachineView[]
  fetch?: typeof fetch
}

export class Inference {
  private o: InferenceOptions
  private stored: StoredProvider[] = []
  /** Changes with every change, for whatever keeps a model made from the catalogue. */
  version = 0

  constructor(options: InferenceOptions) {
    this.o = options
  }

  async load() {
    const kept = await this.o.kv.get(storeKey).catch(() => null)
    this.stored = kept ? ((JSON.parse(kept) as { providers?: StoredProvider[] }).providers ?? []) : []
    return this
  }

  private async save() {
    this.version += 1
    await this.o.kv.set(storeKey, JSON.stringify({ version: 1, providers: this.stored }))
    for (const listener of this.listeners) listener()
  }

  private listeners: (() => void)[] = []

  /** Called after every change, for whatever made a model from the catalogue. */
  onChange(listener: () => void) {
    this.listeners.push(listener)
  }

  /**
   * One model, as the hub reaches it: its address, its key unsealed, the API it's asked in, and the machine it's on. The
   * hub's alone, never sent anywhere. With no Binder, only a provider every Binder uses (the hub's own jobs); with one,
   * that Binder's own too.
   */
  resolve(id: string, binder?: string): Resolved | string {
    const split = splitModelId(id)
    if (!split) return 'That isn’t a model’s id.'
    const stored = this.stored.find((p) => p.id === split.provider)
    if (stored) {
      if (stored.scope && stored.scope.binder !== binder) return binder ? 'That model’s provider is another Binder’s.' : 'That model’s provider is one Binder’s own: a hub admin shares it with every Binder first.'
      const model = this.modelsOf(stored).find((m) => m.name === split.name)
      if (!model) return `${stored.name} has no ${split.name}.`
      const key = stored.key ? this.openKey(stored.key) : undefined
      if (stored.kind !== 'compatible' && !key) return `${stored.name} needs its key again.`
      const base = (stored.baseUrl ?? defaultBase[stored.kind] ?? '').replace(/\/+$/, '')
      const api: ModelApi = model.api ?? (stored.kind === 'anthropic' ? 'anthropic' : 'openai-chat')
      if (stored.kind === 'anthropic') return { model, api: 'anthropic', ...(stored.baseUrl ? { baseURL: base } : {}), ...(key ? { apiKey: key } : {}), native: true }
      if (stored.kind === 'azure') {
        const resource = base.replace(/\/(openai|anthropic)(\/v1)?$/, '')
        return { model, api, baseURL: api === 'anthropic' ? `${resource}/anthropic` : `${resource}/openai/v1`, ...(key ? { apiKey: key } : {}) }
      }
      return { model, api, baseURL: base, ...(key ? { apiKey: key } : {}) }
    }
    const derived = this.derived().find((d) => d.view.id === split.provider)
    if (!derived) return `There’s no ${split.provider} on this hub: it may be a machine that isn’t linked now.`
    const model = derived.models.find((m) => m.name === split.name)
    if (!model) return `${derived.view.name} doesn’t serve ${split.name} now.`
    return { model, api: 'openai-chat', baseURL: derived.view.baseUrl!, machine: derived.view.machine! }
  }

  private openKey(sealed: string) {
    try {
      return this.o.sealer.open(sealed)
    } catch {
      return undefined
    }
  }

  /** The model servers and gateways on the hub's machines that are linked now. */
  private derived(): { view: ProviderView; models: CatalogueModel[] }[] {
    const out: { view: ProviderView; models: CatalogueModel[] }[] = []
    for (const machine of this.o.machines?.() ?? []) {
      if (!machine.online) continue
      for (const server of machine.servers ?? []) {
        if (server.url === 'say:') continue
        let port = ''
        try {
          port = new URL(server.url).port
        } catch {
          continue
        }
        const gateway = isGateway(server, machine.facts?.memoryGb)
        const id = `${machine.id}:${port || server.kind}`
        const view: ProviderView = { id, kind: gateway ? 'gateway' : 'machine', name: `${server.kind} on ${machine.name}`, baseUrl: server.url, machine: machine.id, machineName: machine.name, keySet: false, listing: 'machine', local: !gateway, derived: true }
        out.push({ view, models: server.models.map((name) => ({ id: `${id}/${name}`, provider: id, name, label: name, jobs: jobsOf(name, server.kind) as HubJob[], ...(jobsOf(name, server.kind).includes('chat') ? { api: 'openai-chat' as const } : {}), local: !gateway, ...(gateway ? { gateway: true } : {}), source: 'machine' as const })) })
      }
    }
    return out
  }

  private viewOf(p: StoredProvider, admin: boolean): ProviderView {
    const base = p.baseUrl ?? defaultBase[p.kind]
    const needs = p.kind !== 'compatible' && !p.key ? 'its key' : p.kind === 'azure' && !p.models.length ? 'a deployment' : undefined
    return {
      id: p.id, kind: p.kind, name: p.name, ...(admin && base ? { baseUrl: base } : {}), keySet: !!p.key,
      listing: p.kind === 'azure' ? 'typed' : 'listed', ...(p.scope ? { scope: p.scope } : {}), local: !!base && onOwnNetwork(base),
      ...(needs ? { needs } : {}), addedBy: p.addedBy, addedAt: p.addedAt, ...(p.listedAt ? { listedAt: p.listedAt } : {}), ...(p.listError ? { listError: p.listError } : {}),
    }
  }

  private modelsOf(p: StoredProvider): CatalogueModel[] {
    const local = !!(p.baseUrl ?? defaultBase[p.kind]) && onOwnNetwork(p.baseUrl ?? defaultBase[p.kind]!)
    const byName = new Map<string, StoredModel>()
    for (const m of p.listed ?? []) byName.set(m.name, m)
    for (const m of p.models) byName.set(m.name, { ...byName.get(m.name), ...m })
    return [...byName.values()].map((m) => {
      const guessed = guessModel(p.kind, m.name)
      const jobs = m.jobs ?? guessed.jobs ?? ['chat']
      const api = m.api ?? guessed.api
      return { id: `${p.id}/${m.name}`, provider: p.id, name: m.name, label: m.name, jobs, ...(jobs.includes('chat') && api ? { api } : {}), local, source: p.models.some((t) => t.name === m.name) ? 'typed' as const : 'listed' as const, ...(m.hidden ? { hidden: true } : {}), ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}), ...(m.maxOutput ? { maxOutput: m.maxOutput } : {}) }
    })
  }

  /** Whether a Binder may use a stored provider: one shared hub-wide, or its own. */
  private visible(p: StoredProvider, binder?: string) {
    return !p.scope || p.scope.binder === binder
  }

  /** The catalogue as a viewer sees it: what their Binder may use, addresses for the hub's admins alone. */
  list(viewer: { admin: boolean; binder?: string }): { providers: ProviderView[]; models: CatalogueModel[] } {
    const stored = this.stored.filter((p) => viewer.admin || this.visible(p, viewer.binder))
    const derived = this.derived()
    return {
      providers: [...stored.map((p) => this.viewOf(p, viewer.admin)), ...derived.map((d) => ({ ...d.view, ...(viewer.admin ? {} : { baseUrl: undefined }) }))],
      models: [...stored.flatMap((p) => this.modelsOf(p)), ...derived.flatMap((d) => d.models)],
    }
  }

  /** One model of the catalogue a Binder may use, by its id, or why not. */
  model(id: string, binder?: string): CatalogueModel | string {
    const split = splitModelId(id)
    if (!split) return 'That isn’t a model’s id: <provider>/<model>.'
    const stored = this.stored.find((p) => p.id === split.provider)
    if (stored && !this.visible(stored, binder)) return 'That model’s provider is another Binder’s.'
    const found = this.list({ admin: true }).models.find((m) => m.id === id)
    return found ?? `There’s no ${id} on this hub.`
  }

  private find(id: string) {
    const found = this.stored.find((p) => p.id === id)
    if (!found) throw new Refused('There’s no such provider here: it may be one of your machines’, which come and go with them.')
    return found
  }

  /** Whether someone may change a provider: a hub admin, or a Binder's manager for that Binder's own. */
  private mayChange(p: StoredProvider, who: { admin: boolean; binder?: string; manager: boolean }) {
    if (who.admin) return
    if (who.manager && p.scope && p.scope.binder === who.binder) return
    throw new Refused(p.scope ? 'Only this Binder’s owners and admins, or the hub’s admins, can change it.' : 'Only the hub’s admins can change a provider every Binder uses.')
  }

  /**
   * A provider added: by a hub admin (hub-wide unless they keep it to the Binder), or by a Binder's manager (that
   * Binder's alone). Its key sealed, its address checked, its models listed where it lists them.
   */
  async add(by: string, input: Record<string, unknown>, who: { admin: boolean; binder?: string; manager: boolean }): Promise<ProviderView> {
    if (!who.admin && !who.manager) throw new Refused('Only the hub’s admins, or this Binder’s owners and admins, can add a provider.')
    const kind = input.kind as StoredProvider['kind']
    if (!kinds.includes(kind)) throw new Refused('Say what it is: Anthropic, OpenAI, Azure, or a server that speaks OpenAI’s API.')
    const name = text(input.name, 60) ?? providerWords[kind]
    const baseUrl = text(input.baseUrl, 500)?.replace(/\/+$/, '')
    if ((kind === 'azure' || kind === 'compatible') && !baseUrl) throw new Refused(kind === 'azure' ? 'Give its resource’s address: https://<name>.services.ai.azure.com.' : 'Give its address: https://…/v1.')
    if (baseUrl) {
      const wrong = whatsWrongWithAddress(baseUrl, who.admin)
      if (wrong) throw new Refused(wrong)
    }
    const key = text(input.key, 400)
    if ((kind === 'anthropic' || kind === 'openai' || kind === 'azure') && !key) throw new Refused('Give its key: the hub keeps it sealed, and it never leaves the hub.')
    const scoped = !who.admin || input.binderOnly === true
    let id = slug(text(input.id, 32) ?? name)
    if (/^m-/.test(id)) id = `p-${id}`
    for (let n = 2; this.stored.some((p) => p.id === id); n++) id = `${slug(name)}-${n}`
    const models: StoredModel[] = Array.isArray(input.models) ? (input.models as unknown[]).flatMap((m) => {
      const model = m as Record<string, unknown>
      const modelName = text(model.name, 200)
      return modelName ? [{ name: modelName, ...(model.api === 'anthropic' || model.api === 'openai-chat' || model.api === 'openai-responses' ? { api: model.api } : {}) }] : []
    }) : []
    const provider: StoredProvider = { id, kind, name, ...(baseUrl ? { baseUrl } : {}), ...(key ? { key: this.o.sealer.seal(key) } : {}), ...(scoped && who.binder ? { scope: { binder: who.binder } } : {}), addedBy: by, addedAt: new Date().toISOString(), models }
    this.stored.push(provider)
    await this.save()
    if (kind !== 'azure') await this.refresh(id, who).catch(() => undefined)
    log.info({ provider: id, kind, scope: provider.scope?.binder ?? 'hub' }, 'An inference provider was added')
    return this.viewOf(provider, who.admin)
  }

  /** Its name, address or key changed; a key is never kept for an address on another host. */
  async change(id: string, input: Record<string, unknown>, who: { admin: boolean; binder?: string; manager: boolean }) {
    const p = this.find(id)
    this.mayChange(p, who)
    const name = text(input.name, 60)
    if (name) p.name = name
    if (input.baseUrl !== undefined) {
      const baseUrl = text(input.baseUrl, 500)?.replace(/\/+$/, '')
      if (baseUrl) {
        const wrong = whatsWrongWithAddress(baseUrl, who.admin)
        if (wrong) throw new Refused(wrong)
      }
      const host = (u?: string) => {
        try {
          return u ? new URL(u).host : undefined
        } catch {
          return undefined
        }
      }
      if (host(baseUrl) !== host(p.baseUrl)) delete p.key
      if (baseUrl) p.baseUrl = baseUrl
      else delete p.baseUrl
    }
    const key = text(input.key, 400)
    if (key) p.key = this.o.sealer.seal(key)
    await this.save()
    return this.viewOf(p, who.admin)
  }

  async remove(id: string, who: { admin: boolean; binder?: string; manager: boolean }) {
    const p = this.find(id)
    this.mayChange(p, who)
    this.stored = this.stored.filter((x) => x.id !== id)
    await this.save()
  }

  /** A Binder's provider shared with every Binder: a hub admin's to do. */
  async share(id: string, who: { admin: boolean }) {
    if (!who.admin) throw new Refused('Only the hub’s admins can share a provider with every Binder.')
    const p = this.find(id)
    delete p.scope
    await this.save()
    return this.viewOf(p, true)
  }

  /** A model typed in (an Azure deployment, or one it doesn't list), or what's said of one it lists. */
  async addModel(id: string, input: Record<string, unknown>, who: { admin: boolean; binder?: string; manager: boolean }) {
    const p = this.find(id)
    this.mayChange(p, who)
    const name = text(input.name, 200)
    if (!name) throw new Refused('Say which model, or which deployment.')
    const api = input.api === 'anthropic' || input.api === 'openai-chat' || input.api === 'openai-responses' ? input.api : undefined
    const jobs = Array.isArray(input.jobs) ? (input.jobs as unknown[]).filter((j): j is HubJob => j === 'chat' || j === 'embeddings' || j === 'transcription' || j === 'speech') : undefined
    p.models = [...p.models.filter((m) => m.name !== name), { name, ...(api ? { api } : {}), ...(jobs?.length ? { jobs } : {}), ...(input.hidden === true ? { hidden: true } : {}) }]
    await this.save()
    return this.modelsOf(p).find((m) => m.name === name)!
  }

  async removeModel(id: string, name: string, who: { admin: boolean; binder?: string; manager: boolean }) {
    const p = this.find(id)
    this.mayChange(p, who)
    p.models = p.models.filter((m) => m.name !== name)
    await this.save()
  }

  /** Its address and key, for a provider's own requests: the hub's alone. */
  private reach(p: StoredProvider) {
    const base = (p.baseUrl ?? defaultBase[p.kind] ?? '').replace(/\/+$/, '')
    const key = p.key ? this.o.sealer.open(p.key) : undefined
    if (p.kind === 'anthropic') return { url: `${base}/v1/models?limit=1000`, headers: { ...(key ? { 'x-api-key': key } : {}), 'anthropic-version': '2023-06-01' } }
    if (p.kind === 'azure') return { url: `${base}/openai/v1/models`, headers: { ...(key ? { 'api-key': key, authorization: `Bearer ${key}` } : {}) } }
    return { url: `${base}/models`, headers: { ...(key ? { authorization: `Bearer ${key}` } : {}) } }
  }

  /** Its models, as it lists them now (Azure's base models are suggestions only: its deployments are typed in). */
  async refresh(id: string, who: { admin: boolean; binder?: string; manager: boolean }) {
    const p = this.find(id)
    this.mayChange(p, who)
    const { url, headers } = this.reach(p)
    try {
      const answer = await (this.o.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(20_000) })
      if (!answer.ok) throw new Error(answer.status === 401 || answer.status === 403 ? 'it turned the key away' : `it answered ${answer.status}`)
      const body = (await answer.json()) as { data?: { id?: string; max_model_len?: number; context_length?: number }[] }
      const listed = (body.data ?? []).flatMap((m) => (typeof m.id === 'string' ? [{ name: m.id, ...(m.max_model_len || m.context_length ? { contextWindow: m.max_model_len ?? m.context_length } : {}) }] : []))
      if (p.kind !== 'azure') p.listed = listed
      p.listedAt = new Date().toISOString()
      delete p.listError
    } catch (error) {
      p.listError = `Its models couldn’t be listed: ${(error as Error).message}`
    }
    await this.save()
    return this.viewOf(p, who.admin)
  }
}
