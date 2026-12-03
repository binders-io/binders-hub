import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { motion, AnimatePresence } from 'motion/react'
import { ArrowRight, Bot, CircleAlert, GitPullRequestArrow, Hand, Orbit, Plug, Radio, X } from 'lucide-react'
import type { Activity, Agent, Card, ChangeSet, Stage } from '../data/model'
import { isListening, isOnline, useHub, usePresence, useClock } from '../data/store'
import { AgentAvatar, PersonAvatar, afterName, ago, stageTone } from '../components/bits'
import { useBinderName } from '../components/useBinderName'
import { isModelAgent, modelReady } from '../components/modelAgent'
import { href, go } from '../route'
import { EmptyState } from '../kit'
import { AgentPulse } from '../components/AgentPulse'

// The agent network, live. The hub at the middle; the agents around it, each with the work it holds in orbit; the
// cards no one has taken yet queued close to the hub; the people the work waits on further out. Lines carry what moves:
// an agent building a card, a question going to a person, cards that ship together in one change set, a card waiting
// on another. When an agent takes a card it travels from the queue to the agent, as it does on the board.

type Point = { x: number; y: number }
type Tone = 'blue' | 'amber' | 'violet' | 'green' | 'faint' | 'red'

interface AgentNode { kind: 'agent'; id: string; agent: Agent; at: Point; angle: number; tone: Tone; status: string; cards: Card[] }
interface CardNode { kind: 'card'; id: string; card: Card; at: Point; tone: Tone; queued: boolean }
interface PersonNode { kind: 'person'; id: string; login: string; at: Point; you: boolean; waits: number }
interface SetNode { kind: 'set'; id: string; set: ChangeSet; at: Point; cards: string[] }
export type Node = AgentNode | CardNode | PersonNode | SetNode

interface Edge { id: string; from: Point; to: Point; tone: Tone; flow: 'out' | 'in' | 'none'; dashed?: boolean; ends: string[]; label?: string; bend?: number; /** Drawn only while one of its ends is pointed at. */ quiet?: boolean }

/** Stages a card is in flight in: held by an agent, or waiting on someone for it. */
const inFlight = (c: Card) => c.stage === 'working' || c.stage === 'blocked' || c.stage === 'review'

// A card taken through someone's own MCP client (their Claude Code or editor, connected to the hub as them) is held by
// no agent of the hub's: the client is drawn beside the agents, by the name it goes by, for as long as it holds one.

/** An MCP client's place among the agents: one for each person and name it goes by. */
const clientId = (held: { login: string; as: string }) => `client:${held.login.toLowerCase()}:${held.as.toLowerCase()}`
export const isClient = (id: string) => id.startsWith('client:')

/** The MCP clients holding cards in flight, each as the map draws an agent: its name, and whose it is. */
export function clientsOf(cards: Card[]): Agent[] {
  const found = new Map<string, Agent>()
  for (const card of cards) {
    if (!card.heldBy || card.agentId || !inFlight(card)) continue
    const id = clientId(card.heldBy)
    if (!found.has(id)) found.set(id, { id, name: card.heldBy.as, provider: 'other', owner: card.heldBy.login, repos: [], binders: [], skills: [], createdAt: '' })
  }
  return [...found.values()]
}

/** The cards an agent holds, or an MCP client by the same reckoning. */
const holds = (agent: Agent, card: Card) => (isClient(agent.id) ? !card.agentId && !!card.heldBy && clientId(card.heldBy) === agent.id : card.agentId === agent.id)

function agentState(agent: Agent, cards: Card[]): { tone: Tone; status: string } {
  const asks = cards.filter((c) => c.needsYou).length
  const busy = cards.filter((c) => c.stage === 'working')
  if (asks) return { tone: 'amber', status: asks === 1 ? 'Asks you' : `Asks you ${asks}×` }
  if (busy.length) return { tone: 'blue', status: busy.length === 1 ? (busy[0].doing ?? 'Working') : `Working on ${busy.length}` }
  // A client is here only for what it holds: nothing being built, its work is with a person or in review.
  if (isClient(agent.id)) return { tone: 'green', status: 'Its work is with you' }
  if (isModelAgent(agent)) return modelReady(agent) ? { tone: 'green', status: 'Ready' } : { tone: 'faint', status: 'Needs attention' }
  if (isListening(agent)) return { tone: 'green', status: 'Listening for work' }
  if (isOnline(agent)) return { tone: 'green', status: 'Online' }
  return { tone: 'faint', status: 'Not running' }
}

