import { useEffect, useState, type FormEvent } from 'react'
import { Cloud, Laptop, Server, Trash2, TriangleAlert } from 'lucide-react'
import { call } from '../../data/api'
import { attempt } from '../../components/Toast'
import { ConfirmButton } from '../../components/ConfirmButton'
import { Field, Row, Rows, Section, Status } from '../../kit'
import { CopyButton } from './shared'

// Settings → Cloud runs, for the hub's admins: where agents' jobs run when an agent works in the cloud (a machine for
// each job, gone when the job is). Machines of yours host them with `binders host`; clouds are set up here, each
// checked when it's added and usable at once.

interface BackendView {
  id: string
  kind: string
  label: string
  ready: boolean
}

interface CloudView {
  id: string
  kind: 'azure' | 'cloudflare' | 'aws'
  name: string
  endpoint?: string
  identity?: string
  region?: string
  addedBy: string
  ready: boolean
}

const kindWords: Record<string, string> = { host: 'A machine of yours', azure: 'Azure Container Apps sessions', cloudflare: 'Cloudflare Containers', aws: 'AWS Lambda MicroVMs', local: 'This hub’s own machine' }
const kindIcon = (kind: string) => (kind === 'host' ? <Laptop size={16} /> : kind === 'local' ? <Server size={16} /> : <Cloud size={16} />)

