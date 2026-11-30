import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { Bot, Check, Cloud, ExternalLink, Laptop, LoaderCircle, Server, Trash2, TriangleAlert } from 'lucide-react'
import { call } from '../../data/api'
import { attempt } from '../../components/Toast'
import { ConfirmButton } from '../../components/ConfirmButton'
import { Dialog, Field, Row, Rows, Section, Status } from '../../kit'
import { CloudMonth, CloudNow } from '../../components/CloudUsage'
import { CopyButton } from './shared'
import { useStore } from '../../data/store'
import { CloudDialog } from '../../components/CloudRuns'
import { isModelAgent } from '../../components/modelAgent'

// Settings → Cloud runners, for the hub's admins: where agents' jobs run when an agent works in the cloud (a machine for
// each job, gone when the job is), and connecting another in one paste. Azure and AWS: choose a region, open the
// cloud's own shell (signed in already) and paste the line; the hub does the rest, or, where the shell can't reach the
// hub, paste back the line it ends with. Cloudflare: make the token its page has ticked, paste it once. A machine of
// yours: one line on it. Each cloud is set up for who reaches whom: the hub its machines (for a hub on a private
// network, which they can't reach), or its machines the hub, at its address.

interface BackendView { id: string; kind: string; label: string; ready: boolean }
interface Rates { perCpuHour?: number; perGiBHour?: number; perRunStart?: number; idlePerHour?: number }
interface CloudView { id: string; kind: 'azure' | 'cloudflare' | 'aws'; name: string; region?: string; reach?: Reach; rates?: Rates; addedBy: string; ready: boolean; removing?: string }
type Reach = 'hub' | 'machine'
interface Dialed { id: string; name: string; addresses: string[]; port: number; open: boolean }
interface Regions { azure?: { id: string; name: string }[]; aws?: { id: string; name: string }[]; cloudflareToken?: string; hubUrl?: string; privateHubUrl?: { azure?: string; aws?: string } }
interface SetupView { code: string; kind: string; state: 'waiting' | 'running' | 'connecting' | 'choosing' | 'done' | 'failed'; steps: { at: string; text: string }[]; error?: string; cloud?: string }
type Kind = 'azure' | 'aws' | 'cloudflare' | 'machine'

const kindWords: Record<string, string> = { host: 'A machine of yours', azure: 'Azure Container Apps sessions', cloudflare: 'Cloudflare Containers', aws: 'AWS Lambda MicroVMs', local: 'This hub’s own machine' }
const kindIcon = (kind: string) => (kind === 'host' ? <Laptop size={16} /> : kind === 'local' ? <Server size={16} /> : <Cloud size={16} />)
const tiles: { kind: Kind; title: string; line: string }[] = [
  { kind: 'azure', title: 'Azure', line: 'Container Instances or Container Apps Jobs: a container for each job.' },
  { kind: 'aws', title: 'AWS', line: 'Lambda MicroVMs: a Firecracker microVM for each job.' },
  { kind: 'cloudflare', title: 'Cloudflare', line: 'Containers on Cloudflare’s network.' },
  { kind: 'machine', title: 'A machine of yours', line: 'A Mac or Linux box with Docker.' },
]