const cardTone = (c: Card): Tone => (c.needsYou || c.permission && !c.permission.answer ? 'amber' : stageTone[c.stage] as Tone)
const number = (c: Card) => (c.issue ? `#${c.issue.number}` : '')
const short = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1).trimEnd()}…` : text)

/** Where everything goes, for a canvas this size. The same state lays out the same way, so nothing jumps on a redraw. */
function layout(size: { w: number; h: number }, agents: Agent[], cards: Card[], sets: ChangeSet[], pullCard: Map<string, string>, me: string | undefined, compact = false) {
  // People keep a column of their own at the left; the orbits are ellipses filling the rest, clear of its edges and of
  // the labels under each node.
  // On a phone the people go in a row along the foot instead, and the orbits draw in tighter.
  // Home's small map has no people and a tighter frame: it's a glance, the Network screen has the rest.
  const narrow = size.w < 600
  // Home's map on a phone: the agents alone round the hub, out at the corners; their cards are a tap away.
  const glance = compact && narrow
  const column = !compact && size.w > 760 ? 120 : 0
  const foot = narrow && !compact ? 84 : 0
  const center = { x: column + (size.w - column) / 2, y: (size.h - foot) / 2 + (compact ? 14 : 4) }
  const reach = glance
    ? { x: Math.max(100, size.w / 2 - 56), y: Math.max(80, size.h / 2 - 50) }
    : compact
    ? { x: Math.max(120, size.w / 2 - 120), y: Math.max(90, size.h / 2 - 40) }
    : { x: Math.max(narrow ? 120 : 150, (size.w - column) / 2 - (narrow ? 56 : 96)), y: Math.max(140, (size.h - foot) / 2 - 62) }
  // The agents' orbit and their cards', as shares of the reach: wider apart on a phone, where the reach is small.
  const agentRing = glance ? 0.9 : compact ? 0.62 : narrow ? 0.66 : 0.5
  const cardRing = compact ? 0.95 : narrow ? 1 : 0.82
  const ring = (f: number, angle: number): Point => ({ x: center.x + reach.x * f * Math.cos(angle), y: center.y + reach.y * f * Math.sin(angle) })
  const nodes: Node[] = []
  const edges: Edge[] = []
  const at = new Map<string, Point>()

  // Agents: busiest first from the top, clockwise.
  const held = (a: Agent) => cards.filter((c) => holds(a, c) && inFlight(c)).sort((x, y) => x.createdAt.localeCompare(y.createdAt))
  const order = (a: Agent) => { const c = held(a); return c.some((x) => x.needsYou) ? 0 : c.length ? 1 : isOnline(a) ? 2 : 3 }
  const sorted = [...agents].sort((a, b) => order(a) - order(b) || a.name.localeCompare(b.name))
  const step = (Math.PI * 2) / Math.max(1, sorted.length)
  sorted.forEach((agent, i) => {
    // A wide, short frame (Home's) puts them on the diagonals, so they spread sideways and not into the hub's name.
    const angle = (compact ? -Math.PI / 2 + step / 2 : -Math.PI / 2) + i * step
    const mine = held(agent)
    const { tone, status } = agentState(agent, mine)
    const point = ring(agentRing, angle)
    nodes.push({ kind: 'agent', id: agent.id, agent, at: point, angle, tone, status, cards: mine })
    at.set(agent.id, point)
    edges.push({ id: `hub-${agent.id}`, from: center, to: point, tone: tone === 'faint' ? 'faint' : tone, flow: tone === 'blue' ? 'out' : 'none', dashed: tone === 'faint', ends: ['hub', agent.id], bend: 0 })
    // Its cards in orbit, fanned around its own direction, every other one further out so their names don't meet.
    const spread = Math.min(0.42, (step * 0.84) / Math.max(1, mine.length))
    if (!glance) mine.forEach((card, j) => {
      const a = angle + (j - (mine.length - 1) / 2) * spread
      // Out to the side of its agent, a card goes further out: its name is as wide as the gap between them, and would
      // lie over the agent's own picture.
      const sideways = !compact && Math.abs(Math.cos(a)) > 0.75
      const p = ring((mine.length > 2 && j % 2) || sideways ? 0.98 : cardRing, a)
      nodes.push({ kind: 'card', id: card.id, card, at: p, tone: cardTone(card), queued: false })
      at.set(card.id, p)
      edges.push({ id: `${agent.id}-${card.id}`, from: point, to: p, tone: cardTone(card), flow: card.stage === 'working' ? 'out' : card.needsYou ? 'in' : 'none', ends: [agent.id, card.id], bend: 0.1 })
    })
  })

  // The queue: ready for the next agent free, close in around the hub.
  const queue = cards.filter((c) => c.stage === 'ready' && !c.agentId).sort((x, y) => x.createdAt.localeCompare(y.createdAt))
  // Between the first two agents, where no line runs from the hub.
  const between = compact ? -Math.PI / 2 : -Math.PI / 2 + step / 2
  if (!glance) queue.forEach((card, i) => {
    // The fan keeps to half the gap between the two agents, so a long queue never reaches either one's name.
    const a = between + (i - (queue.length - 1) / 2) * Math.min(0.24, (step * 0.5) / Math.max(1, queue.length))
    const p = ring(0.28, a)
    nodes.push({ kind: 'card', id: card.id, card, at: p, tone: 'faint', queued: true })
    at.set(card.id, p)
    edges.push({ id: `hub-${card.id}`, from: center, to: p, tone: 'faint', flow: 'none', dashed: true, ends: ['hub', card.id], bend: 0 })
  })

  // Change sets: the cards whose pull requests ship together, joined just outside them.
  for (const set of sets) {
    if (set.state === 'shipped') continue
    const members = [...new Set(set.prIds.map((id) => pullCard.get(id)).filter((id): id is string => !!id && at.has(id)))]
    if (members.length < 2) continue
    const sum = members.reduce((s, id) => ({ x: s.x + at.get(id)!.x, y: s.y + at.get(id)!.y }), { x: 0, y: 0 })
    const mid = { x: sum.x / members.length, y: sum.y / members.length }
    const angle = Math.atan2((mid.y - center.y) / reach.y, (mid.x - center.x) / reach.x)
    const p = ring(1.12, angle)
    const inside = { x: Math.min(size.w - 70, Math.max(column + 70, p.x)), y: Math.min(size.h - 40, Math.max(28, p.y)) }
    nodes.push({ kind: 'set', id: set.id, set, at: inside, cards: members })
    for (const id of members) edges.push({ id: `${set.id}-${id}`, from: at.get(id)!, to: inside, tone: 'violet', flow: 'out', ends: [id, set.id], bend: 0.14 })
  }

  // A card that waits on another: a dashed line between them.
  for (const card of cards) {
    for (const other of card.waitsFor ?? []) {
      if (at.has(card.id) && at.has(other)) edges.push({ id: `wait-${card.id}-${other}`, from: at.get(other)!, to: at.get(card.id)!, tone: 'amber', flow: 'out', dashed: true, ends: [other, card.id], bend: 0.3, label: 'waits for' })
    }
  }

  // People: you, and whoever owns an agent here, down the left. A question from a card goes to you; who owns which agent
  // shows when you point at them.
  const people = compact ? [] : [...new Set([me, ...agents.map((a) => a.owner)].filter((p): p is string => !!p).map((p) => p.toLowerCase()))]
  const asking = cards.filter((c) => (c.needsYou || (c.permission && !c.permission.answer)) && at.has(c.id))
  const gap = Math.min(110, (size.h - 80) / Math.max(1, people.length))
  people.forEach((login, i) => {
    const p = narrow ? { x: ((i + 1) * size.w) / (people.length + 1), y: size.h - 44 } : { x: column ? column / 2 + 6 : 48, y: center.y + (i - (people.length - 1) / 2) * gap }
    const you = login === me?.toLowerCase()
    nodes.push({ kind: 'person', id: `person-${login}`, login, at: p, you, waits: you ? asking.length : 0 })
    at.set(`person-${login}`, p)
    if (you) for (const card of asking) edges.push({ id: `ask-${card.id}`, from: at.get(card.id)!, to: p, tone: 'amber', flow: 'out', ends: [card.id, `person-${login}`], bend: -0.16, label: 'asks' })
    for (const agent of agents.filter((a) => a.owner.toLowerCase() === login)) {
      if (at.has(agent.id)) edges.push({ id: `own-${login}-${agent.id}`, from: p, to: at.get(agent.id)!, tone: 'faint', flow: 'none', dashed: true, quiet: true, ends: [`person-${login}`, agent.id], bend: -0.08 })
    }
  })

  return { center, reach, nodes, edges }
}

/** A gentle curve from one point to another, bowed by `bend` of its length to one side. */
function curve(e: Edge) {
  const dx = e.to.x - e.from.x
  const dy = e.to.y - e.from.y
  const b = e.bend ?? 0
  const cx = (e.from.x + e.to.x) / 2 - dy * b
  const cy = (e.from.y + e.to.y) / 2 + dx * b
  return `M ${e.from.x.toFixed(1)} ${e.from.y.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${e.to.x.toFixed(1)} ${e.to.y.toFixed(1)}`
}

/** Has the person asked for less motion: then nothing flows along the lines. */
function useStill() {
  const [still, setStill] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
  useEffect(() => {
    const query = window.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!query) return
    const changed = () => setStill(query.matches)
    query.addEventListener('change', changed)
    return () => query.removeEventListener('change', changed)
  }, [])
  return still
}

function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [size, setSize] = useState({ w: 900, h: 640 })
  useEffect(() => {
    const element = ref.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect
      if (width > 0 && height > 0) setSize((s) => (Math.abs(s.w - width) < 1 && Math.abs(s.h - height) < 1 ? s : { w: width, h: height }))
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, size] as const
}

const stageWord: Record<Stage, string> = { proposed: 'Proposed', ready: 'Ready', working: 'Being built', blocked: 'Blocked', review: 'In review', live: 'Done' }

/**
 * The canvas alone: the Network screen's, beside its stream, or Home's small one. What's pressed is told to the page,
 * which decides what it opens; a page that keeps what's picked is told again when the map moves under it.
 */
export function NetworkMap({ compact = false, picked, onPick, onPickedMoved }: { compact?: boolean; picked?: string; onPick: (node: Node | undefined) => void; onPickedMoved?: (node: Node | undefined) => void }) {
  usePresence()
  useClock()
  const agents = useHub((s) => s.agents)
  const cards = useHub((s) => s.cards)
  const sets = useHub((s) => s.changeSets)
  const pulls = useHub((s) => s.pulls)
  const me = useHub((s) => s.me?.user.login)
  // Who's online and listening comes with presence, which changes with nothing else changing.
  const presence = useHub((s) => s.presence)
  const binderName = useBinderName()
  const still = useStill()
  const [canvas, size] = useSize<HTMLDivElement>()
  const [focus, setFocus] = useState<string>()

  // The hub's agents, and the MCP clients working cards beside them.
  const live = useMemo(() => [...agents.filter((a) => !a.revoked), ...clientsOf(cards)], [agents, cards])
  const pullCard = useMemo(() => new Map(pulls.filter((p) => p.cardId).map((p) => [p.id, p.cardId!])), [pulls])
  const { center, reach, nodes, edges } = useMemo(() => layout(size, live, cards, sets, pullCard, me, compact), [size, live, cards, sets, pullCard, me, presence, compact]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (picked) onPickedMoved?.(nodes.find((n) => n.id === picked)) }, [nodes]) // eslint-disable-line react-hooks/exhaustive-deps

  // What's lit: the node under the pointer or picked, and everything it touches.
  const lit = focus ?? picked
  const touching = useMemo(() => {
    if (!lit) return undefined
    const ids = new Set<string>([lit])
    for (const e of edges) if (e.ends.includes(lit)) e.ends.forEach((id) => ids.add(id))
    return ids
  }, [lit, edges])
  const online = live.filter((a) => isOnline(a) || (isModelAgent(a) && modelReady(a))).length
  const inFlight = cards.filter(inFlight_).length

  return (
    <div className={`network-canvas${compact ? ' compact' : ''}`} ref={canvas} onClick={(e) => { if (e.target === e.currentTarget) onPick(undefined) }} data-lit={touching ? '' : undefined}>
      <svg className="network-lines" width={size.w} height={size.h} viewBox={`0 0 ${size.w} ${size.h}`} aria-hidden="true">
        <defs>
          <radialGradient id={compact ? 'network-core-small' : 'network-core'} cx="50%" cy="50%" r="50%">
            <stop offset="0%" stopColor="var(--network-glow)" stopOpacity="0.55" />
            <stop offset="100%" stopColor="var(--network-glow)" stopOpacity="0" />
          </radialGradient>
        </defs>
        <ellipse cx={center.x} cy={center.y} rx={reach.x * 0.62} ry={reach.y * 0.62} fill={`url(#${compact ? 'network-core-small' : 'network-core'})`} />
        {[0.5, 0.86].map((f, i) => <ellipse key={i} className={`network-orbit orbit-${i + 1}`} cx={center.x} cy={center.y} rx={reach.x * f} ry={reach.y * f} />)}
        {edges.map((e) => {
          const d = curve(e)
          const on = !touching || (touching.has(e.ends[0]) && touching.has(e.ends[1]))
          if (e.quiet && (!touching || !on)) return null
          return (
            <g key={e.id} className={`network-edge tone-${e.tone}${e.dashed ? ' dashed' : ''}${on ? '' : ' dim'}`}>
              <motion.path id={`${compact ? 'small-' : ''}edge-${e.id}`} initial={false} animate={{ d }} transition={{ type: 'spring', stiffness: 70, damping: 18 }} />
              {!still && e.flow !== 'none' && (
                <>
                  {[0, 1, 2].map((k) => (
                    <circle key={k} r={e.tone === 'violet' ? 2.2 : 2.6} className="network-spark">
                      <animateMotion dur={`${e.tone === 'amber' ? 2.4 : 1.8}s`} begin={`${k * (e.tone === 'amber' ? 0.8 : 0.6)}s`} repeatCount="indefinite" keyPoints={e.flow === 'in' ? '1;0' : '0;1'} keyTimes="0;1" calcMode="linear" path={d} />
                    </circle>
                  ))}
                </>
              )}
            </g>
          )
        })}
      </svg>

      <div className="network-hub" style={{ left: center.x, top: center.y }}>
        <span className="network-hub-core"><Radio size={18} /></span>
        <b>{binderName || 'Hub'}</b>
        <em>{online} online · {inFlight} in flight</em>
      </div>

      <AnimatePresence>
        {nodes.map((node) => (
          <NetworkNode key={node.id} node={node} dim={!!touching && !touching.has(node.id)} picked={picked === node.id}
            onHover={(on) => setFocus(on ? node.id : undefined)} onPick={() => onPick(picked === node.id ? undefined : node)} />
        ))}
      </AnimatePresence>

      {!compact && <Legend />}
    </div>
  )
}
const inFlight_ = (c: Card) => inFlight(c)