export function Clouds() {
  const [backends, setBackends] = useState<BackendView[]>()
  const [clouds, setClouds] = useState<CloudView[]>([])
  const [problem, setProblem] = useState<string>()
  const [adding, setAdding] = useState(false)
  const [hostLine, setHostLine] = useState<string>()

  const load = () => call<{ clouds: CloudView[]; backends: BackendView[] }>('GET', '/api/cloud/clouds').then((got) => {
    setClouds(got.clouds ?? [])
    setBackends(got.backends ?? [])
  }, (error: Error) => setProblem(error.message))
  useEffect(() => {
    void load()
  }, [])

  // The line that makes one of your machines a host: Settings → Brain's line, with binders host in place of add.
  const makeHostLine = () => void attempt(async () => {
    const made = await call<{ install: string }>('POST', '/api/brain/machines/command', {})
    setHostLine(made.install.replace(/ (add|join) --token /, ' host --token '))
  })

  return (
    <>
      <Section title="Where machines run" lead="Each job of an agent that works in the cloud runs on a machine started for it, gone when the job is. An agent that names none gets one of your machines first, then a cloud.">
        {problem && <p className="agent-warning" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
        <Rows label="Where machines run">
          {(backends ?? []).map((b) => (
            <Row key={b.id} icon={kindIcon(b.kind)} title={b.label} meta={kindWords[b.kind] ?? b.kind} status={<Status tone={b.ready ? 'ok' : 'waiting'}>{b.ready ? 'Ready' : 'Not now'}</Status>} trailing="none" />
          ))}
          {backends && !backends.length && <Row icon={<Cloud size={16} />} title="Nowhere yet" meta="Add a machine of yours or a cloud below." trailing="none" />}
        </Rows>
      </Section>

      <Section title="Machines of yours" lead="A Mac, a Linux box or a VM with Docker (or a Mac with Apple’s container tool) runs each job in a container of its own; on Linux with Kata Containers, a Firecracker microVM.">
        <p>Run this once on the machine. It also lends the hub its models, as Settings → Brain’s line does.</p>
        {hostLine
          ? <div className="token-value mono"><span>{hostLine}</span><CopyButton value={hostLine} label="the line" /></div>
          : <button type="button" className="button small" onClick={makeHostLine}>Make a line for a machine</button>}
      </Section>

      <Section title="Clouds" lead="Clouds whose machines start for a job and stop with it." action={!adding ? <button type="button" className="button small" onClick={() => setAdding(true)}>Add a cloud</button> : undefined}>
        {clouds.length > 0 && (
          <Rows label="Clouds">
            {clouds.map((c) => (
              <Row key={c.id} icon={<Cloud size={16} />} title={c.name} meta={`${kindWords[c.kind]}${c.region ? `, ${c.region}` : ''} · added by @${c.addedBy}`} status={<Status tone={c.ready ? 'ok' : 'waiting'}>{c.ready ? 'Ready' : 'Not now'}</Status>}
                trailing={<ConfirmButton className="icon-button" question="Remove it? Press again" label={`Remove ${c.name}`} onConfirm={() => void attempt(async () => { await call('DELETE', `/api/cloud/clouds/${encodeURIComponent(c.id)}`); await load() })}><Trash2 size={14} /></ConfirmButton>} />
            ))}
          </Rows>
        )}
        {adding && <AddCloud onDone={() => { setAdding(false); void load() }} onCancel={() => setAdding(false)} />}
      </Section>
    </>
  )
}

/** A cloud's settings, by its kind: what the hub needs to start a machine there and reach it. */
function AddCloud({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [kind, setKind] = useState<'azure' | 'cloudflare' | 'aws'>('azure')
  const [fields, setFields] = useState<Record<string, string>>({ identity: 'managed' })
  const [problem, setProblem] = useState<string>()
  const [saving, setSaving] = useState(false)
  const set = (name: string) => (event: { target: { value: string } }) => setFields((was) => ({ ...was, [name]: event.target.value }))
  const input = (name: string, label: string, hint?: string, type = 'text') => (
    <Field label={label} hint={hint}><input type={type} value={fields[name] ?? ''} onChange={set(name)} autoComplete="off" spellCheck={false} /></Field>
  )
  const save = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setProblem(undefined)
    try {
      await call('POST', '/api/cloud/clouds', { kind, ...fields })
      onDone()
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="cloud-form add-cloud" onSubmit={(e) => void save(e)}>
      <div className="segmented" role="radiogroup" aria-label="Which cloud">
        {([['azure', 'Azure'], ['cloudflare', 'Cloudflare'], ['aws', 'AWS']] as const).map(([value, label]) => (
          <button key={value} type="button" role="radio" aria-checked={kind === value} className={kind === value ? 'on' : ''} onClick={() => setKind(value)}>{label}</button>
        ))}
      </div>
      {input('name', 'Name', 'What its runs say they run on.')}
      {kind === 'azure' && (
        <>
          {input('endpoint', 'Session pool’s management endpoint', 'A custom-container pool of binders-machine on port 8080 (cloud/azure/README.md): https://<pool>.<environment>.<region>.azurecontainerapps.io')}
          <Field label="The hub signs in" group>
            <div className="segmented" role="radiogroup">
              {([['managed', 'As its VM’s identity'], ['principal', 'As a service principal']] as const).map(([value, label]) => (
                <button key={value} type="button" role="radio" aria-checked={fields.identity === value} className={fields.identity === value ? 'on' : ''} onClick={() => setFields((was) => ({ ...was, identity: value }))}>{label}</button>
              ))}
            </div>
          </Field>
          {fields.identity === 'principal' ? <>{input('tenant', 'Tenant id')}{input('clientId', 'Client id')}{input('secret', 'Client secret', 'Kept sealed on the hub, never shown again.', 'password')}</> : input('clientId', 'Client id of a user-assigned identity', 'Leave it empty for the VM’s own.')}
        </>
      )}
      {kind === 'cloudflare' && <>{input('endpoint', 'Your Worker’s address', 'Binders’ Worker, deployed from cloud/cloudflare: https://binders-machines.<subdomain>.workers.dev')}{input('secret', 'Its secret', 'The BINDERS_SECRET it holds. Kept sealed on the hub.', 'password')}</>}
      {kind === 'aws' && <>{input('region', 'Region', 'Where its MicroVMs run, such as eu-west-1.')}{input('image', 'MicroVM image ARN')}{input('role', 'Execution role ARN')}{input('connector', 'Network connector ARN', 'Its way out to the hub and GitHub.')}<p className="faint">The hub uses the AWS CLI on its own machine, with that machine’s credentials (cloud/aws/README.md).</p></>}
      {problem && <p className="model-agent-result bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
      <footer className="form-actions">
        <button type="button" className="button" onClick={onCancel}>Cancel</button>
        <button type="submit" className="button primary" disabled={saving}>{saving ? 'Checking…' : 'Add it'}</button>
      </footer>
    </form>
  )
}