export function Clouds() {
  const [backends, setBackends] = useState<BackendView[]>()
  const [clouds, setClouds] = useState<CloudView[]>([])
  const [problem, setProblem] = useState<string>()
  const [open, setOpen] = useState<Kind>()
  const [dialed, setDialed] = useState<Dialed[]>([])
  const [pricing, setPricing] = useState<CloudView>()
  const [removing, setRemoving] = useState<CloudView>()

  const load = () => Promise.all([
    call<{ clouds?: CloudView[]; backends?: BackendView[] }>('GET', '/api/cloud/clouds').then((got) => {
      setClouds(got.clouds ?? [])
      setBackends(got.backends ?? [])
    }, (error: Error) => setProblem(error.message)),
    call<{ machines?: Dialed[] }>('GET', '/api/brain/dialed').then((got) => setDialed(got.machines ?? []), () => undefined),
  ])
  useEffect(() => {
    void load()
  }, [])

  return (
    <>
      <Section title="Where machines run" lead="Each job of an agent that works in the cloud runs on a machine started for it, gone when the job is. An agent that names none gets one of your machines first, then a cloud.">
        {problem && <p className="agent-warning" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
        <Rows label="Where machines run">
          {(backends ?? []).map((b) => {
            const cloud = clouds.find((c) => c.id === b.id)
            return (
              <Row key={b.id} icon={kindIcon(b.kind)} title={b.label} meta={`${kindWords[b.kind] ?? b.kind}${cloud?.reach === 'hub' ? ' · the hub reaches its machines' : ''}${cloud ? ` · connected by @${cloud.addedBy}` : ''}`} status={<Status tone={b.ready ? 'ok' : 'waiting'}>{b.ready ? 'Ready' : 'Not now'}</Status>}
                trailing={cloud ? <span className="cloud-row-actions"><button type="button" className="button small" onClick={() => setPricing(cloud)}>Prices</button><button type="button" className="button small" onClick={() => setRemoving(cloud)}><Trash2 size={13} aria-hidden="true" /> Remove…</button></span> : 'none'} />
            )
          })}
          {/* A cloud being taken out of its cloud takes no runs, so it isn't among where machines run: said here until it's gone. */}
          {clouds.filter((c) => c.removing && !(backends ?? []).some((b) => b.id === c.id)).map((c) => (
            <Row key={c.id} icon={kindIcon(c.kind)} title={c.name} meta={`${kindWords[c.kind] ?? c.kind} · no runs go to it while it’s being removed`} status={<Status tone="waiting">Being removed</Status>}
              trailing={<span className="cloud-row-actions"><button type="button" className="button small" onClick={() => void attempt(async () => { await call('POST', `/api/cloud/clouds/${encodeURIComponent(c.id)}/keep`); await load() })}>Keep it</button><button type="button" className="button small" onClick={() => setRemoving(c)}><Trash2 size={13} aria-hidden="true" /> Remove…</button></span>} />
          ))}
          {backends && !backends.length && <Row icon={<Cloud size={16} />} title="Nowhere yet" meta="Connect a cloud or a machine of yours below." trailing="none" />}
        </Rows>
        {dialed.length > 0 && (
          <Rows label="Machines the hub dials">
            {dialed.map((m) => (
              <Row key={m.id} icon={<Laptop size={16} />} title={m.name} meta={`The hub dials it at ${m.addresses.join(', ')}, port ${m.port}`} status={<Status tone={m.open ? 'ok' : 'waiting'}>{m.open ? 'Reached' : 'Not reached'}</Status>}
                trailing={<ConfirmButton className="icon-button" question="Stop dialing it? Press again" label={`Stop dialing ${m.name}`} onConfirm={() => void attempt(async () => { await call('DELETE', `/api/brain/dialed/${encodeURIComponent(m.id)}`); await load() })}><Trash2 size={14} /></ConfirmButton>} />
            ))}
          </Rows>
        )}
      </Section>

      {pricing && <PricesDialog cloud={pricing} onClose={() => setPricing(undefined)} onSaved={() => { setPricing(undefined); void load() }} />}
      {removing && <RemoveCloud cloud={removing} onClose={() => { setRemoving(undefined); void load() }} onGone={() => void load()} />}

      <CloudNow />

      <CloudMonth />

      <CloudAgents backends={backends ?? []} />

      <Section title="Connect" lead="One click and one paste: the hub sets up and connects the rest itself.">
        <div className="cloud-tiles" role="radiogroup" aria-label="What to connect">
          {tiles.map((t) => (
            <button key={t.kind} type="button" role="radio" aria-checked={open === t.kind} className={`cloud-tile${open === t.kind ? ' on' : ''}`} onClick={() => setOpen(open === t.kind ? undefined : t.kind)}>
              <strong>{t.title}</strong>
              <span>{t.line}</span>
            </button>
          ))}
        </div>
        {(open === 'azure' || open === 'aws') && <ShellSetup key={open} kind={open} onDone={() => void load()} />}
        {open === 'cloudflare' && <CloudflareSetup onDone={() => void load()} />}
        {open === 'machine' && <MachineSetup backends={backends ?? []} onLinked={() => void load()} />}
      </Section>
    </>
  )
}

/** A cloud's own prices (a discount, another region), or its list prices where they're left empty. */
function PricesDialog({ cloud, onClose, onSaved }: { cloud: CloudView; onClose: () => void; onSaved: () => void }) {
  const fields: [keyof Rates, string, string][] = [
    ['perCpuHour', 'A core, an hour', 'US dollars'],
    ['perGiBHour', 'A GB of memory, an hour', 'US dollars'],
    ['perRunStart', 'Each run’s start', 'Where the cloud charges one'],
    ['idlePerHour', 'An hour with nothing running', 'What it keeps ready between runs'],
  ]
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map(([k]) => [k, cloud.rates?.[k] === undefined ? '' : String(cloud.rates[k])])))
  const save = () => void attempt(async () => {
    await call('PATCH', `/api/cloud/clouds/${encodeURIComponent(cloud.id)}/rates`, values)
    onSaved()
  })
  return (
    <Dialog title={`${cloud.name}: prices`} onClose={onClose} footer={<><button type="button" className="button" onClick={onClose}>Cancel</button><button type="button" className="button primary" onClick={save}>Save</button></>}>
      <p className="faint">Its runs’ cost is estimated at these. Leave one empty for the cloud’s list price.</p>
      {fields.map(([key, label, hint]) => (
        <Field key={key} label={label} hint={hint}>
          <input inputMode="decimal" value={values[key]} placeholder="List price" onChange={(e) => setValues({ ...values, [key]: e.target.value })} />
        </Field>
      ))}
    </Dialog>
  )
}