export function Network() {
  usePresence()
  useClock()
  const agents = useHub((s) => s.agents)
  const cards = useHub((s) => s.cards)
  const environments = useHub((s) => s.environments)
  const [pickedNode, setPickedNode] = useState<Node>()
  const picked = pickedNode?.id

  // Escape puts down what was picked, unless something else open (a menu, a dialog) takes it first.
  useEffect(() => {
    if (!picked) return
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"], [role="menu"]')) setPickedNode(undefined)
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [picked])

  const live = useMemo(() => agents.filter((a) => !a.revoked), [agents])
  const counts = useMemo(() => {
    const by = (stage: Stage) => cards.filter((c) => c.stage === stage).length
    const day = Date.now() - 24 * 3600_000
    return {
      proposed: by('proposed'),
      ready: by('ready'),
      working: by('working'),
      blocked: by('blocked'),
      review: by('review'),
      done: cards.filter((c) => c.stage === 'live' && Date.parse(c.updatedAt) > day).length,
      deployed: environments.filter((e) => Date.parse(e.deployedAt) > day).length,
      asks: cards.filter((c) => c.needsYou || (c.permission && !c.permission.answer)).length,
      tokens: cards.reduce((n, c) => n + (c.tokens ?? 0), 0),
      cost: cards.reduce((n, c) => n + (c.cost ?? 0), 0),
    }
  }, [cards, environments])
  // Presence changes without the state changing, so it's counted on every draw.
  const online = live.filter((a) => isOnline(a) || (isModelAgent(a) && modelReady(a))).length

  if (!live.length) {
    return (
      <div className="page">
        <div className="page-column">
          <EmptyState icon={<Orbit size={20} />} title="No agents in the network yet" line="Add an agent on a machine with your code, and it shows here with the work it takes, live." action={<a className="button primary" href={href({ screen: 'agents' })}><Bot size={16} /> Add an agent</a>} />
        </div>
      </div>
    )
  }

  return (
    <div className="network">
      <div className="network-stage">
        <Pipeline counts={counts} />
        <NetworkMap picked={picked} onPick={setPickedNode} onPickedMoved={setPickedNode} />
      </div>
      <aside className="network-side" aria-label="The network">
        {pickedNode ? <Detail node={pickedNode} onClose={() => setPickedNode(undefined)} /> : <Stream cards={cards} agents={live} counts={{ ...counts, online }} />}
      </aside>
    </div>
  )
}

/** The work from a note to production, as counts with what flows between them. */
function Pipeline({ counts }: { counts: { proposed: number; ready: number; working: number; blocked: number; review: number; done: number; deployed: number } }) {
  const steps: { label: string; value: number; tone: Tone; to: string }[] = [
    { label: 'Proposed', value: counts.proposed, tone: 'amber', to: href({ screen: 'flow' }) },
    { label: 'Ready', value: counts.ready, tone: 'faint', to: href({ screen: 'flow' }) },
    { label: 'Building', value: counts.working, tone: 'blue', to: href({ screen: 'flow' }) },
    { label: 'Blocked', value: counts.blocked, tone: 'red', to: href({ screen: 'flow' }) },
    { label: 'In review', value: counts.review, tone: 'violet', to: href({ screen: 'changes', id: '' }) },
    { label: 'Done today', value: counts.done, tone: 'green', to: href({ screen: 'timeline' }) },
    { label: 'Deployed today', value: counts.deployed, tone: 'green', to: href({ screen: 'delivery' }) },
  ]
  return (
    <ol className="network-pipeline" aria-label="The work, from a note to production">
      {steps.map((s, i) => (
        <li key={s.label}>
          <a href={s.to} className={`pipe tone-${s.tone}${s.value ? '' : ' none'}`}>
            <b>{s.value}</b>
            <span>{s.label}</span>
          </a>
          {i < steps.length - 1 && <ArrowRight size={13} className="pipe-arrow" aria-hidden="true" />}
        </li>
      ))}
    </ol>
  )
}

function NetworkNode({ node, dim, picked, onHover, onPick }: { node: Node; dim: boolean; picked: boolean; onHover: (on: boolean) => void; onPick: () => void }) {
  const common = {
    className: `network-node node-${node.kind}${dim ? ' dim' : ''}${picked ? ' picked' : ''}`,
    initial: { opacity: 0, scale: 0.6, x: node.at.x, y: node.at.y },
    animate: { opacity: dim ? 0.28 : 1, scale: 1, x: node.at.x, y: node.at.y },
    exit: { opacity: 0, scale: 0.6 },
    transition: { type: 'spring' as const, stiffness: 70, damping: 18, opacity: { duration: 0.25 } },
    onMouseEnter: () => onHover(true),
    onMouseLeave: () => onHover(false),
    onFocus: () => onHover(true),
    onBlur: () => onHover(false),
    onClick: onPick,
  }
  if (node.kind === 'agent') {
    const working = node.tone === 'blue'
    return (
      <motion.button type="button" {...common} aria-label={`${node.agent.name}${isClient(node.id) ? `, @${node.agent.owner}’s MCP client` : ''}: ${node.status}`} aria-pressed={picked}>
        <span className={`node-ring tone-${node.tone}${working ? ' spinning' : ''}`}>
          {isClient(node.id) ? <span className="node-client" aria-hidden="true"><Plug size={18} /></span> : <AgentAvatar agent={node.agent} size={40} live={working} />}
        </span>
        <span className="node-label">
          <b>{node.agent.name}</b>
          <em className={`tone-${node.tone}`}>{short(node.status, 30)}</em>
        </span>
      </motion.button>
    )
  }
  if (node.kind === 'card') {
    const c = node.card
    const progress = c.stage === 'working' ? Math.max(0.04, Math.min(1, c.progress ?? 0)) : c.stage === 'review' || c.stage === 'live' ? 1 : 0
    const r = 15
    const around = 2 * Math.PI * r
    return (
      <motion.button type="button" {...common} className={`${common.className} tone-${node.tone}${node.queued ? ' queued' : ''}`} aria-label={`${number(c)} ${c.title}: ${c.needsYou ? 'asks you' : stageWord[c.stage]}`} aria-pressed={picked}>
        <span className="card-dot">
          <svg className="dot-ring" width="36" height="36" viewBox="0 0 36 36" aria-hidden="true">
            <circle cx="18" cy="18" r={r} className="dot-track" />
            {progress > 0 && <motion.circle cx="18" cy="18" r={r} className="dot-fill" strokeDasharray={around} initial={false} animate={{ strokeDashoffset: around * (1 - progress) }} transition={{ duration: 0.8, ease: 'easeOut' }} transform="rotate(-90 18 18)" />}
          </svg>
          {c.needsYou ? <CircleAlert size={14} /> : c.stage === 'review' ? <GitPullRequestArrow size={13} /> : <i />}
        </span>
        {!node.queued && <span className="node-label card-label"><b>{short(c.title, 28)}</b><em>{number(c)}{c.stage === 'working' && c.doing ? ` · ${short(c.doing, 22)}` : c.needsYou ? ' · asks you' : ` · ${stageWord[c.stage]}`}</em></span>}
      </motion.button>
    )
  }
  if (node.kind === 'set') {
    return (
      <motion.button type="button" {...common} aria-label={`Change set #${node.set.number}: ${node.set.title}`} aria-pressed={picked}>
        <span className="set-chip"><GitPullRequestArrow size={13} /> CS-{node.set.number}</span>
        <span className="node-label"><em>{node.cards.length} cards ship together</em></span>
      </motion.button>
    )
  }
  return (
    <motion.button type="button" {...common} aria-label={`${node.login}${node.you ? ' (you)' : ''}${node.waits ? `: ${node.waits} waiting on you` : ''}`} aria-pressed={picked}>
      <span className={`node-ring person${node.waits ? ' tone-amber asking' : ''}`}><PersonAvatar id={node.login} size={34} /></span>
      <span className="node-label"><b>{node.you ? 'You' : node.login}</b>{node.waits > 0 && <em className="tone-amber">{node.waits} waiting</em>}</span>
    </motion.button>
  )
}

function Legend() {
  const items: [Tone, string][] = [['blue', 'Building'], ['amber', 'Asks a person'], ['violet', 'Ships together'], ['green', 'Ready / done'], ['faint', 'Queued or idle']]
  return (
    <ul className="network-legend" aria-label="What the colours mean">
      {items.map(([tone, label]) => <li key={label}><i className={`tone-${tone}`} />{label}</li>)}
    </ul>
  )
}

/** The latest of what happened across the network, newest first, each said once. */
function Stream({ cards, agents, counts }: { cards: Card[]; agents: Agent[]; counts: { online: number; asks: number; tokens: number; cost: number; working: number } }) {
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents])
  const lines = useMemo(() => {
    const all: { card: Card; a: Activity }[] = []
    for (const card of cards) for (const a of card.activity ?? []) if (['claimed', 'said', 'question', 'answer', 'comment', 'pr', 'completed', 'merged', 'deployed', 'progress'].includes(a.kind)) all.push({ card, a })
    return all.sort((x, y) => y.a.at.localeCompare(x.a.at)).slice(0, 14)
  }, [cards])
  return (
    <div className="network-stream">
      <div className="network-stats">
        <Stat value={counts.online} label="agents online" />
        <Stat value={counts.working} label="building now" tone="blue" />
        <Stat value={counts.asks} label="ask you" tone={counts.asks ? 'amber' : undefined} />
        <Stat value={counts.tokens >= 1000 ? `${Math.round(counts.tokens / 1000)}k` : counts.tokens} label={`tokens${counts.cost ? ` · ≈ $${counts.cost.toFixed(2)}` : ''}`} />
      </div>
      <h2 className="network-side-title"><span className="live-dot" /> Live across the network</h2>
      <ol className="stream-lines">
        <AnimatePresence initial={false}>
          {lines.map(({ card, a }) => {
            const agent = byId.get(a.by)
            const who = agent?.name ?? a.by
            const text = afterName(who, a.text)
            return (
              <motion.li key={`${card.id}-${a.at}-${a.kind}`} layout initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.3 }}>
                <span className="stream-who">{agent ? <AgentAvatar agent={agent} size={22} /> : <PersonAvatar id={a.by} size={22} />}</span>
                <span className="stream-text">
                  <b>{who}</b> <span className={a.kind === 'question' && waiting(card, a) ? 'tone-amber' : undefined}>{short(text, 120)}</span>
                  <a href={href({ screen: 'work', id: card.id })}>{card.title}</a>
                </span>
                <time dateTime={a.at}>{ago(a.at)}</time>
              </motion.li>
            )
          })}
        </AnimatePresence>
      </ol>
    </div>
  )
}

