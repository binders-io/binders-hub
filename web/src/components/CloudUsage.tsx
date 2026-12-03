import { useEffect, useState, type ReactNode } from 'react'
import { LoadFailed, failedFrom, type Failed } from './LoadFailed'
import { call } from '../data/api'
import { DataTable, Section, Status, type Column } from '../kit'

// Cloud runners' telemetry (hub/src/cloud/cost.ts, GET /api/cloud/now and /api/cloud/usage): what's running now, the
// month's runs, minutes and estimated cost by cloud, agent and Binder, and the runs themselves, how each ended.

interface NowRun { id: string; binderName: string; agentName: string; title?: string; backendLabel: string; size: string; cpus: number; memoryGb: number; state: string; since: string; minutes: number; cost: number }
interface Total { id: string; name: string; runs: number; minutes: number; cost: number; failed: number }
interface Recent { id: string; binderName: string; agentName?: string; title?: string; backendLabel: string; endedAt: string; minutes: number; outcome: 'done' | 'failed' | 'stopped'; why?: string; cost: number }
/** Runs in a row that ended the same way, for the same agent on the same cloud, as one line: a cloud refusing every start reads once. */
interface RunLine extends Recent { count: number; firstEndedAt: string }
interface Paused { backend: string; label: string; until: string; why: string }
export interface Usage { month: string; totals: Omit<Total, 'id' | 'name'> & { idle: number }; byBackend: Total[]; byAgent: Total[]; byBinder: Total[]; idle: { backend: string; label: string; perHour: number; hours: number; cost: number }[]; recent: Recent[] }

/** Minutes as people say them: 45 m, 3 h 20 m. */
export const duration = (minutes: number) => {
  const m = Math.round(minutes)
  return m < 60 ? `${m} m` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} m` : ''}`
}
/** Dollars, estimated: about $4.10, or under a cent. */
export const dollars = (cost: number) => (cost > 0 && cost < 0.01 ? 'under $0.01' : `$${cost.toFixed(2)}`)
const ago = (at: string) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
const clock = (at: string) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
/** A cloud as its label says it, in two parts: what it is, and the name it was given ("AWS Lambda MicroVMs", "AWS us-east-1"). */
const cloudParts = (label: string) => {
  const m = /^(.*?) \((.*)\)$/.exec(label)
  return m ? { kind: m[1]!, name: m[2]! } : { kind: label, name: '' }
}
/** A cell of two lines: the fact, and under it, quieter, what goes with it. */
const two = (first: ReactNode, second?: ReactNode, title?: string) => (
  <span className="cell-two" title={title}>
    <span>{first}</span>
    {second ? <span className="cell-two-under">{second}</span> : null}
  </span>
)
/** How many runs, and how many didn't finish, in words. */
const runsWords = (t: Pick<Total, 'runs' | 'failed'>) => `${t.runs} ${t.runs === 1 ? 'run' : 'runs'}${t.failed ? (t.failed === t.runs ? (t.runs === 1 ? ', didn’t finish' : ', none finished') : `, ${t.failed} didn’t finish`) : ''}`

/** The month's runs, newest first, those in a row that ended the same way for the same agent on the same cloud folded into one. */
export function foldRuns(runs: Recent[]): RunLine[] {
  const lines: RunLine[] = []
  for (const run of runs) {
    const last = lines.at(-1)
    if (last && run.outcome !== 'done' && last.outcome === run.outcome && last.agentName === run.agentName && last.backendLabel === run.backendLabel && last.why === run.why) {
      last.count += 1
      last.firstEndedAt = run.endedAt
      last.minutes += run.minutes
      last.cost += run.cost
    } else lines.push({ ...run, count: 1, firstEndedAt: run.endedAt })
  }
  return lines
}
const ended: Record<Recent['outcome'], { tone: 'ok' | 'bad' | 'waiting'; words: string }> = { done: { tone: 'ok', words: 'Done' }, failed: { tone: 'bad', words: 'Failed' }, stopped: { tone: 'waiting', words: 'Stopped' } }

const nowColumns: Column<NowRun>[] = [
  { key: 'agent', header: 'Agent', cell: (r) => r.agentName, text: (r) => r.agentName, phone: 'title', width: '18%' },
  { key: 'card', header: 'Doing', cell: (r) => r.title ?? r.id },
  { key: 'where', header: 'On', cell: (r) => `${r.backendLabel} · ${r.cpus} cores, ${r.memoryGb} GB`, width: '28%' },
  { key: 'binder', header: 'Binder', cell: (r) => r.binderName, width: '12%' },
  { key: 'for', header: 'For', cell: (r) => <><Status tone={r.state === 'running' ? 'ok' : 'waiting'}>{r.state}</Status> {duration(r.minutes)}</>, width: '150px' },
  { key: 'cost', header: 'So far', cell: (r) => `about ${dollars(r.cost)}`, width: '110px', align: 'end' },
]
const recentColumns: Column<RunLine>[] = [
  { key: 'what', header: 'Run', cell: (r) => two(r.count > 1 ? `${r.count} runs` : r.title ?? r.id, r.count > 1 ? `${r.agentName ?? ''}${r.title ? ` · the last for “${r.title}”` : ''}` : r.agentName), text: (r) => `${r.title ?? ''} ${r.agentName ?? ''}`, phone: 'title' },
  { key: 'when', header: 'Ended', cell: (r) => two(ago(r.endedAt), r.count > 1 ? `the first ${clock(r.firstEndedAt)}` : undefined), width: '150px' },
  { key: 'on', header: 'On', cell: (r) => { const c = cloudParts(r.backendLabel); return two(c.kind, c.name) }, width: '20%' },
  { key: 'how', header: 'How it ended', cell: (r) => two(<Status tone={ended[r.outcome].tone}>{ended[r.outcome].words}</Status>, r.outcome !== 'done' ? r.why : undefined, r.why), width: '26%' },
  { key: 'time', header: 'Time', cell: (r) => duration(r.minutes), width: '76px', align: 'end' },
  { key: 'cost', header: 'Cost', cell: (r) => dollars(r.cost), width: '96px', align: 'end' },
]

