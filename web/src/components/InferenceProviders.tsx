import { useEffect, useMemo, useState } from 'react'
import { Boxes, Plus, RefreshCw, Search, Share2, Trash2 } from 'lucide-react'
import { call } from '../data/api'
import { LoadFailed, failedFrom, type Failed } from './LoadFailed'
import { attempt } from './Toast'
import { ConfirmButton } from './ConfirmButton'
import { Segmented } from './HubOptionsPanel'
import { DataTable, Dialog, EmptyState, Field, Section, Status, type Column } from '../kit'
import { providerWords, type CatalogueModel, type HubJob, type ModelApi, type ProviderKind, type ProviderView } from '../../../shared/inference.ts'

// Settings → Inference providers: every provider of models the hub has (inference/catalogue.ts), what each offers, and
// adding one: Anthropic or OpenAI by a key, Azure by its resource and deployments, any server that speaks OpenAI's API
// by its address. Your machines' model servers are here too, found as they link. A Binder's owners and admins add its
// own; the hub's admins add them for every Binder, and share a Binder's.

interface Catalogue { providers: ProviderView[]; models: CatalogueModel[] }

const apiWords: Record<ModelApi, string> = { anthropic: 'Anthropic’s API', 'openai-chat': 'OpenAI chat', 'openai-responses': 'OpenAI Responses' }
const jobWords: Record<HubJob, string> = { chat: 'Chat', embeddings: 'Finding by meaning', transcription: 'Writing down audio', speech: 'Reading out' }

const providerColumns = (models: CatalogueModel[]): Column<ProviderView>[] => [
  { key: 'name', header: 'Provider', cell: (p) => p.name, text: (p) => p.name, phone: 'title', width: '28%' },
  { key: 'kind', header: 'What', cell: (p) => providerWords[p.kind] },
  { key: 'models', header: 'Models', cell: (p) => String(models.filter((m) => m.provider === p.id && !m.hidden).length), width: '90px' },
  { key: 'who', header: 'For', cell: (p) => (p.derived ? 'Every Binder' : p.scope ? 'This Binder' : 'Every Binder'), width: '120px' },
  { key: 'state', header: 'State', cell: (p) => <Status tone={p.needs || p.listError ? 'waiting' : 'ok'}>{p.needs ? `Needs ${p.needs}` : p.listError ? 'Couldn’t list' : p.local ? 'On your network' : 'Ready'}</Status>, width: '150px' },
]