/** A question still waiting: the card asks, and this is the last question on it. An answered one reads as any other line. */
function waiting(card: Card, a: Activity) {
  if (!card.needsYou) return false
  const last = card.activity.filter((x) => x.kind === 'question').at(-1)
  return last?.at === a.at
}

function Stat({ value, label, tone }: { value: ReactNode; label: string; tone?: Tone }) {
  return <div className={`network-stat${tone ? ` tone-${tone}` : ''}`}><b>{value}</b><span>{label}</span></div>
}

function Detail({ node, onClose }: { node: Node; onClose: () => void }) {
  const close = <button type="button" className="icon-button" onClick={onClose} aria-label="Close"><X size={15} /></button>
  if (node.kind === 'agent' && isClient(node.id)) {
    const a = node.agent
    return (
      <div className="network-detail">
        <header><span className="node-client detail-client" aria-hidden="true"><Plug size={18} /></span><div><h2>{a.name}</h2><p className={`tone-${node.tone}`}>{node.status}</p></div>{close}</header>
        <dl>
          <div><dt>Through</dt><dd>@{a.owner}’s MCP client</dd></div>
          <div><dt>Works as</dt><dd>@{a.owner}</dd></div>
        </dl>
        <h3>Holding</h3>
        <ul className="detail-cards">
          {node.cards.map((c) => (
            <li key={c.id}><a href={href({ screen: 'work', id: c.id })}><i className={`tone-${cardTone(c)}`} /><span>{c.title}</span><em>{c.needsYou ? 'asks you' : stageWord[c.stage]}</em></a></li>
          ))}
        </ul>
        <p className="detail-brief">A terminal or editor connected to the hub as @{a.owner} took {node.cards.length === 1 ? 'this card' : 'these cards'} itself. It shows here for as long as it holds one.</p>
      </div>
    )
  }
  if (node.kind === 'agent') {
    const a = node.agent
    return (
      <div className="network-detail">
        <header><AgentAvatar agent={a} size={36} /><div><h2>{a.name}</h2><p className={`tone-${node.tone}`}>{node.status}</p></div>{close}</header>
        <dl>
          <div><dt>Runs on</dt><dd>{a.runsOn ?? 'Its own machine'}</dd></div>
          <div><dt>Repos</dt>{a.repos.length ? <dd className="mono">{a.repos.join(', ')}</dd> : <dd>Any repo</dd>}</div>
          <div><dt>Owner</dt><dd>@{a.owner}</dd></div>
          {a.lastSeen && <div><dt>Last heard</dt><dd>{ago(a.lastSeen)}</dd></div>}
        </dl>
        <h3>Last twelve hours</h3>
        <div className="detail-pulse"><AgentPulse agentId={a.id} width={264} height={36} /></div>
        <h3>Holding</h3>
        {node.cards.length ? (
          <ul className="detail-cards">
            {node.cards.map((c) => (
              <li key={c.id}><a href={href({ screen: 'work', id: c.id })}><i className={`tone-${cardTone(c)}`} /><span>{c.title}</span><em>{c.needsYou ? 'asks you' : stageWord[c.stage]}</em></a></li>
            ))}
          </ul>
        ) : <p className="faint">Nothing right now: it takes the next card it can.</p>}
        <Lately agentId={a.id} />
        <div className="detail-actions">
          <a className="button" href={href({ screen: 'agents' })}><Bot size={15} /> Agent settings</a>
        </div>
      </div>
    )
  }
  if (node.kind === 'card') {
    const c = node.card
    return (
      <div className="network-detail">
        <header><span className={`detail-dot tone-${node.tone}`} /><div><h2>{c.title}</h2><p>{number(c)} · {c.needsYou ? 'Asks you' : stageWord[c.stage]}</p></div>{close}</header>
        {c.needsYou && <p className="detail-ask"><Hand size={14} /> {c.needsYou}</p>}
        {c.stage === 'working' && c.doing && <p className="detail-doing">{c.doing}{typeof c.progress === 'number' && <span> · {Math.round(c.progress * 100)}%</span>}</p>}
        {c.brief && <p className="detail-brief">{short(c.brief, 260)}</p>}
        <div className="detail-actions">
          <button type="button" className="button primary" onClick={() => go({ screen: 'work', id: c.id })}>{c.needsYou ? 'Answer it' : 'Open the card'}</button>
        </div>
      </div>
    )
  }
  if (node.kind === 'set') {
    return (
      <div className="network-detail">
        <header><span className="detail-dot tone-violet" /><div><h2>Change set #{node.set.number}</h2><p>{node.set.title}</p></div>{close}</header>
        <p className="detail-brief">{node.cards.length} cards from different agents, approved with one decision and merged in order.</p>
        <div className="detail-actions"><button type="button" className="button primary" onClick={() => go({ screen: 'changes', id: node.set.id })}>Open the change set</button></div>
      </div>
    )
  }
  return (
    <div className="network-detail">
      <header><PersonAvatar id={node.login} size={36} /><div><h2>{node.you ? 'You' : node.login}</h2><p>@{node.login}</p></div>{close}</header>
      <p className="detail-brief">{node.waits ? `${node.waits} ${node.waits === 1 ? 'thing waits' : 'things wait'} on you from the agents.` : 'Nothing waits on them right now.'}</p>
      {node.you && <div className="detail-actions"><a className="button primary" href={href({ screen: 'home' })}>See what waits on you</a></div>}
    </div>
  )
}

