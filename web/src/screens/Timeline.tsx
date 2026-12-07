import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { ArrowUpRight, ChevronDown, ChevronRight, Globe, Minus, Plus, X } from 'lucide-react'
import { lengthWords, onOneRail, timelineOf, type Lane, type Marker, type Phase, type Row, type Segment } from '../../../shared/timeline.ts'
import { useStore } from '../data/store'
import { useUI } from '../ui'
import { href } from '../route'
import { EmptyState, PageHeader } from '../kit'
import { usePhone } from '../components/bits'

// Every card on its way to production, as rows of stages over time: where each one is, how long each stage has taken,
// and when it should be live. Built from what the hub keeps (shared/timeline.ts), live as the board is.

const zooms = [1, 3, 6, 12, 24, 48]
const phaseWords: Record<Phase, string> = { working: 'Agent working', asking: 'Waiting on you', checks: 'Checks', failed: 'Failed', approval: 'Waiting for approval', merging: 'Merging', deploying: 'Deploying', live: 'Live' }

/** A remembered setting of this browser's, when the browser keeps them. */
function kept<T extends string | number>(key: string, fallback: T): [T, (value: T) => void] {
  const read = () => {
    try {
      const value = localStorage.getItem(key)
      if (value === null) return fallback
      return (typeof fallback === 'number' ? Number(value) : value) as T
    } catch {
      return fallback
    }
  }
  const [value, setValue] = useState<T>(read)
  return [value, (next: T) => {
    setValue(next)
    try {
      localStorage.setItem(key, String(next))
    } catch {
      // A browser that keeps nothing: the setting lasts as long as the page.
    }
  }]
}

const clock = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })

/** The time axis' ticks: about eight across, on round minutes. */
/** The times along the axis: as many as fit, at most `most` of them, on a round step. */
function ticks(start: number, end: number, most = 10) {
  const span = end - start
  const step = [15, 30, 60, 120, 180, 360, 720].map((m) => m * 60_000).find((s) => span / s <= most) ?? 24 * 3600_000
  const out: number[] = []
  for (let at = Math.ceil(start / step) * step; at < end; at += step) out.push(at)
  return out
}

