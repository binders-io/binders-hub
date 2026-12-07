import type { HubState } from './state.ts'
import { heldByName, promotion, repoEnvironments, shownStage, type Card, type ChangeSet, type Environment, type PullRequest } from './work.ts'

// The timeline: every card on its way to production, as rows of stages over time (web/src/screens/Timeline.tsx). Built
// from what the hub keeps (cards' activity, pull requests' checks with their times, change sets' and environments'
// times), with forecasts from the medians of what came before. Pure, so it's the same in the browser and in tests.

export type Phase = 'working' | 'asking' | 'checks' | 'failed' | 'approval' | 'merging' | 'deploying' | 'live'
export type LaneId = 'shipping' | 'merging' | 'you' | 'checks' | 'failing' | 'working' | 'ready' | 'shipped' | 'quiet'

/** A stretch of a row's rail: a phase from when to when, still going (open), or a forecast of how it ends. */
export interface Segment {
  phase: Phase
  from: number
  to: number
  open?: boolean
  forecast?: boolean
  label: string
  /** What a hover says: how long, against the usual. */
  detail?: string
}

export interface Marker {
  at: number
  kind: 'opened' | 'sentBack' | 'approved' | 'merged' | 'deployed' | 'asked'
  label: string
}

export interface Row {
  card: Card
  lane: LaneId
  segments: Segment[]
  markers: Marker[]
  pulls: PullRequest[]
  set?: ChangeSet
  /** Who has it: its agent's name, or its parts' agents'. */
  who: string[]
  /** What's next, in words: "live in 33m", "waiting on you: approve it", "checks running". */
  next: string
  /** When it should be live, when that can be told. */
  liveAt?: number
  /** Its last activity, for ordering. */
  lastAt: number
}

export interface Lane {
  id: LaneId
  title: string
  rows: Row[]
  /** One line for the lane's header ("all live in 13m", "longest waiting 2h 04m"). */
  summary?: string
  folded?: boolean
}

export interface Timeline {
  lanes: Lane[]
  /** Production-facing deploys in the window: markers on the time axis. */
  deploys: { at: number; env: string; repo?: string; version: string }[]
  chips: { waitingOnYou: number; nextLive?: { at: number; title: string }; landedToday: number; lastDeploy?: number; timeWent: Partial<Record<Phase, number>> }
  start: number
  end: number
}

export const laneTitles: Record<LaneId, string> = {
  shipping: 'Shipping', merging: 'Merging', you: 'Waiting on you', checks: 'Checks running', failing: 'Failing', working: 'Agents working', ready: 'Ready for an agent', shipped: 'Shipped', quiet: 'Quiet',
}
const laneOrder: LaneId[] = ['shipping', 'merging', 'you', 'checks', 'failing', 'working', 'ready', 'shipped', 'quiet']

const t = (iso?: string) => (iso ? Date.parse(iso) : NaN)
const ok = (n: number) => Number.isFinite(n)