/** A month's runs by one thing (cloud, agent, Binder): each its name, with its runs, time and cost beside it. */
function Breakdown({ title, rows }: { title: string; rows: Total[] }) {
  return (
    <div className="cloud-breakdown">
      <h4>{title}</h4>
      <ul aria-label={title}>
        {rows.map((t) => (
          <li key={t.id}>
            <span className="cloud-breakdown-name">{t.name}</span>
            <span className="cloud-breakdown-nums">{runsWords(t)} · {duration(t.minutes)} · {dollars(t.cost)}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** What's running now, across every Binder (the hub's admins), every few seconds. */
export function CloudNow() {
  const [runs, setRuns] = useState<NowRun[]>()
  const [paused, setPaused] = useState<Paused[]>([])
  useEffect(() => {
    let stopped = false
    const look = () => call<{ runs: NowRun[]; paused?: Paused[] }>('GET', '/api/cloud/now').then((got) => {
      if (stopped || !Array.isArray(got?.runs)) return
      setRuns(got.runs)
      setPaused(Array.isArray(got.paused) ? got.paused : [])
    }, () => undefined)
    void look()
    const timer = window.setInterval(() => void look(), 10_000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [])
  return (
    <Section title="Running now" lead="Each machine started for an agent’s job, while it runs: what it’s doing, where, for how long, and its cost so far, estimated.">
      {paused.map((p) => (
        <p key={p.backend} className="agent-warning" role="status">{cloudParts(p.label).kind} didn’t start a machine three times in a row, so no job goes to it until {clock(p.until)}. The last time it said: {p.why}</p>
      ))}
      <DataTable label="Running now" columns={nowColumns} rows={runs ?? []} rowKey={(r) => r.id} loading={!runs} empty={<p className="faint">Nothing is running: machines start when there’s work.</p>} />
    </Section>
  )
}

/** A month of cloud runs, every Binder's: totals, by cloud, agent and Binder, and each run with how it ended. */
export function CloudMonth() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7))
  const [usage, setUsage] = useState<Usage>()
  const [failed, setFailed] = useState<Failed>()
  const [tries, setTries] = useState(0)
  useEffect(() => {
    setUsage(undefined)
    setFailed(undefined)
    void call<Usage>('GET', `/api/cloud/usage?all=1&month=${month}`).then((got) => {
      if (got?.totals && Array.isArray(got.recent)) setUsage(got)
      else setFailed({ why: 'The hub answered with something that isn’t a month of runs.', notHere: false })
    }, (error: Error) => setFailed(failedFrom(error)))
  }, [month, tries])
  const t = usage?.totals
  return (
    <Section title="This month" lead="Cloud runs’ time and cost, estimated at each cloud’s prices (yours where you set them, its list prices otherwise). A cloud’s own bill has the last word.">
      <label className="field cloud-month">
        <span className="field-label">Month</span>
        <input type="month" value={month} max={new Date().toISOString().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} />
      </label>
      {t && (
        <p className="cloud-totals" role="status">
          <strong>{runsWords(t)}</strong> · {duration(t.minutes)} · about <strong>{dollars(t.cost)}</strong>
          {t.idle > 0 && <> · and about {dollars(t.idle)} kept ready between runs</>}
        </p>
      )}
      {usage?.idle.map((i) => <p key={i.backend} className="agent-warning">{i.label} keeps a machine ready between runs: about {dollars(i.perHour)} an hour, {dollars(i.cost)} this month so far.</p>)}
      {usage && usage.byBackend.length > 0 && (
        <div className="cloud-breakdowns">
          <Breakdown title="By cloud" rows={usage.byBackend} />
          <Breakdown title="By agent" rows={usage.byAgent} />
          {usage.byBinder.length > 1 && <Breakdown title="By Binder" rows={usage.byBinder} />}
        </div>
      )}
      {failed && !usage
        ? <LoadFailed failed={failed} what="this month’s runs" onRetry={() => setTries((n) => n + 1)} />
        : <DataTable label="Recent runs" columns={recentColumns} rows={foldRuns(usage?.recent ?? [])} rowKey={(r) => r.id} loading={!usage} empty={<p className="faint">No cloud runs this month.</p>} />}
    </Section>
  )
}
