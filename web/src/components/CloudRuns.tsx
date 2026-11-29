import { useEffect, useState, type FormEvent } from 'react'
import { Cloud, TriangleAlert } from 'lucide-react'
import type { Agent } from '../data/model'
import { call } from '../data/api'
import { Dialog, Field } from '../kit'
import { ago } from './bits'
import { cloudLongest, cloudMost, cloudSizes, defaultRunner, type CloudSize, type RunView } from '../../../shared/work.ts'

// Cloud runs on the Agents page: where an agent's machines run (its cloud settings), and its runs as they go. Each run is
// a machine the hub starts for one of its jobs and that's gone when the job is (docs/DESIGN.md, Cloud runs).

interface BackendView {
  id: string
  kind: string
  label: string
  ready: boolean
}

const stateWords: Record<RunView['state'], string> = { launching: 'Starting its machine', booting: 'Booting', running: 'Working', ending: 'Ending' }

/** Its runs now, each a line: what it's doing, where, and since when. */
export function CloudRunList({ runs, backends }: { runs: RunView[]; backends?: BackendView[] }) {
  if (!runs.length) return null
  const where = (id: string) => backends?.find((b) => b.id === id)?.label ?? (id === 'local' ? 'this hub' : id.replace(/^host:/, 'a machine of yours '))
  return (
    <ul className="cloud-runs" aria-label="Cloud runs">
      {runs.map((run) => (
        <li key={run.id} className={`cloud-run cloud-run-${run.state}`}>
          <Cloud size={13} aria-hidden="true" />
          <span className="cloud-run-title">{run.title ?? run.job}</span>
          <span className="faint">{stateWords[run.state]} on {where(run.backend)} · {ago(run.since)}</span>
        </li>
      ))}
    </ul>
  )
}

/** Where an agent's machines run, how big, how many at once and for how long: or that it doesn't work in the cloud. */
export function CloudDialog({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  const [backends, setBackends] = useState<BackendView[]>()
  const [on, setOn] = useState(agent.cloud?.on ?? true)
  const [backend, setBackend] = useState(agent.cloud?.backend ?? '')
  const [size, setSize] = useState<CloudSize>(agent.cloud?.size ?? 'medium')
  const [most, setMost] = useState(agent.cloud?.most ?? 2)
  const usual = (agent.runner?.timeoutMinutes ?? defaultRunner.timeoutMinutes) + 10
  const [minutes, setMinutes] = useState(agent.cloud?.minutes ?? usual)
  const [setup, setSetup] = useState(agent.cloud?.setup ?? '')
  const [problem, setProblem] = useState<string>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    void call<{ backends: BackendView[] }>('GET', '/api/cloud').then((got) => setBackends(got.backends), (error: Error) => setProblem(error.message))
  }, [])

  const save = async (event: FormEvent) => {
    event.preventDefault()
    setSaving(true)
    setProblem(undefined)
    try {
      await call('POST', `/api/agents/${agent.id}/cloud`, { on, backend: backend || null, size, most, minutes: minutes === usual ? null : minutes, setup: setup.trim() || null })
      onClose()
    } catch (error) {
      setProblem((error as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const none = backends && !backends.length
  return (
    <Dialog title={`${agent.name} in the cloud`} onClose={onClose} footer={(
      <>
        <button type="button" className="button" onClick={onClose}>Cancel</button>
        <button type="submit" form="cloud-form" className="button primary" disabled={saving || (on && none)}>{saving ? 'Saving…' : 'Save'}</button>
      </>
    )}>
      <form id="cloud-form" className="cloud-form" onSubmit={(e) => void save(e)}>
        <p className="faint">Each of its jobs runs on a machine the hub starts for it, and the machine is gone when the job is done: nothing runs, and nothing costs, in between.</p>
        <Field label="Works" group>
          <div className="segmented" role="radiogroup">
            {([[true, 'In the cloud'], [false, 'On its own runner']] as const).map(([value, label]) => (
              <button key={label} type="button" role="radio" aria-checked={on === value} className={on === value ? 'on' : ''} onClick={() => setOn(value)}>{label}</button>
            ))}
          </div>
        </Field>
        {none && on && <p className="agent-warning" role="status"><TriangleAlert size={14} aria-hidden="true" /> This hub has nowhere to start machines yet. Link one of your machines with <code>binders host</code> (Settings → Inference providers → Your machines gives the line), or set up a cloud.</p>}
        {on && !none && (
          <>
            <Field label="Runs on" hint="Any: a machine of yours first, then a cloud.">
              <select value={backend} onChange={(e) => setBackend(e.target.value)}>
                <option value="">Any that has room</option>
                {backends?.map((b) => <option key={b.id} value={b.id}>{b.label}{b.ready ? '' : ' (not ready now)'}</option>)}
              </select>
            </Field>
            <Field label="Machine size">
              <select value={size} onChange={(e) => setSize(e.target.value as CloudSize)}>
                {(Object.keys(cloudSizes) as CloudSize[]).map((s) => <option key={s} value={s}>{s[0]!.toUpperCase() + s.slice(1)}: {cloudSizes[s].label}</option>)}
              </select>
            </Field>
            <Field label="At once" hint="How many of its jobs run side by side, each on a machine of its own.">
              <input type="number" min={1} max={cloudMost} value={most} onChange={(e) => setMost(Math.max(1, Math.min(cloudMost, Number(e.target.value) || 1)))} />
            </Field>
            <Field label="Before each job" hint="A command its machine runs in the repo before the work: toolchains and packages (mise install && npm ci). A machine of yours keeps them warm between runs.">
              <textarea rows={2} value={setup} onChange={(e) => setSetup(e.target.value)} spellCheck={false} className="mono" placeholder="mise install && npm ci" />
            </Field>
            <Field label="Longest run, in minutes" hint={`Its machine is stopped then, whatever it's doing. Usually its card's limit and ten: ${usual}.`}>
              <input type="number" min={5} max={cloudLongest} value={minutes} onChange={(e) => setMinutes(Math.max(5, Math.min(cloudLongest, Number(e.target.value) || usual)))} />
            </Field>
          </>
        )}
        {problem && <p className="model-agent-result bad" role="alert"><TriangleAlert size={14} aria-hidden="true" /> {problem}</p>}
      </form>
    </Dialog>
  )
}