/** This Binder's agents and where each works: on its own runner, or in the cloud, a machine for each job; changed here too. */
function CloudAgents({ backends }: { backends: BackendView[] }) {
  const { state } = useStore()
  const [open, setOpen] = useState<string>()
  const agents = state.agents.filter((a) => !a.revoked && !isModelAgent(a) && !a.sandbox)
  const agent = agents.find((a) => a.id === open)
  if (!agents.length) return null
  const where = (id?: string) => (id ? backends.find((b) => b.id === id)?.label ?? id : 'wherever there’s room')
  return (
    <Section title="Agents in the cloud" lead="An agent in the cloud gets a machine for each job, started when the job is given out and gone when it’s done. Its own runner, if it has one, takes work beside.">
      <Rows label="Agents in the cloud">
        {agents.map((a) => (
          <Row key={a.id} icon={<Bot size={16} />} title={a.name}
            meta={a.cloud?.on ? `In the cloud, ${a.cloud.size ?? 'medium'}, on ${where(a.cloud.backend)}` : `On its own runner${a.runsOn ? `, ${a.runsOn}` : ''}`}
            status={<Status tone={a.cloud?.on ? 'ok' : 'waiting'}>{a.cloud?.on ? 'In the cloud' : 'Not in the cloud'}</Status>}
            trailing={<button type="button" className="button small" onClick={() => setOpen(a.id)}><Cloud size={13} aria-hidden="true" /> {a.cloud?.on ? 'Change…' : 'In the cloud…'}</button>} />
        ))}
      </Rows>
      {agent && <CloudDialog key={agent.id} agent={agent} onClose={() => setOpen(undefined)} />}
    </Section>
  )
}