/** The middle of what came before: a usual length, in milliseconds, or undefined with too little to go on. */
export function median(values: number[]): number | undefined {
  const sorted = values.filter((v) => ok(v) && v >= 0).sort((a, b) => a - b)
  if (!sorted.length) return undefined
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/** "2h 04m", "12m", "40s": a length as people say it. */
export function lengthWords(ms: number) {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m}m`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** The usual lengths the forecasts go by, learned from the state: checks by repo and name, merging, each environment's deploy. */
export function usuals(state: Pick<HubState, 'pulls' | 'changeSets' | 'environments' | 'cards'>) {
  const checks = new Map<string, number[]>()
  for (const pull of state.pulls) for (const c of pull.checks) if (c.state === 'passed' && c.seconds !== undefined) checks.set(`${pull.repo.toLowerCase()}|${c.name}`, [...(checks.get(`${pull.repo.toLowerCase()}|${c.name}`) ?? []), c.seconds * 1000])
  const merging = median(state.changeSets.map((s) => t(s.mergedAt) - t(s.approvedAt)))
  const deploys = new Map<string, number | undefined>()
  for (const env of state.environments) deploys.set(env.id, median((env.deploys ?? []).map((d) => (d.seconds ?? NaN) * 1000)))
  return {
    check: (repo: string, name: string) => median(checks.get(`${repo.toLowerCase()}|${name}`) ?? []),
    merging,
    deploy: (env: Environment) => deploys.get(env.id),
  }
}

/** The phases whose stretches are joined where they overlap (or nearly touch), with their words said again. */
const joined: Partial<Record<Phase, (from: number, to: number, open: boolean) => string>> = {
  working: (from, to, open) => `Working ${lengthWords(to - from)}${open ? ' so far' : ''}`,
  asking: (from, to, open) => `Waiting on you ${lengthWords(to - from)}${open ? ' so far' : ''}`,
  checks: (from, to, open) => `Checks ${lengthWords(to - from)}${open ? ' so far' : ''}`,
  approval: (from, to, open) => `Waiting on you ${lengthWords(to - from)}${open ? ' so far' : ''}`,
}

/** A row's segments with each joinable phase's overlapping stretches made one, in time order. */
export function merged(segments: Segment[], now: number, gap = 2 * 60_000): Segment[] {
  const out: Segment[] = []
  const byPhase = new Map<Phase, Segment[]>()
  for (const s of segments) {
    if (s.forecast || !joined[s.phase]) out.push(s)
    else byPhase.set(s.phase, [...(byPhase.get(s.phase) ?? []), s])
  }
  for (const [phase, list] of byPhase) {
    const sorted = [...list].sort((a, b) => a.from - b.from)
    let current: Segment | undefined
    for (const s of sorted) {
      if (current && s.from <= current.to + gap) current = { ...current, to: Math.max(current.to, s.to), open: current.open || s.open, detail: current.detail ?? s.detail }
      else {
        if (current) out.push(current)
        current = { ...s }
      }
    }
    if (current) out.push(current)
    for (const s of out) if (s.phase === phase && !s.forecast) s.label = joined[phase]!(s.from, s.open ? now : s.to, !!s.open)
  }
  return out.sort((a, b) => a.from - b.from || Number(!!a.forecast) - Number(!!b.forecast))
}

/** Which phase shows where a row's stretches overlap: what waits on a person first, then what's broken, then the work. */
const railOrder: Phase[] = ['asking', 'failed', 'approval', 'working', 'checks', 'merging', 'deploying', 'live']

/**
 * A row's stretches as one rail with nothing on top of anything, for drawing: at each moment the phase that matters
 * most (railOrder), pieces shorter than `least` folded into the piece before them (or after, at the start) unless it's
 * where the card is now, and each piece said again with its length. Forecasts stay as they are, after it.
 */
export function onOneRail(segments: Segment[], now: number, least: number): Segment[] {
  const done = segments.filter((s) => !s.forecast && s.to > s.from)
  const cuts = [...new Set(done.flatMap((s) => [s.from, s.to]))].sort((a, b) => a - b)
  let pieces: Segment[] = []
  for (let i = 0; i < cuts.length - 1; i++) {
    const from = cuts[i]
    const to = cuts[i + 1]
    const over = done.filter((s) => s.from <= from && s.to >= to)
    if (!over.length) continue
    const top = over.reduce((a, b) => (railOrder.indexOf(b.phase) < railOrder.indexOf(a.phase) ? b : a))
    const open = !!top.open && top.to === to
    const last = pieces[pieces.length - 1]
    if (last && last.phase === top.phase && last.to === from) Object.assign(last, { to, open })
    else pieces.push({ phase: top.phase, from, to, open, label: top.label, ...(top.detail ? { detail: top.detail } : {}) })
  }
  // Fold what's too short to see into its neighbour, then join what that made the same.
  const folded: Segment[] = []
  for (const piece of pieces) {
    const before = folded[folded.length - 1]
    if (piece.to - piece.from < least && !piece.open && before && before.to === piece.from) before.to = piece.to
    else if (before && before.to - before.from < least && !before.open && before.to === piece.from && folded.length === 1) Object.assign(before, { ...piece, from: before.from })
    else folded.push({ ...piece })
  }
  pieces = []
  for (const piece of folded) {
    const last = pieces[pieces.length - 1]
    if (last && last.phase === piece.phase && last.to === piece.from) Object.assign(last, { to: piece.to, open: piece.open })
    else pieces.push(piece)
  }
  for (const piece of pieces) {
    const words = joined[piece.phase]
    if (words) piece.label = words(piece.from, piece.open ? now : piece.to, !!piece.open)
  }
  return [...pieces, ...segments.filter((s) => s.forecast)]
}

/** The environment a card's "deployed" line names ("On staging in v1.2"). */
const deployedOn = (text: string) => /^On (.+?) in /.exec(text)?.[1]

/**
 * The timeline of a binder's cards (all binders' with none named), from `hours` before now to just past the last time
 * something should be live.
 */
export function timelineOf(state: HubState, now: number, options: { binder?: string; hours?: number } = {}): Timeline {
  const start = now - (options.hours ?? 12) * 3600_000
  const usual = usuals(state)
  const agents = new Map(state.agents.map((a) => [a.id, a.name]))
  const day = new Date(now)
  day.setHours(0, 0, 0, 0)
  const rows: Row[] = []
  const timeWent: Partial<Record<Phase, number>> = {}
  const cards = state.cards.filter((c) => !c.parent && (!options.binder || options.binder === 'all' || c.binderId === options.binder))
  // A card's parts, its open pull requests and the change set a pull request is in, found once for all of them: looked
  // for card by card, a binder of a few hundred cards took most of a frame each time anything changed.
  const partsOf = new Map<string, Card[]>()
  for (const c of state.cards) if (c.parent) partsOf.set(c.parent, [...(partsOf.get(c.parent) ?? []), c])
  const pullsOf = new Map<string, PullRequest[]>()
  for (const p of state.pulls) if (p.cardId && p.state !== 'closed') pullsOf.set(p.cardId, [...(pullsOf.get(p.cardId) ?? []), p])
  const setOf = new Map<string, { set: ChangeSet; index: number }>()
  state.changeSets.forEach((set, index) => { for (const id of set.prIds) if (!setOf.has(id)) setOf.set(id, { set, index }) })
  for (const card of cards) {
    const parts = partsOf.get(card.id) ?? []
    const pulls = pullsOf.get(card.id) ?? []
    const stage = shownStage(card, parts)
    // When it last moved, from its lines as they are: most cards are long done, and need no more than this.
    let lastAt = t(card.updatedAt)
    if (ok(lastAt)) for (const one of [card, ...parts]) for (const a of one.activity ?? []) if (a.at) { const at = t(a.at); if (at > lastAt) lastAt = at }
    // Long gone and quiet: not on the timeline at all.
    if (lastAt < start && stage === 'live') continue
    if (stage === 'proposed' && !pulls.length) continue
    const lines = [...(card.activity ?? []), ...parts.flatMap((p) => p.activity ?? [])].filter((a) => a.at).sort((a, b) => t(a.at) - t(b.at))
    // The first change set, in the hub's order, holding any of its pull requests.
    const set = pulls.map((p) => setOf.get(p.id)).reduce<{ set: ChangeSet; index: number } | undefined>((first, one) => (one && (!first || one.index < first.index) ? one : first), undefined)?.set
    const segments: Segment[] = []
    const markers: Marker[] = []
    // The agent's work, and each part's agent's in a tree, each on its own: from taking it, or a person's answer, to
    // finishing or asking. Their stretches are joined afterwards (merged).
    const busy = stage === 'working' || stage === 'blocked'
    for (const one of [card, ...parts]) {
      const own = (one.activity ?? []).filter((a) => a.at).sort((a, b) => t(a.at) - t(b.at))
      const going = one === card ? busy && !parts.length : one.stage === 'working' || one.stage === 'blocked'
      let working: number | undefined
      let asking: number | undefined
      for (const line of own) {
        const at = t(line.at)
        if (line.kind === 'claimed' || (line.kind === 'comment' && line.resume) || line.kind === 'answer') {
          if (asking !== undefined) { segments.push({ phase: 'asking', from: asking, to: at, label: 'Waiting on you' }); asking = undefined }
          if (line.kind === 'comment' && line.resume && /checks failed/.test(line.text)) markers.push({ at, kind: 'sentBack', label: line.text.split('.')[0] })
          working ??= at
        } else if (line.kind === 'question') {
          if (working !== undefined) { segments.push({ phase: 'working', from: working, to: at, label: 'Working' }); working = undefined }
          asking = at
          markers.push({ at, kind: 'asked', label: line.text.slice(0, 120) })
        } else if (line.kind === 'completed' || line.kind === 'released') {
          if (working !== undefined) { segments.push({ phase: 'working', from: working, to: at, label: 'Working' }); working = undefined }
        }
      }
      if (working !== undefined) segments.push({ phase: 'working', from: working, to: going ? now : working, open: going, label: 'Working' })
      if (asking !== undefined) segments.push({ phase: 'asking', from: asking, to: now, open: true, label: 'Waiting on you' })
    }
    // Each pull request: opened, its checks on its latest head, red until the next push.
    let checksEnd: number | undefined
    let failing = false
    let running = false
    let checksLiveAt: number | undefined
    for (const pull of pulls) {
      if (pull.openedAt) markers.push({ at: t(pull.openedAt), kind: 'opened', label: `Opened ${pull.repo.split('/')[1]}#${pull.number}` })
      const starts = pull.checks.map((c) => t(c.startedAt)).filter(ok)
      if (!starts.length) continue
      const from = Math.max(Math.min(...starts), ok(t(pull.headAt)) ? t(pull.headAt) : -Infinity)
      const live = pull.checks.filter((c) => c.state === 'queued' || c.state === 'running')
      const failed = pull.checks.filter((c) => c.state === 'failed')
      const done = Math.max(...pull.checks.map((c) => t(c.completedAt)).filter(ok), from)
      if (live.length) {
        running = true
        // Each running check's usual length from its start: the latest of them is when they're done.
        const ends = live.map((c) => (ok(t(c.startedAt)) ? t(c.startedAt) : now) + (usual.check(pull.repo, c.name) ?? 0))
        const end = Math.max(now, ...ends)
        segments.push({ phase: 'checks', from, to: now, open: true, label: `Checks · ${lengthWords(now - from)} so far`, detail: `${live.length} running` })
        if (end > now) segments.push({ phase: 'checks', from: now, to: end, forecast: true, label: `done in ${lengthWords(end - now)}` })
        checksLiveAt = Math.max(checksLiveAt ?? 0, end)
      } else segments.push({ phase: 'checks', from, to: done, label: `Checks ${lengthWords(done - from)}` })
      if (failed.length) {
        failing = true
        const failedAt = Math.min(...failed.map((c) => t(c.completedAt)).filter(ok), done)
        segments.push({ phase: 'failed', from: failedAt, to: now, open: true, label: `failed · ${failed.map((c) => c.name).join(', ')}` })
      }
      checksEnd = Math.max(checksEnd ?? 0, live.length ? now : done)
    }
    // Waiting for a person's approval, then the merge train, then each environment.
    // Checks that passed without saying when (a CI that sends no times, and the demo hub's): green as of its last move,
    // or a card whose change set waits for approval read as an agent still at work on it.
    const passedUntimed = checksEnd === undefined && pulls.length > 0 && pulls.every((p) => p.checks.length > 0 && p.checks.every((c) => c.state === 'passed'))
    const greenAt = !running && !failing && checksEnd !== undefined ? checksEnd : passedUntimed ? lastAt : undefined
    if (set) {
      const reviewFrom = Math.max(greenAt ?? t(set.reviewAt), t(set.reviewAt) || 0)
      if (set.approvedAt) {
        if (ok(reviewFrom) && reviewFrom < t(set.approvedAt)) segments.push({ phase: 'approval', from: reviewFrom, to: t(set.approvedAt), label: `Waiting on you ${lengthWords(t(set.approvedAt) - reviewFrom)}` })
        markers.push({ at: t(set.approvedAt), kind: 'approved', label: `Approved${set.approvedBy ? ` by @${set.approvedBy}` : ''}` })
        const mergedAt = t(set.mergedAt)
        if (ok(mergedAt)) segments.push({ phase: 'merging', from: t(set.approvedAt), to: mergedAt, label: `Merging ${lengthWords(mergedAt - t(set.approvedAt))}` })
        else {
          segments.push({ phase: 'merging', from: t(set.approvedAt), to: now, open: true, label: `Merging · ${lengthWords(now - t(set.approvedAt))} so far`, detail: set.waiting?.map((w) => w.why).join('; ') })
          if (usual.merging) segments.push({ phase: 'merging', from: now, to: Math.max(now, t(set.approvedAt) + usual.merging), forecast: true, label: 'merges in about ' + lengthWords(Math.max(0, t(set.approvedAt) + usual.merging - now)) })
        }
      } else if ((set.state === 'review' || set.state === 'assembling') && greenAt !== undefined) {
        segments.push({ phase: 'approval', from: greenAt, to: now, open: true, label: `Waiting on you · ${lengthWords(now - greenAt)} so far` })
      }
    }
    const merges = lines.filter((a) => a.kind === 'merged').map((a) => t(a.at))
    const mergedAt = merges.length ? Math.max(...merges) : t(set?.mergedAt)
    if (ok(mergedAt)) markers.push({ at: mergedAt, kind: 'merged', label: 'Merged' })
    // Environments of its repos, in the order work goes through them.
    const envs = [...new Set(pulls.map((p) => p.repo))].flatMap((repo) => repoEnvironments(state, repo))
    const pullIds = new Set(pulls.map((p) => p.id))
    let liveAt: number | undefined
    let shipping = false
    // On one environment and held before the next for a person: Promote here, or an approval on GitHub.
    let held: { env: string; onGitHub: boolean } | undefined
    let landedAll = envs.length > 0
    if (ok(mergedAt) && envs.length) {
      let from = mergedAt
      let forecastFrom = now
      let landedOn: Environment | undefined
      for (const env of envs) {
        const landed = lines.filter((a) => a.kind === 'deployed' && deployedOn(a.text)?.toLowerCase() === env.name.toLowerCase()).map((a) => t(a.at))
        // The environment says its pull requests are on it, as Delivery shows, though the card has no line for it (one from
        // before the hub wrote those): there since the first deploy that named one, else since it was last deployed.
        if (!landed.length && env.pullIds?.some((id) => pullIds.has(id))) {
          const named = (env.deploys ?? []).filter((d) => d.pullIds?.some((id) => pullIds.has(id))).map((d) => t(d.at)).filter(ok)
          const at = named.length ? Math.min(...named) : t(env.deployedAt)
          if (ok(at)) landed.push(Math.max(at, from))
        }
        if (landed.length) {
          const at = Math.max(...landed)
          segments.push({ phase: 'deploying', from, to: at, label: `${env.name} ${lengthWords(at - from)}` })
          markers.push({ at, kind: 'deployed', label: `On ${env.name}` })
          from = at
          landedOn = env
          continue
        }
        landedAll = false
        // What it landed on waits for someone to press Promote (the version on it is what would go), or GitHub holds the
        // deploy for an approval: that's waiting on a person, not deploying, however long it has been.
        const promote = promotion(state, env)
        const forPromote = !!promote && env.needsApproval && !!landedOn && promote.from.id === landedOn.id
        if (forPromote || (env.state === 'waiting' && landedOn)) {
          held = { env: env.name, onGitHub: !forPromote }
          segments.push({ phase: 'approval', from, to: now, open: true, label: `Waiting on you · ${lengthWords(now - from)} so far` })
          break
        }
        shipping = true
        const since = env.state === 'deploying' && env.deployingSince ? Math.max(from, t(env.deployingSince)) : from
        segments.push({ phase: 'deploying', from: since, to: now, open: true, label: `${env.name} · ${lengthWords(now - since)} so far` })
        const takes = usual.deploy(env)
        if (takes !== undefined) {
          const end = Math.max(forecastFrom, since + takes)
          segments.push({ phase: 'deploying', from: forecastFrom, to: end, forecast: true, label: `${env.name} in about ${lengthWords(end - now)}` })
          forecastFrom = end
          liveAt = end
        } else liveAt = undefined
        break
      }
      if (landedAll) {
        const at = Math.max(...lines.filter((a) => a.kind === 'deployed').map((a) => t(a.at)))
        segments.push({ phase: 'live', from: at, to: now, label: 'Live' })
      }
    }
    if (!liveAt && checksLiveAt && set?.approvedAt === undefined) liveAt = undefined
    // A tree's parts work side by side, each with its own stretches: one bar for each phase where they overlap, and
    // nothing from before the window.
    const shown = merged(segments, now).filter((s) => s.to >= start)
    // Where the time went in the last day.
    for (const s of shown) if (!s.forecast) timeWent[s.phase] = (timeWent[s.phase] ?? 0) + Math.max(0, Math.min(s.to, now) - Math.max(s.from, now - 24 * 3600_000))
    const lane: LaneId = held ? 'you'
      : shipping ? 'shipping'
      : set?.state === 'merging' ? 'merging'
      : card.needsYou || card.permission || stage === 'blocked' || (set && (set.state === 'review' || set.state === 'assembling') && greenAt !== undefined) || (failing && stage !== 'working') ? 'you'
      : running ? 'checks'
      : failing ? 'failing'
      : stage === 'working' ? 'working'
      : stage === 'ready' ? 'ready'
      : stage === 'live' || landedAll ? (lastAt >= now - 24 * 3600_000 ? 'shipped' : 'quiet')
      : lastAt < now - 24 * 3600_000 ? 'quiet' : 'working'
    // Its agent, or the client someone took it with through the MCP server; and its parts'.
    const who = [...new Set([card, ...parts].map((c) => (c.agentId ? agents.get(c.agentId) ?? c.agentId : c.heldBy ? heldByName(c.heldBy) : undefined)).filter((name): name is string => !!name))]
    const next = lane === 'shipping' ? (liveAt ? `live in ${lengthWords(liveAt - now)}` : 'deploying')
      : lane === 'merging' ? (set?.waiting?.[0]?.why ?? 'merging')
      : lane === 'you' ? (held ? (held.onGitHub ? `approve it for ${held.env} on GitHub` : `promote it to ${held.env}`) : card.needsYou ? 'answer its question' : card.permission ? 'allow or refuse what it asks' : failing ? 'checks failed: nobody on it' : 'approve its change set')
      : lane === 'checks' ? (checksLiveAt ? `checks done in ${lengthWords(Math.max(0, checksLiveAt - now))}` : 'checks running')
      : lane === 'failing' ? 'an agent is fixing it'
      : lane === 'working' ? (card.doing ?? 'agent working')
      : lane === 'ready' ? 'waiting for an agent'
      : lane === 'shipped' ? 'live'
      : ''
    rows.push({ card, lane, segments: shown, markers: markers.filter((m) => ok(m.at) && m.at >= start), pulls, set, who, next, liveAt, lastAt })
  }
  const lanes: Lane[] = laneOrder.map((id) => {
    // Latest first; but a card being built keeps its place from when its agent took it, or the lane would reshuffle with
    // every step an agent takes.
    const order = id === 'working' ? (r: Row) => t(r.card.activity?.findLast((a) => a.kind === 'claimed')?.at ?? r.card.createdAt) : (r: Row) => r.lastAt
    const inLane = rows.filter((r) => r.lane === id).sort((a, b) => order(b) - order(a))
    const lives = inLane.map((r) => r.liveAt).filter((x): x is number => x !== undefined)
    const waits = inLane.map((r) => r.segments.filter((s) => (s.phase === 'approval' || s.phase === 'asking') && s.open).map((s) => now - s.from)).flat()
    const summary = id === 'shipping' && lives.length === inLane.length && lives.length ? `all live in ${lengthWords(Math.max(...lives) - now)}`
      : id === 'you' && waits.length ? `longest waiting ${lengthWords(Math.max(...waits))}`
      : undefined
    return { id, title: laneTitles[id], rows: inLane, ...(summary ? { summary } : {}), ...(id === 'shipped' || id === 'quiet' ? { folded: true } : {}) }
  }).filter((l) => l.rows.length)
  const deploys = state.environments.flatMap((env) => (env.deploys ?? []).map((d) => ({ at: t(d.at), env: env.name, repo: env.repo, version: d.version }))).filter((d) => d.at >= start)
  const liveRows = rows.filter((r) => r.liveAt !== undefined).sort((a, b) => a.liveAt! - b.liveAt!)
  const lastDeploy = Math.max(...state.environments.map((e) => t(e.deployedAt)).filter(ok))
  const end = Math.max(now + 3600_000 / 2, ...rows.flatMap((r) => r.segments.map((s) => s.to)))
  return {
    lanes,
    deploys,
    chips: {
      waitingOnYou: rows.filter((r) => r.lane === 'you').length,
      ...(liveRows[0] ? { nextLive: { at: liveRows[0].liveAt!, title: liveRows[0].card.title } } : {}),
      landedToday: rows.filter((r) => r.markers.some((m) => m.kind === 'merged' && m.at >= day.getTime())).length,
      ...(ok(lastDeploy) ? { lastDeploy } : {}),
      timeWent,
    },
    start,
    end,
  }
}