/** The providers, their models, and adding or changing one. `admin`: a hub admin; `manager`: the Binder's owner or admin. */
export function InferenceProviders({ admin, manager }: { admin: boolean; manager: boolean }) {
  const [catalogue, setCatalogue] = useState<Catalogue>()
  const [adding, setAdding] = useState(false)
  const [open, setOpen] = useState<string>()
  // A load that fails says why, rather than looking like one still on its way.
  const [failed, setFailed] = useState<Failed>()
  const load = () => call<Catalogue>('GET', '/api/inference').then((got) => {
    if (Array.isArray(got?.providers)) { setCatalogue(got); setFailed(undefined) } else setFailed({ why: 'The hub answered with something that isn’t a list of providers.', notHere: false })
  }, (error: Error) => setFailed(failedFrom(error)))
  useEffect(() => {
    void load()
  }, [])
  const provider = catalogue?.providers.find((p) => p.id === open)
  return (
    <Section title="Providers" lead="Every provider of models the hub has: any agent, anywhere, and each of the hub’s jobs can be given any of their models."
      action={admin || manager ? <button type="button" className="button small" aria-label="Add a provider" onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" />Add</button> : undefined}>
      {failed && !catalogue ? (
        <LoadFailed failed={failed} what="the providers" icon={Boxes} onRetry={() => { setFailed(undefined); void load() }} />
      ) : <DataTable label="Providers" columns={providerColumns(catalogue?.models ?? [])} rows={catalogue?.providers ?? []} rowKey={(p) => p.id} onRowPress={(p) => setOpen(p.id)} rowLabel={(p) => `Open ${p.name}`} loading={!catalogue}
        empty={<EmptyState compact icon={<Boxes size={18} />} title="No providers yet" line="Add Anthropic, OpenAI, Azure or a server of your own, or link a machine that serves models." />} />}
      {adding && <AddProvider admin={admin} onClose={() => setAdding(false)} onAdded={() => { setAdding(false); void load() }} />}
      {provider && catalogue && <ProviderDialog provider={provider} models={catalogue.models.filter((m) => m.provider === provider.id)} admin={admin} manager={manager} onClose={() => setOpen(undefined)} onChanged={() => void load()} />}
    </Section>
  )
}

/** Adding a provider: what it is, then only what that kind needs. */
function AddProvider({ admin, onClose, onAdded }: { admin: boolean; onClose: () => void; onAdded: () => void }) {
  const [kind, setKind] = useState<Exclude<ProviderKind, 'machine' | 'gateway'>>('anthropic')
  const [name, setName] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [key, setKey] = useState('')
  const [deployments, setDeployments] = useState<{ name: string; api: ModelApi }[]>([{ name: '', api: 'openai-chat' }])
  const [binderOnly, setBinderOnly] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(false)
  const add = async () => {
    setBusy(true)
    setProblem(undefined)
    try {
      await call('POST', '/api/inference/providers', { kind, ...(name.trim() ? { name: name.trim() } : {}), ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}), ...(kind === 'azure' ? { models: deployments.filter((d) => d.name.trim()) } : {}), ...(admin && binderOnly ? { binderOnly: true } : {}) })
      onAdded()
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog title="Add a provider" onClose={onClose} footer={<><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" disabled={busy} onClick={() => void add()}>{busy ? 'Adding…' : 'Add'}</button></>}>
      <Field label="What it is" group>
        <Segmented id="provider-kind" value={kind} disabled={busy} choices={[['anthropic', 'Anthropic'], ['openai', 'OpenAI'], ['azure', 'Azure'], ['compatible', 'A server by its address']]} onChange={setKind} />
      </Field>
      <Field label="Name" hint="What people see it as.">
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={providerWords[kind]} />
      </Field>
      {(kind === 'azure' || kind === 'compatible') && (
        <Field label="Address" hint={kind === 'azure' ? 'Its resource: https://<name>.services.ai.azure.com' : 'Where it answers OpenAI’s API: https://…/v1'}>
          <input value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} spellCheck={false} placeholder="https://" />
        </Field>
      )}
      <Field label="Key" hint={kind === 'compatible' ? 'If it wants one. The hub keeps it sealed, and it never leaves the hub.' : 'The hub keeps it sealed, and it never leaves the hub.'}>
        <input type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false} />
      </Field>
      {kind === 'azure' && (
        <Field label="Deployments" group hint="Each by its name, and the API it’s asked in.">
          {deployments.map((d, i) => (
            <div key={i} className="provider-deployment">
              <input aria-label={`Deployment ${i + 1}`} value={d.name} onChange={(e) => setDeployments(deployments.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} placeholder="DeepSeek-V4.1-Flash-1017" spellCheck={false} />
              <select aria-label={`Deployment ${i + 1}’s API`} value={d.api} onChange={(e) => setDeployments(deployments.map((x, j) => (j === i ? { ...x, api: e.target.value as ModelApi } : x)))}>
                {(Object.keys(apiWords) as ModelApi[]).map((api) => <option key={api} value={api}>{apiWords[api]}</option>)}
              </select>
            </div>
          ))}
          <button type="button" className="button small" onClick={() => setDeployments([...deployments, { name: '', api: 'openai-chat' }])}><Plus size={13} aria-hidden="true" />Another</button>
        </Field>
      )}
      {admin && (
        <label className="check"><input type="checkbox" checked={binderOnly} onChange={(e) => setBinderOnly(e.target.checked)} /> Only for this Binder</label>
      )}
      {!admin && <p className="faint">It’s for this Binder alone, until a hub admin shares it with every Binder.</p>}
      {problem && <p className="model-agent-result bad" role="alert">{problem}</p>}
    </Dialog>
  )
}

