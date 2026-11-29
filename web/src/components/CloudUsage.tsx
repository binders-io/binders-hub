import { useEffect, useState } from 'react'
import { call } from '../data/api'
import { DataTable, Section, Status, type Column } from '../kit'

// Cloud runners' telemetry (hub/src/cloud/cost.ts, GET /api/cloud/now and /api/cloud/usage): what's running now, the
// month's runs, minutes and estimated cost by cloud, agent and Binder, and the runs themselves, how each ended.

interface NowRun { id: string; binderName: string; agentName: string; title?: string; backendLabel: string; size: string; cpus: number; memoryGb: number; state: string; since: string; minutes: number; cost: number }
interface Total { id: string; name: string; runs: number; minutes: number; cost: number; failed: number }
interface Recent { id: string; binderName: string; agentName?: string; title?: string; backendLabel: string; endedAt: string; minutes: number; outcome: 'done' | 'failed' | 'stopped'; why?: string; cost: number }
export interface Usage { month: string; totals: Omit<Total, 'id' | 'name'> & { idle: number }; byBackend: Total[]; byAgent: Total[]; byBinder: Total[]; idle: { backend: string; label: string; perHour: number; hours: number; cost: number }[]; recent: Recent[] }

/** Minutes as people say them: 45 m, 3 h 20 m. */
export const duration = (minutes: number) => {
  const m = Math.round(minutes)
  return m < 60 ? `${m} m` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} m` : ''}`
}
/** Dollars, estimated: about $4.10, or under a cent. */
export const dollars = (cost: number) => (cost > 0 && cost < 0.01 ? 'under $0.01' : `$${cost.toFixed(2)}`)
const ago = (at: string) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const ended: Record<Recent['outcome'], { tone: 'ok' | 'bad' | 'waiting'; words: string }> = { done: { tone: 'ok', words: 'Done' }, failed: { tone: 'bad', words: 'Failed' }, stopped: { tone: 'waiting', words: 'Stopped' } }

const nowColumns: Column<NowRun>[] = [
  { key: 'agent', header: 'Agent', cell: (r) => r.agentName, text: (r) => r.agentName, phone: 'title', width: '18%' },
  { key: 'card', header: 'Doing', cell: (r) => r.title ?? r.id },
  { key: 'where', header: 'On', cell: (r) => `${r.backendLabel} · ${r.cpus} cores, ${r.memoryGb} GB`, width: '28%' },
  { key: 'binder', header: 'Binder', cell: (r) => r.binderName, width: '12%' },
  { key: 'for', header: 'For', cell: (r) => <><Status tone={r.state === 'running' ? 'ok' : 'waiting'}>{r.state}</Status> {duration(r.minutes)}</>, width: '150px' },
  { key: 'cost', header: 'So far', cell: (r) => `about ${dollars(r.cost)}`, width: '110px', align: 'end' },
]
const totalColumns = (what: string): Column<Total>[] => [
  { key: 'name', header: what, cell: (t) => t.name, text: (t) => t.name, phone: 'title' },
  { key: 'runs', header: 'Runs', cell: (t) => `${t.runs}${t.failed ? ` (${t.failed} didn’t finish)` : ''}`, width: '170px' },
  { key: 'minutes', header: 'Time', cell: (t) => duration(t.minutes), width: '110px' },
  { key: 'cost', header: 'Cost', cell: (t) => `about ${dollars(t.cost)}`, width: '110px', align: 'end' },
]
const recentColumns: Column<Recent>[] = [
  { key: 'when', header: 'Ended', cell: (r) => ago(r.endedAt), width: '130px' },
  { key: 'agent', header: 'Agent', cell: (r) => r.agentName ?? '', text: (r) => r.agentName ?? '', phone: 'title', width: '16%' },
  { key: 'card', header: 'Did', cell: (r) => r.title ?? '' },
  { key: 'on', header: 'On', cell: (r) => r.backendLabel, width: '20%' },
  { key: 'how', header: 'How it ended', cell: (r) => <span title={r.why}><Status tone={ended[r.outcome].tone}>{ended[r.outcome].words}</Status>{r.why && r.outcome !== 'done' ? ` ${r.why}` : ''}</span>, width: '24%' },
  { key: 'time', header: 'Time', cell: (r) => duration(r.minutes), width: '80px' },
  { key: 'cost', header: 'Cost', cell: (r) => dollars(r.cost), width: '90px', align: 'end' },
]

/** What's running now, across every Binder (the hub's admins), every few seconds. */
export function CloudNow() {
  const [runs, setRuns] = useState<NowRun[]>()
  useEffect(() => {
    let stopped = false
    const look = () => call<{ runs: NowRun[] }>('GET', '/api/cloud/now').then((got) => { if (!stopped && Array.isArray(got?.runs)) setRuns(got.runs) }, () => undefined)
    void look()
    const timer = window.setInterval(() => void look(), 10_000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [])
  return (
    <Section title="Running now" lead="Each machine started for an agent’s job, while it runs: what it’s doing, where, for how long, and its cost so far, estimated.">
      <DataTable label="Running now" columns={nowColumns} rows={runs ?? []} rowKey={(r) => r.id} loading={!runs} empty={<p className="faint">Nothing is running: machines start when there’s work.</p>} />
    </Section>
  )
}

/** A month of cloud runs, every Binder's: totals, by cloud, agent and Binder, and each run with how it ended. */
export function CloudMonth() {
  const [month, setMonth] = useState(() => new Date().toISOString().slice(0, 7))
  const [usage, setUsage] = useState<Usage>()
  useEffect(() => {
    setUsage(undefined)
    void call<Usage>('GET', `/api/cloud/usage?all=1&month=${month}`).then((got) => { if (got?.totals && Array.isArray(got.recent)) setUsage(got) }, () => undefined)
  }, [month])
  const t = usage?.totals
  return (
    <Section title="This month" lead="Cloud runs’ time and cost, estimated at each cloud’s prices (yours where you set them, its list prices otherwise). A cloud’s own bill has the last word.">
      <label className="field cloud-month">
        <span className="field-label">Month</span>
        <input type="month" value={month} max={new Date().toISOString().slice(0, 7)} onChange={(e) => e.target.value && setMonth(e.target.value)} />
      </label>
      {t && (
        <p className="cloud-totals" role="status">
          <strong>{t.runs} {t.runs === 1 ? 'run' : 'runs'}</strong> · {duration(t.minutes)} · about <strong>{dollars(t.cost)}</strong>
          {t.idle > 0 && <> · and about {dollars(t.idle)} kept ready between runs</>}
          {t.failed > 0 && <> · {t.failed} didn’t finish</>}
        </p>
      )}
      {usage?.idle.map((i) => <p key={i.backend} className="agent-warning">{i.label} keeps a machine ready between runs: about {dollars(i.perHour)} an hour, {dollars(i.cost)} this month so far.</p>)}
      {usage && usage.byBackend.length > 0 && (
        <div className="cloud-totals-tables">
          <DataTable label="By cloud" columns={totalColumns('Cloud')} rows={usage.byBackend} rowKey={(r) => r.id} />
          <DataTable label="By agent" columns={totalColumns('Agent')} rows={usage.byAgent} rowKey={(r) => r.id} />
          {usage.byBinder.length > 1 && <DataTable label="By Binder" columns={totalColumns('Binder')} rows={usage.byBinder} rowKey={(r) => r.id} />}
        </div>
      )}
      <DataTable label="Recent runs" columns={recentColumns} rows={usage?.recent ?? []} rowKey={(r) => r.id} loading={!usage} empty={<p className="faint">No cloud runs this month.</p>} />
    </Section>
  )
}