/** What an agent said lately, newest first, each with the card it was on. */
function Lately({ agentId }: { agentId: string }) {
  const cards = useHub((state) => state.cards)
  const name = useHub((state) => state.agents.find((a) => a.id === agentId)?.name ?? '')
  // Under its own name already: "Codex took it" reads "Took it".
  const own = (text: string) => { const rest = afterName(name, text); return rest === text ? text : rest.charAt(0).toUpperCase() + rest.slice(1) }
  const lines = useMemo(() => {
    const all: { card: Card; a: Activity }[] = []
    for (const card of cards) for (const a of card.activity) if (a.by === agentId && (a.kind === 'said' || a.kind === 'question' || a.kind === 'completed' || a.kind === 'claimed')) all.push({ card, a })
    return all.sort((x, y) => y.a.at.localeCompare(x.a.at)).slice(0, 4)
  }, [cards, agentId])
  if (!lines.length) return null
  return (
    <>
      <h3>Lately</h3>
      <ol className="detail-lately">
        {lines.map(({ card, a }) => (
          <li key={`${card.id}-${a.at}`}>
            <p className={a.kind === 'question' && waiting(card, a) ? 'tone-amber' : undefined}>{short(own(a.text), 140)}</p>
            <span><a href={href({ screen: 'work', id: card.id })}>{short(card.title, 40)}</a> · <time dateTime={a.at}>{ago(a.at)}</time></span>
          </li>
        ))}
      </ol>
    </>
  )
}