/** A provider opened: its models, listing them again, adding one by hand, sharing it, removing it. */
function ProviderDialog({ provider: p, models, admin, manager, onClose, onChanged }: { provider: ProviderView; models: CatalogueModel[]; admin: boolean; manager: boolean; onClose: () => void; onChanged: () => void }) {
  const [name, setName] = useState('')
  const [api, setApi] = useState<ModelApi>(p.kind === 'anthropic' ? 'anthropic' : 'openai-chat')
  const may = !p.derived && (admin || (manager && !!p.scope))
  const path = `/api/inference/providers/${encodeURIComponent(p.id)}`
  return (
    <Dialog title={p.name} onClose={onClose} size="large">
      <p className="faint">{providerWords[p.kind]}{p.baseUrl ? ` · ${p.baseUrl}` : ''}{p.scope ? ' · this Binder’s own' : ''}{p.listError ? ` · ${p.listError}` : ''}</p>
      <ModelPicker models={models} label={`${p.name}’s models`} />
      {may && (
        <div className="provider-actions">
          {p.listing === 'listed' && <button type="button" className="button small" onClick={() => void attempt(async () => { await call('POST', `${path}/refresh`); onChanged() })}><RefreshCw size={13} aria-hidden="true" />List its models again</button>}
          {admin && p.scope && <button type="button" className="button small" onClick={() => void attempt(async () => { await call('POST', `${path}/share`); onChanged() })}><Share2 size={13} aria-hidden="true" />Share with every Binder</button>}
          <ConfirmButton className="button small danger" question="Remove it? Press again" label={`Remove ${p.name}`} onConfirm={() => void attempt(async () => { await call('DELETE', path); onChanged(); onClose() })}><Trash2 size={13} aria-hidden="true" />Remove</ConfirmButton>
        </div>
      )}
      {may && (
        <form className="provider-add-model" onSubmit={(e) => { e.preventDefault(); void attempt(async () => { await call('POST', `${path}/models`, { name, api }); setName(''); onChanged() }) }}>
          <Field label="Add a model by its name" hint="One it doesn’t list, or an Azure deployment.">
            <input value={name} onChange={(e) => setName(e.target.value)} spellCheck={false} />
          </Field>
          <select aria-label="Its API" value={api} onChange={(e) => setApi(e.target.value as ModelApi)}>
            {(Object.keys(apiWords) as ModelApi[]).map((a) => <option key={a} value={a}>{apiWords[a]}</option>)}
          </select>
          <button type="submit" className="button small" disabled={!name.trim()}>Add</button>
        </form>
      )}
    </Dialog>
  )
}

/**
 * Models to choose from, searchable, grouped by provider, each marked: on your network or out in a cloud, through a
 * gateway, which API it's asked in, and what it's for. `job` keeps to the models for that job; `onChoose` makes them
 * choosable (P2, P3 use it for the hub's jobs and an agent's model).
 */
export function ModelPicker({ models, label, job, value, onChoose }: { models: CatalogueModel[]; label: string; job?: HubJob; value?: string; onChoose?: (id: string) => void }) {
  const [query, setQuery] = useState('')
  const shown = useMemo(() => models.filter((m) => !m.hidden && (!job || m.jobs.includes(job)) && (!query.trim() || `${m.provider} ${m.name}`.toLowerCase().includes(query.trim().toLowerCase()))), [models, job, query])
  return (
    <div className="model-picker">
      <label className="model-picker-search"><Search size={14} aria-hidden="true" /><input aria-label={`Find in ${label}`} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Find a model" /></label>
      <ul aria-label={label}>
        {shown.map((m) => (
          <li key={m.id} className={m.id === value ? 'chosen' : undefined}>
            {onChoose ? <button type="button" onClick={() => onChoose(m.id)} aria-pressed={m.id === value}>{m.label}</button> : <span className="mono">{m.label}</span>}
            <span className="faint">{[m.local ? 'On your network' : m.gateway ? 'Through a gateway' : 'Cloud', m.api && apiWords[m.api], m.jobs.map((j) => jobWords[j]).join(', '), m.contextWindow && `${Math.round(m.contextWindow / 1000)}k`].filter(Boolean).join(' · ')}</span>
          </li>
        ))}
        {!shown.length && <li className="faint">{query ? 'No model by that name.' : 'No models yet.'}</li>}
      </ul>
    </div>
  )
}