/** A setup's steps as its script or the hub says them, followed until it's done or stops. */
function useSetup(code: string | undefined, onDone: () => void) {
  const [setup, setSetup] = useState<SetupView>()
  const done = useRef(onDone)
  done.current = onDone
  useEffect(() => {
    if (!code) return
    let stopped = false
    let timer = 0
    const look = async () => {
      const got = await call<SetupView>('GET', `/api/cloud/setup/${code}`).catch(() => undefined)
      if (stopped) return
      if (got) {
        setSetup(got)
        if (got.state === 'done') done.current()
        if (got.state === 'done' || got.state === 'failed') return
      }
      timer = window.setTimeout(() => void look(), 2000)
    }
    timer = window.setTimeout(() => void look(), 500)
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [code])
  return setup
}

function Steps({ setup }: { setup?: SetupView }) {
  if (!setup) return <p className="faint" role="status"><LoaderCircle size={14} className="spin" aria-hidden="true" /> Waiting for the line to be pasted…</p>
  const busy = setup.state !== 'done' && setup.state !== 'failed'
  const last = setup.steps.length - 1
  return (
    <div className="cloud-steps" role="status">
      {setup.steps.length === 0 && <p className="faint"><LoaderCircle size={14} className="spin" aria-hidden="true" /> Waiting for the line to be pasted…</p>}
      <ol>
        {setup.steps.map((s, i) => (
          <li key={i} className={i === last && busy ? 'now' : ''}>
            {i === last && busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
            <span>{s.text}</span>
          </li>
        ))}
      </ol>
      {setup.state === 'failed' && <p className="agent-warning" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {setup.error ?? 'It stopped.'}</p>}
    </div>
  )
}

/** What a cloud's cleanup deletes in it, and what stays there when it's only forgotten here. */
const cleanup: Record<CloudView['kind'], { deletes: string; stays: string; shell?: string }> = {
  azure: {
    deletes: 'the resource group binders-runs (its containers, or its job, environment and network, and the roles given on them), the peering and firewall rule it made on the hub’s network, and the service principal it made for the hub, if it made one. What another Azure cloud on this hub shares with it stays',
    stays: 'the resource group binders-runs and what’s in it, any peering or firewall rule it made on the hub’s network, and its service principal',
    shell: 'Azure Cloud Shell',
  },
  aws: {
    deletes: 'the MicroVM image of binders-machine, its network connector, its security group and the rule letting it reach the hub, its bucket, and the roles and IAM user it made for the hub (kept when another AWS cloud on this hub is in the same account)',
    stays: 'the MicroVM image, the network connector, the bucket, the roles and the hub’s IAM user with its keys',
    shell: 'AWS CloudShell',
  },
  cloudflare: {
    deletes: 'the Worker binders-machines and its containers (the image pushed to the account’s registry stays)',
    stays: 'the Worker binders-machines, its containers and their image',
  },
}

/**
 * Removing a cloud: with its cleanup (what its setup made in the cloud deleted too, from the cloud's own shell for Azure
 * and AWS, by the hub with a token for Cloudflare), or forgotten here only. Its steps as they go, as a setup's.
 */
function RemoveCloud({ cloud, onClose, onGone }: { cloud: CloudView; onClose: () => void; onGone: () => void }) {
  const what = cleanup[cloud.kind]
  const [line, setLine] = useState<{ code: string; command: string; script?: string; open?: string }>()
  const [code, setCode] = useState<string>()
  const [copied, setCopied] = useState(false)
  const [token, setToken] = useState('')
  const [page, setPage] = useState<string>()
  const setup = useSetup(line?.code ?? code, onGone)
  useEffect(() => {
    if (cloud.kind === 'cloudflare') void call<Regions>('GET', '/api/cloud/regions').then((got) => setPage(got.cloudflareToken), () => undefined)
  }, [cloud.kind])
  const shellLine = () => void attempt(async () => {
    const made = await call<{ code: string; command: string; script?: string; open?: string }>('POST', `/api/cloud/clouds/${encodeURIComponent(cloud.id)}/teardown`)
    setLine(made)
    setCopied(await navigator.clipboard?.writeText(made.command).then(() => true, () => false) ?? false)
    if (made.open) window.open(made.open, '_blank', 'noopener')
  })
  const withToken = (event: FormEvent) => {
    event.preventDefault()
    void attempt(async () => {
      const made = await call<{ code: string }>('POST', `/api/cloud/clouds/${encodeURIComponent(cloud.id)}/teardown`, { token: token.trim() })
      setCode(made.code)
      setToken('')
    })
  }
  const forget = () => void attempt(async () => {
    await call('DELETE', `/api/cloud/clouds/${encodeURIComponent(cloud.id)}`)
    onGone()
    onClose()
  })
  const started = !!line || !!code
  return (
    <Dialog title={`Remove ${cloud.name}`} onClose={onClose}>
      <div className="cloud-remove">
        <section aria-label="Clean up in the cloud too">
          <h4>Clean up in {kindWords[cloud.kind] ?? cloud.kind} too</h4>
          <p>It deletes what the setup made there: {what.deletes}. Then the hub forgets it. No run goes to it from the start.</p>
          {!started && (what.shell
            ? <button type="button" className="button primary" onClick={shellLine}><ExternalLink size={14} aria-hidden="true" /> Open {what.shell} with the line</button>
            : (
              <form onSubmit={withToken} className="cloud-remove-token">
                <p className="faint">Make a token like the one it was set up with{page ? <>: <a href={page} target="_blank" rel="noreferrer">its page, ticked</a></> : ''}, and paste it once.</p>
                <label className="field"><span className="field-label">Token</span><input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} /></label>
                <button type="submit" className="button primary" disabled={!token.trim()}>Delete it in Cloudflare</button>
              </form>
            ))}
          {line && (
            <>
              <p>{copied ? `The line is on your clipboard: paste it in ${what.shell}.` : `Paste this line in ${what.shell}:`} {line.open && <a href={line.open} target="_blank" rel="noreferrer">Open it again</a>}</p>
              <div className="token-value mono cloud-line"><span>{line.command}</span><CopyButton value={line.command} label="the line" /></div>
              {line.script && (
                <details className="cloud-script">
                  <summary>See what it runs</summary>
                  <pre className="mono">{line.script}</pre>
                </details>
              )}
            </>
          )}
          {started && <Steps setup={setup} />}
          {line && (!setup || setup.state === 'waiting') && <PasteBack code={line.code} verb="Finish removing it" />}
          {started && setup?.state !== 'done' && (
            <p className="faint">Changed your mind? <button type="button" className="text-button" onClick={() => void attempt(async () => { await call('POST', `/api/cloud/clouds/${encodeURIComponent(cloud.id)}/keep`); onClose() })}>Keep it</button>: it takes runs again, as it was.</p>
          )}
        </section>
        {!started && (
          <section aria-label="Only forget it here">
            <h4>Only forget it here</h4>
            <p className="faint">Nothing in it is deleted: {what.stays} stay, and some of it may still cost (storage, keys).</p>
            <ConfirmButton className="button" question="Forget it here only? Press again" onConfirm={forget}>Only forget it here</ConfirmButton>
          </section>
        )}
      </div>
    </Dialog>
  )
}

/** Who reaches whom, for the cloud being connected; for its machines reaching the hub, the address they reach it at. */
function ReachChoice({ value, onChange, hubUrl, disabled, hubWords, machineWords, address, onAddress }: { value: Reach; onChange: (reach: Reach) => void; hubUrl?: string; disabled?: boolean; hubWords?: string; machineWords?: string; address?: string; onAddress?: (address: string) => void }) {
  const name = useId()
  return (
    <fieldset className="cloud-reach" disabled={disabled}>
      <legend className="field-label">How its machines and the hub talk</legend>
      <label>
        <input type="radio" name={name} checked={value === 'hub'} onChange={() => onChange('hub')} />
        <span><strong>The hub reaches them</strong> <span className="faint">{hubWords ?? 'For a hub they can’t reach, such as one on a private network. Nothing of the hub is opened to them.'}</span></span>
      </label>
      <label>
        <input type="radio" name={name} checked={value === 'machine'} onChange={() => onChange('machine')} />
        <span><strong>They reach the hub</strong> <span className="faint">{machineWords ?? `At ${hubUrl ?? 'its address'}, which they must be able to reach.`}</span></span>
      </label>
      {value === 'machine' && onAddress && (
        <label className="field cloud-address">
          <span className="field-label">The hub’s address, as they reach it</span>
          <input value={address ?? ''} onChange={(e) => onAddress(e.target.value)} spellCheck={false} placeholder={hubUrl} />
        </label>
      )}
    </fieldset>
  )
}

/** The line a setup ends with where its shell can't reach the hub, pasted back. */
function PasteBack({ code, verb = 'Connect' }: { code: string; verb?: string }) {
  const [line, setLine] = useState('')
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(false)
  const send = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setProblem(undefined)
    try {
      await call('POST', `/api/cloud/setup/${code}/paste`, { line })
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <form className="cloud-paste" onSubmit={(e) => void send(e)}>
      <label className="field">
        <span className="field-label">Did it end with a line to paste back? Its shell couldn’t reach the hub: paste it here.</span>
        <input value={line} onChange={(e) => setLine(e.target.value)} autoComplete="off" spellCheck={false} placeholder="binders-setup:…" />
      </label>
      {problem && <p className="model-agent-result bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
      <footer className="form-actions"><button type="submit" className="button" disabled={busy || !line.trim().startsWith('binders-setup:')}>{busy ? 'Opening…' : verb}</button></footer>
    </form>
  )
}

/** Azure or AWS: a region, the cloud's own shell opened, the line on the clipboard, and its steps as they go. */
function ShellSetup({ kind, onDone }: { kind: 'azure' | 'aws'; onDone: () => void }) {
  const [regions, setRegions] = useState<{ id: string; name: string }[]>([])
  const [region, setRegion] = useState('')
  const [reach, setReach] = useState<Reach>('hub')
  const [hubUrl, setHubUrl] = useState<string>()
  const [address, setAddress] = useState('')
  const [line, setLine] = useState<{ code: string; command: string; script?: string }>()
  const [copied, setCopied] = useState(false)
  const setup = useSetup(line?.code, onDone)
  useEffect(() => {
    void call<Regions>('GET', '/api/cloud/regions').then((got) => {
      const list = got[kind] ?? []
      setRegions(list)
      setRegion(list[0]?.id ?? '')
      setHubUrl(got.hubUrl)
      // On a network of their own, its machines reach the hub at its private address, where it has one.
      setAddress(got.privateHubUrl?.[kind] ?? got.hubUrl ?? '')
    }, () => undefined)
  }, [kind])
  const shell = kind === 'azure' ? 'https://shell.azure.com/bash' : `https://${region}.console.aws.amazon.com/cloudshell/home?region=${region}`
  const begin = () => {
    // The shell opens at once, from the click itself, so no blocker stops it; the line follows, on the clipboard.
    window.open(shell, '_blank', 'noopener')
    void attempt(async () => {
      const made = await call<{ code: string; command: string; script?: string }>('POST', '/api/cloud/setup', { kind, region, reach, ...(reach === 'machine' && address.trim() ? { hubUrl: address.trim() } : {}) })
      setLine(made)
      setCopied(await navigator.clipboard?.writeText(made.command).then(() => true, () => false) ?? false)
    })
  }
  const name = kind === 'azure' ? 'Azure Cloud Shell' : 'AWS CloudShell'
  return (
    <div className="cloud-setup">
      <label className="field">
        <span className="field-label">Region</span>
        <select value={region} onChange={(e) => { setRegion(e.target.value); setLine(undefined) }} disabled={!!line && setup?.state !== 'failed'}>
          {regions.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
        </select>
      </label>
      <ReachChoice value={reach} onChange={(next) => { setReach(next); setLine(undefined) }} hubUrl={hubUrl} disabled={!!line && setup?.state !== 'failed'} address={address} onAddress={setAddress}
        hubWords={kind === 'azure' ? 'Container Instances: a container for each job, billed by the second and nothing between jobs, for a hub they can’t reach. The hub reaches each over HTTPS it pins. A start takes a minute or two.' : undefined}
        machineWords={kind === 'azure' ? 'A Container Apps job: nothing runs between jobs. On a network peered with the hub’s, when the hub is on Azure (it checks the hub’s firewall lets them in).' : 'From the hub’s own VPC, when the hub is on EC2 (it gives them a security group the hub’s may let in).'} />
      {!line ? (
        <button type="button" className="button primary" onClick={begin} disabled={!region}><ExternalLink size={14} aria-hidden="true" /> Open {name}</button>
      ) : (
        <>
          <p>{copied ? `The line is on your clipboard: paste it in ${name}.` : `Paste this line in ${name}:`} <a href={shell} target="_blank" rel="noreferrer">Open it again</a></p>
          <div className="token-value mono cloud-line"><span>{line.command}</span><CopyButton value={line.command} label="the line" /></div>
          {line.script && (
            <details className="cloud-script">
              <summary>See what it runs</summary>
              <pre className="mono">{line.script}</pre>
            </details>
          )}
          <Steps setup={setup} />
          {(!setup || setup.state === 'waiting') && <PasteBack code={line.code} />}
        </>
      )}
      <p className="faint">{kind === 'azure' ? `It asks which subscription when you have several (Enter keeps the one Cloud Shell is in), and makes a resource group binders-runs: ${reach === 'machine' ? 'a network peered with the hub’s, a Container Apps environment in it and a job of binders-machine' : 'and lets the hub make and remove containers in it'}.` : 'It uses the account CloudShell is in: a bucket, a MicroVM image of binders-machine, its way out to the internet, and an IAM user for the hub that can only start and stop these MicroVMs.'}</p>
    </div>
  )
}

/** Cloudflare: the token its page has ticked, pasted once; the account, when it reaches more than one. */
function CloudflareSetup({ onDone }: { onDone: () => void }) {
  const [page, setPage] = useState<string>()
  const [token, setToken] = useState('')
  const [accounts, setAccounts] = useState<{ id: string; name: string }[]>()
  const [account, setAccount] = useState('')
  const [code, setCode] = useState<string>()
  const [problem, setProblem] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [reach, setReach] = useState<Reach>('hub')
  const [hubUrl, setHubUrl] = useState<string>()
  const setup = useSetup(code, onDone)
  useEffect(() => {
    void call<Regions>('GET', '/api/cloud/regions').then((got) => {
      setPage(got.cloudflareToken)
      setHubUrl(got.hubUrl)
    }, () => undefined)
  }, [])
  const connect = async (event: FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setProblem(undefined)
    try {
      const got = await call<{ accounts?: { id: string; name: string }[]; code?: string }>('POST', '/api/cloud/cloudflare', { token, reach, ...(account ? { account } : {}) })
      if (got.accounts) {
        setAccounts(got.accounts)
        setAccount(got.accounts[0]?.id ?? '')
      }
      if (got.code) setCode(got.code)
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setBusy(false)
    }
  }
  if (code) return <div className="cloud-setup"><Steps setup={setup} /></div>
  return (
    <form className="cloud-setup" onSubmit={(e) => void connect(e)}>
      <p>1. <a className="button small" href={page} target="_blank" rel="noreferrer"><ExternalLink size={13} aria-hidden="true" /> Create the token</a> <span className="faint">Its permissions are ticked already: Workers scripts and Containers to edit, the account to read.</span></p>
      <label className="field">
        <span className="field-label">2. Paste it</span>
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" spellCheck={false} placeholder="The token Cloudflare showed you" />
      </label>
      <ReachChoice value={reach} onChange={setReach} hubUrl={hubUrl} />
      {accounts && accounts.length > 1 && (
        <label className="field">
          <span className="field-label">Which account</span>
          <select value={account} onChange={(e) => setAccount(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</select>
        </label>
      )}
      {problem && <p className="model-agent-result bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
      <footer className="form-actions"><button type="submit" className="button primary" disabled={busy || token.trim().length < 20}>{busy ? 'Checking…' : 'Connect'}</button></footer>
      <p className="faint">The hub copies binders-machine into your Cloudflare registry, deploys its Worker and turns on its address. Containers need a Workers Paid plan.</p>
    </form>
  )
}

/** A machine of yours: the line to run on it, and the machine as it links; or, the hub dialing it, its line pasted back. */
function MachineSetup({ backends, onLinked }: { backends: BackendView[]; onLinked: () => void }) {
  const [line, setLine] = useState<string>()
  const [dials, setDials] = useState(false)
  const [pairing, setPairing] = useState('')
  const [paired, setPaired] = useState(false)
  const [problem, setProblem] = useState<string>()
  const name = useId()
  const before = useRef(new Set(backends.filter((b) => b.kind === 'host').map((b) => b.id)))
  const linked = backends.find((b) => b.kind === 'host' && !before.current.has(b.id))
  const look = useRef(onLinked)
  look.current = onLinked
  useEffect(() => {
    if (!line || linked || (dials && !paired)) return
    const timer = window.setInterval(() => look.current(), 3000)
    return () => window.clearInterval(timer)
  }, [line, linked, dials, paired])
  const make = () => void attempt(async () => {
    const made = await call<{ install: string; listen?: string }>('POST', '/api/brain/machines/command', {})
    setLine(dials && made.listen ? made.listen : made.install.replace(/ (add|join) --token /, ' host --token '))
  })
  const pair = async (event: FormEvent) => {
    event.preventDefault()
    setProblem(undefined)
    try {
      await call('POST', '/api/brain/dialed', { line: pairing })
      setPaired(true)
      look.current()
    } catch (error) {
      setProblem((error as Error).message)
    }
  }
  return (
    <div className="cloud-setup">
      <fieldset className="cloud-reach" disabled={!!line}>
        <legend className="field-label">How it and the hub talk</legend>
        <label>
          <input type="radio" name={name} checked={!dials} onChange={() => setDials(false)} />
          <span><strong>It reaches the hub</strong> <span className="faint">At the hub’s address, over the internet or a network they share.</span></span>
        </label>
        <label>
          <input type="radio" name={name} checked={dials} onChange={() => setDials(true)} />
          <span><strong>The hub reaches it</strong> <span className="faint">For a hub it can’t reach: it listens on a port (4410) that only the hub may open, and gives a line to paste back here.</span></span>
        </label>
      </fieldset>
      <p>Run one line on the machine. Each job then runs there in a container of its own: Docker, or Apple’s container tool on a Mac; on Linux with Kata Containers, a Firecracker microVM.</p>
      {!line ? <button type="button" className="button primary" onClick={make}>Make the line</button> : <div className="token-value mono cloud-line"><span>{line}</span><CopyButton value={line} label="the line" /></div>}
      {line && dials && !paired && (
        <form className="cloud-paste" onSubmit={(e) => void pair(e)}>
          <label className="field">
            <span className="field-label">It ends with a line for the hub: paste it here.</span>
            <input value={pairing} onChange={(e) => setPairing(e.target.value)} autoComplete="off" spellCheck={false} placeholder="binders-host:…" />
          </label>
          {problem && <p className="model-agent-result bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
          <footer className="form-actions"><button type="submit" className="button" disabled={!pairing.trim().startsWith('binders-host:')}>Dial it</button></footer>
        </form>
      )}
      {line && (!dials || paired) && <p role="status">{linked ? <><Check size={14} aria-hidden="true" /> {linked.label} is linked and hosts cloud runs.</> : <><LoaderCircle size={14} className="spin" aria-hidden="true" /> {dials ? 'Dialing it…' : 'Waiting for it to link…'}</>}</p>}
    </div>
  )
}