export function Timeline() {
  const { state } = useStore()
  // A phone's track is a fraction of a desk's: three times along it, kept clear of now's.
  const phone = usePhone()
  const { binder } = useUI()
  const [now, setNow] = useState(() => Date.now())
  const [hours, setHours] = kept<number>('binders-timeline-hours', 12)
  const [open, setOpen] = useState<Set<string>>(new Set())
  const [picked, setPicked] = useState<string | undefined>()

  // The now line moves on its own: every ten seconds is enough to read.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10_000)
    return () => clearInterval(timer)
  }, [])

  const timeline = useMemo(() => timelineOf(state, now, { binder, hours }), [state, now, binder, hours])
  const start = timeline.start
  // Room after now for what each row says comes next, so its words fit before the edge.
  const end = Math.max(timeline.end, now + (hours * 3600_000) / 4)
  const at = (ms: number) => `${Math.min(100, Math.max(0, ((ms - start) / (end - start)) * 100))}%`
  const shown = timeline.lanes.flatMap((lane) => (lane.folded && !open.has(lane.id) ? [] : lane.rows))
  const pickedRow = shown.find((r) => r.card.id === picked) ?? timeline.lanes.flatMap((l) => l.rows).find((r) => r.card.id === picked)

  // j / k between rows, Esc closes the panel, n back to now, + and - zoom.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return
      if (event.target instanceof HTMLElement && event.target.closest('input, textarea, [contenteditable], [role="dialog"], [role="menu"]')) return
      const index = shown.findIndex((r) => r.card.id === picked)
      if (event.key === 'j' || event.key === 'ArrowDown') setPicked(shown[Math.min(shown.length - 1, index + 1)]?.card.id)
      else if (event.key === 'k' || event.key === 'ArrowUp') setPicked(shown[Math.max(0, index - 1)]?.card.id)
      else if (event.key === 'Escape' && picked) setPicked(undefined)
      else if (event.key === 'n') setNow(Date.now())
      else if (event.key === '+' || event.key === '=') setHours(zooms[Math.max(0, zooms.indexOf(hours) - 1)] ?? hours)
      else if (event.key === '-') setHours(zooms[Math.min(zooms.length - 1, zooms.indexOf(hours) + 1)] ?? hours)
      else return
      event.preventDefault()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [shown, picked, hours, setHours])

  const went = Object.entries(timeline.chips.timeWent).filter(([, ms]) => ms > 0) as [Phase, number][]
  const wentTotal = went.reduce((sum, [, ms]) => sum + ms, 0)

  return (
    <div className="page timeline">
      <PageHeader title="Timeline" lead="Every card on its way to production: where it is, how long each stage took, and when it should be live." />
      {/* The chips are a list; the zoom beside them is controls, not one of its items. */}
      <div className="tl-bar">
        <div className="tl-chips" role="list">
          <div className={`tl-chip${timeline.chips.waitingOnYou ? ' tl-chip-you' : ''}`} role="listitem">
            <strong>{timeline.chips.waitingOnYou}</strong> waiting on you
          </div>
          <div className="tl-chip" role="listitem">
            <Globe size={14} aria-hidden="true" /> {timeline.chips.nextLive ? <>Next live in <strong>{lengthWords(timeline.chips.nextLive.at - now)}</strong> <span className="tl-muted">{timeline.chips.nextLive.title}</span></> : <span className="tl-muted">Nothing on its way out</span>}
          </div>
          <div className="tl-chip" role="listitem">
            <strong>{timeline.chips.landedToday}</strong> landed today{timeline.chips.lastDeploy ? <span className="tl-muted"> · last deploy {clock(timeline.chips.lastDeploy)}</span> : null}
          </div>
          {wentTotal > 0 && (
            <div className="tl-chip tl-went" role="listitem" title={went.map(([phase, ms]) => `${phaseWords[phase]}: ${lengthWords(ms)}`).join('\n')}>
              <span className="tl-went-bar" aria-hidden="true">{went.map(([phase, ms]) => <i key={phase} className={`tl-${phase}`} style={{ width: `${(ms / wentTotal) * 100}%` }} />)}</span>
              where the last day went
            </div>
          )}
        </div>
        <div className="tl-zoom" role="group" aria-label="Time shown">
          <button type="button" className="icon-button" aria-label="Show less time" title="Show less time (+)" onClick={() => setHours(zooms[Math.max(0, zooms.indexOf(hours) - 1)] ?? hours)}><Plus size={14} /></button>
          <span className="tl-muted">{hours}h</span>
          <button type="button" className="icon-button" aria-label="Show more time" title="Show more time (-)" onClick={() => setHours(zooms[Math.min(zooms.length - 1, zooms.indexOf(hours) + 1)] ?? hours)}><Minus size={14} /></button>
          <button type="button" className="button small" onClick={() => setNow(Date.now())} title="Back to now (n)">Now</button>
        </div>
      </div>

      {!timeline.lanes.length ? (
        <EmptyState title="Nothing on its way to production" line="Cards show here once an agent works on them, with each stage until they’re live." />
      ) : (
        <div className="tl-board">
          <div className="tl-axis">
            <div className="tl-side" />
            <div className="tl-track">
              {/* No tick right next to now: its label would sit under now's. */}
              {ticks(start, end, phone ? 3 : 10).filter((tick) => Math.abs(tick - now) > (end - start) * (phone ? 0.22 : 0.06)).map((tick) => <span key={tick} className="tl-tick" style={{ left: at(tick) }}>{clock(tick)}</span>)}
              {timeline.deploys.map((d) => <span key={`${d.at}-${d.env}`} className="tl-deploy" style={{ left: at(d.at) }} title={`${d.version} on ${d.env} at ${clock(d.at)}`}><Globe size={11} aria-hidden="true" /></span>)}
              <span className="tl-now-label" style={{ left: at(now) }}>{clock(now)}</span>
            </div>
          </div>
          <div className="tl-lanes">
            <span className="tl-now" style={{ left: `calc(var(--tl-side) + (100% - var(--tl-side)) * ${(now - start) / (end - start)})` }} aria-hidden="true" />
            {timeline.lanes.map((lane) => (
              <LaneView key={lane.id} lane={lane} now={now} at={at} span={end - start} folded={!!lane.folded && !open.has(lane.id)} picked={picked}
                onFold={() => setOpen((was) => { const next = new Set(was); if (next.has(lane.id)) next.delete(lane.id); else next.add(lane.id); return next })}
                onPick={(id) => setPicked(id === picked ? undefined : id)} />
            ))}
          </div>
        </div>
      )}

      {pickedRow && <Panel row={pickedRow} now={now} onClose={() => setPicked(undefined)} />}
    </div>
  )
}

function LaneView({ lane, now, at, span, folded, picked, onFold, onPick }: { lane: Lane; now: number; at: (ms: number) => string; span: number; folded: boolean; picked?: string; onFold: () => void; onPick: (id: string) => void }) {
  return (
    <section className={`tl-lane tl-lane-${lane.id}`} aria-label={lane.title}>
      <button type="button" className="tl-lane-head" onClick={onFold} aria-expanded={!folded}>
        {folded ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
        <strong>{lane.title}</strong> <span className="tl-count">{lane.rows.length}</span>
        {lane.summary && <span className="tl-muted">{lane.summary}</span>}
      </button>
      {!folded && lane.rows.map((row) => <RowView key={row.card.id} row={row} now={now} at={at} span={span} picked={row.card.id === picked} onPick={() => onPick(row.card.id)} />)}
    </section>
  )
}

function RowView({ row, now, at, span, picked, onPick }: { row: Row; now: number; at: (ms: number) => string; span: number; picked: boolean; onPick: () => void }) {
  const last = Math.max(now, ...row.segments.map((s) => s.to))
  // One rail, nothing drawn over anything: a piece under about 0.8% of the window folds into its neighbour, and words
  // show only where there's room for them (about 7%).
  const rail = useMemo(() => onOneRail(row.segments, now, span * 0.008), [row.segments, now, span])
  const pr = row.pulls[0]
  return (
    <div className={`tl-row${picked ? ' picked' : ''}`} onClick={onPick} role="button" tabIndex={0} aria-pressed={picked} onKeyDown={(e) => { if (e.key === 'Enter') onPick() }}>
      <div className="tl-side">
        <span className="tl-title" title={row.card.title}>{row.card.title}</span>
        <span className="tl-meta">
          {pr ? `${pr.repo.split('/')[1]}#${pr.number}${row.pulls.length > 1 ? ` +${row.pulls.length - 1}` : ''}` : 'no pull request yet'}
          {row.who.length ? ` · ${row.who.join(', ')}` : ''}
        </span>
        {/* On a phone, what comes next is a line of its own here: right of now on the rail it had a few letters. */}
        {row.next && <span className={`tl-side-next tl-next-${row.lane}`}>{row.next}</span>}
      </div>
      <div className="tl-track">
        {rail.map((s, i) => <SegmentView key={i} segment={s} at={at} roomy={s.to - s.from >= span * 0.07} marked={row.markers.some((m) => Math.abs(m.at - s.from) <= span * 0.01)} />)}
        {row.markers.map((m, i) => <MarkerView key={`m${i}`} marker={m} at={at} />)}
        {/* What comes next, in the room between now and the edge: cut short there, whole on hover. */}
        {row.next && <span className={`tl-next tl-next-${row.lane}`} style={{ left: at(last), maxWidth: `calc(100% - ${at(last)} - 12px)` }} title={row.next}>{row.next}</span>}
      </div>
    </div>
  )
}

/** A stretch of the rail. One that starts at a marker has its words start after it, so the marker doesn't sit on them. */
function SegmentView({ segment: s, at, roomy, marked }: { segment: Segment; at: (ms: number) => string; roomy: boolean; marked: boolean }) {
  const left = at(s.from)
  const style: CSSProperties = { left, width: `calc(${at(s.to)} - ${left})` }
  const words = `${phaseWords[s.phase]}: ${s.label}${s.detail ? ` (${s.detail})` : ''}, ${clock(s.from)} to ${clock(s.to)}`
  return <span className={`tl-seg tl-${s.phase}${s.open ? ' open' : ''}${s.forecast ? ' forecast' : ''}${marked ? ' marked' : ''}`} style={style} title={words}>{roomy && <span>{s.label}</span>}</span>
}

function MarkerView({ marker: m, at }: { marker: Marker; at: (ms: number) => string }) {
  return <span className={`tl-mark tl-mark-${m.kind}`} style={{ left: at(m.at) }} title={`${m.label} at ${clock(m.at)}`} />
}

function Panel({ row, now, onClose }: { row: Row; now: number; onClose: () => void }) {
  // Its stages one after another, nothing under five minutes on its own.
  const stages = onOneRail(row.segments, now, 5 * 60_000)
  const lines = (row.card.activity ?? []).filter((a) => a.kind !== 'step' && a.kind !== 'progress').slice(-6).reverse()
  return (
    <aside className="tl-panel" aria-label={`${row.card.title}: its way to production`}>
      <header>
        <a href={href({ screen: 'work', id: row.card.id })}><strong>{row.card.title}</strong></a>
        <button type="button" className="icon-button" aria-label="Close" title="Close (Esc)" onClick={onClose}><X size={14} /></button>
      </header>
      <p className="tl-muted">{row.next}{row.liveAt ? ` · about ${clock(row.liveAt)}` : ''}</p>
      <ol className="tl-stages">
        {stages.map((s, i) => (
          <li key={i} className={s.forecast ? 'forecast' : ''}>
            <i className={`tl-dot tl-${s.phase}`} aria-hidden="true" />
            <span>{phaseWords[s.phase]}</span>
            <span className="tl-muted">{s.forecast ? `about ${lengthWords(s.to - now)} more` : `${clock(s.from)} · ${lengthWords(s.to - s.from)}${s.open ? ' so far' : ''}`}</span>
          </li>
        ))}
      </ol>
      {row.pulls.map((p) => (
        <div key={p.id} className="tl-pull">
          <a href={p.url} target="_blank" rel="noreferrer">{p.repo.split('/')[1]}#{p.number}</a>
          <span className="tl-muted"> {p.checks.filter((c) => c.state === 'passed').length} of {p.checks.length} checks green{p.checks.some((c) => c.state === 'failed') ? `, ${p.checks.filter((c) => c.state === 'failed').map((c) => c.name).join(', ')} failed` : ''}</span>
        </div>
      ))}
      {lines.length > 0 && (
        <ul className="tl-lines">
          {lines.map((a, i) => <li key={i}><span className="tl-muted">{clock(Date.parse(a.at))}</span> {a.text.slice(0, 200)}</li>)}
        </ul>
      )}
      <a className="button tl-open" href={href({ screen: 'work', id: row.card.id })}>Open the card <ArrowUpRight size={14} aria-hidden="true" /></a>
    </aside>
  )
}
