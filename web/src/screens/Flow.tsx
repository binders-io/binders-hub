import { Component, memo, useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from 'react'
import { LayoutGroup, motion, AnimatePresence, rootProjectionNode } from 'motion/react'
import { ArrowUpRight, Bot, Check, ChevronDown, ChevronRight, Eye, EyeOff, GitPullRequest, ListFilter, MessageCircleQuestion, OctagonAlert, Plug, Plus, Sparkles, X } from 'lucide-react'
import { stages, type Agent, type Card, type Proposal, type Stage } from '../data/model'
import { asksOf, cardNumber, mayTake, meantForNow, shownStage, workModeOf } from '../../../shared/work.ts'
import { nameFor, sameList, sameValues, useActions, useClock, useHub, type State } from '../data/store'
import { preloadOn } from '../components/preload'
import { forAttention, type Waiting } from '../../../shared/waiting.ts'
import { useWaiting } from '../data/notify'
import { useFirst } from '../data/first'
import { heard } from '../data/sync'
import { AgentAvatar, CheckGlyph, Progress, RepoTag, Who, afterName, ago, clip, checksSummary, codeRepo, stageTone, stoppedBlock, stoppedWords } from '../components/bits'
import { useMayChangeBinder } from './settings/access'
import { DebriefButton } from '../components/Debrief'
import { CardMenu, cardMenuItems } from '../components/CardMenu'
import { BoardFilters, type AgentOnBoard } from '../components/BoardFilters'
import { keptFilter, noFilter, readFilter, searchFits, searchWords, type BoardFilter } from '../components/boardFilter'
import { openMenu, openMenuUnder, type MenuItem } from '../components/ContextMenu'
import { attempt, toast } from '../components/Toast'
import { WaitingItems } from '../components/Waiting'
import { whatWaits } from '../components/waitingWords'
import { Dialog, Skeleton } from '../kit'
import { useUI } from '../ui'
import { go, href } from '../route'

const spring = { type: 'spring', stiffness: 380, damping: 34 } as const
const noProposals: Proposal[] = []
const noItems: ProposalItem[] = []

/** What Distill proposed, as the board shows it: one proposal, or a note's proposals together as the parts of its one card. */
type ProposalItem = { kind: 'one'; proposal: Proposal } | { kind: 'note'; noteId: string; proposals: Proposal[] }
/** Done shows what finished in the last month: a board that keeps everything ever finished only grows. */
const doneShownMs = 30 * 24 * 3600_000
const doneCutoff = () => Date.now() - doneShownMs
const filterKey = 'binders-board-filter'
const sameLogin = (a?: string, b?: string) => !!a && !!b && a.toLowerCase() === b.toLowerCase()

/** Everything on its way from a note to production, one column per stage, with what's happening beside it. */
/**
 * Coming to the board and leaving it, its cards don't measure themselves. Arriving, motion measured every card and
 * activity row as it was drawn, one at a time (137 on a busy board, a tenth of a second on a slow laptop), for nothing:
 * a card measures itself when it's about to move. Leaving, a card's shared layoutId has it measure itself as it goes,
 * and the LayoutGroup has every other card do it too, one layout of the page each, 131 on a busy board and most of the
 * work of opening a card from it. Layout animations wait for the next frame, when the board is drawn or has gone.
 * (React runs the board's own effects after its cards' as it comes, and its cleanup before theirs as it goes.)
 */
function useQuietComingAndGoing() {
  useLayoutEffect(() => {
    const quiet = () => {
      const root = rootProjectionNode.current
      if (!root) return
      root.blockUpdate()
      requestAnimationFrame(() => root.unblockUpdate())
    }
    quiet()
    return quiet
  }, [])
}

/**
 * A change to which cards the board shows, drawn at once. Otherwise every card on the board measures itself before and
 * after, to glide to where it lands: on a busy board a quarter of a second each time a filter is pressed, for cards that
 * mostly come and go. A card moving column, or an agent's card coming in, still glides.
 *
 * The board follows the filters a moment behind (see Flow), so the gliding stays off until it has caught up: `quietly`
 * makes the change, `QuietCommit` keeps it off for the commit that draws the board as chosen (motion lifts it after any
 * commit, and the chip's own comes first), and `caughtUp` is called once that's drawn.
 */
function useQuietly() {
  const waiting = useRef<number>(undefined)
  const lift = useCallback(() => {
    if (waiting.current === undefined) return
    window.clearTimeout(waiting.current)
    waiting.current = undefined
    const root = rootProjectionNode.current
    if (root) requestAnimationFrame(() => root.unblockUpdate())
  }, [])
  const quietly = useCallback((change: () => void) => {
    const root = rootProjectionNode.current
    if (root && waiting.current === undefined) {
      root.blockUpdate()
      // A choice that was already made draws nothing, so nothing would say the board has caught up.
      waiting.current = window.setTimeout(lift, 1000)
    }
    change()
  }, [lift])
  const pending = useCallback(() => waiting.current !== undefined, [])
  return { quietly, caughtUp: lift, pending }
}

/**
 * Drawn just before the columns, so React asks it before them, in the same commit: when that commit changes what the
 * board shows, it turns motion's gliding off again for it.
 */
class QuietCommit extends Component<{ view: string; pending: () => boolean }> {
  getSnapshotBeforeUpdate(before: Readonly<{ view: string }>) {
    if (before.view !== this.props.view && this.props.pending()) rootProjectionNode.current?.blockUpdate()
    return null
  }
  componentDidUpdate() {}
  render() { return null }
}

export function Flow() {
  useQuietComingAndGoing()
  const { quietly, caughtUp, pending } = useQuietly()
  const allCards = useHub((state) => state.cards)
  const allProposals = useHub((state) => state.proposals)
  const agents = useHub((state) => state.agents)
  const noBinders = useHub((state) => !state.binders.length)
  // A reader sees the whole board and changes none of it: no New spec, no dragging, no Accept or Dismiss.
  const may = useMayChangeBinder()
  // Until the hub has answered once, an empty column means nothing has arrived yet.
  const loaded = useHub((state) => heard(state.sync))
  const me = useHub((state) => state.me?.user.login)
  const { binder, newSpec } = useUI()
  const [feedOpen, setFeedOpen] = useState(false)
  const [waitingOpen, setWaitingOpen] = useState(false)
  const [viewOpen, setViewOpen] = useState(false)
  // What Distill proposed can be set aside to see the rest of the board. It's still waiting on you, so everything that
  // counts what's waiting (Home, the nav, the notes list) goes on counting it. This browser remembers.
  const [showDistilled, setShowDistilled] = useState(() => {
    try { return window.localStorage.getItem('binders-show-distilled') !== '0' } catch { return true }
  })
  const chooseDistilled = (next: boolean) => {
    quietly(() => setShowDistilled(next))
    try { window.localStorage.setItem('binders-show-distilled', next ? '1' : '0') } catch { /* only a convenience */ }
  }
  // Dragging a card to another column moves it there; agents take cards themselves, so "working" isn't a drop. Which
  // card is only asked during the drag, so it's kept where changing it draws nothing.
  const dragging = useRef<string>(undefined)
  const [dropOn, setDropOn] = useState<Stage>()
  // The board can be narrowed: to what's mine, to some agents' cards, and by a search. This browser remembers who, and
  // not what was searched for.
  const [filter, setFilter] = useState(() => {
    try { return readFilter(window.localStorage.getItem(filterKey)) } catch { return noFilter }
  })
  const chooseFilter = (next: BoardFilter) => {
    quietly(() => setFilter(next))
    try {
      const kept = keptFilter(next)
      if (kept) window.localStorage.setItem(filterKey, kept)
      else window.localStorage.removeItem(filterKey)
    } catch { /* only a convenience */ }
  }
  const [search, setSearch] = useState('')
  const chooseSearch = (next: string) => quietly(() => setSearch(next))
  const [olderShown, setOlderShown] = useState(false)
  const toggleOlder = useCallback(() => quietly(() => setOlderShown((now) => !now)), [quietly])
  // The board follows the filters a moment behind them: a press draws the chip pressed at once, and the board after it,
  // which on a busy binder takes a few frames and would otherwise hold the press up until it's done.
  const boardFilter = useDeferredValue(filter)
  const boardSearch = useDeferredValue(search)
  const boardDistilled = useDeferredValue(showDistilled)
  const boardOlder = useDeferredValue(olderShown)
  const behind = boardFilter !== filter || boardSearch !== search || boardDistilled !== showDistilled || boardOlder !== olderShown
  useLayoutEffect(() => { if (!behind) caughtUp() })
  const cards = useMemo(() => allCards.filter((c) => binder === 'all' || c.binderId === binder), [allCards, binder])
  // A card's parts are in it, not in the columns: by the card they're part of (one that's gone leaves them on their own).
  const partsOf = useMemo(() => {
    const ids = new Set(cards.map((c) => c.id))
    const parts = new Map<string, Card[]>()
    for (const c of cards) if (c.parent && ids.has(c.parent)) parts.set(c.parent, [...(parts.get(c.parent) ?? []), c])
    return parts
  }, [cards])
  const mineAgents = useMemo(() => new Set(agents.filter((a) => sameLogin(a.owner, me)).map((a) => a.id)), [agents, me])
  // The agents the board can be narrowed to: those with cards on it now (a card's parts count for it), and proposals.
  // Not one that was removed, nor one whose cards have all gone, or are older than Done shows.
  const agentsOnBoard = useMemo((): AgentOnBoard[] => {
    const cutoff = doneCutoff()
    const parted = new Set([...partsOf.values()].flat().map((c) => c.id))
    const counts = new Map<string, number>()
    const count = (ids: (string | undefined)[]) => { for (const id of new Set(ids)) if (id) counts.set(id, (counts.get(id) ?? 0) + 1) }
    for (const c of cards) {
      if (parted.has(c.id)) continue
      const parts = partsOf.get(c.id) ?? []
      if (!boardOlder && shownStage(c, parts) === 'live' && Date.parse(c.updatedAt) < cutoff) continue
      count([c, ...parts].flatMap((x) => [x.agentId, x.meantFor]))
    }
    for (const p of allProposals) if (p.state === 'new' && (binder === 'all' || p.binderId === binder)) count([p.by, p.meantFor])
    return agents.filter((a) => !a.revoked && counts.has(a.id))
      .map((agent) => ({ agent, cards: counts.get(agent.id) ?? 0, yours: mineAgents.has(agent.id) }))
      .sort((a, b) => b.cards - a.cards || a.agent.name.localeCompare(b.agent.name))
  }, [agents, cards, partsOf, allProposals, binder, boardOlder, mineAgents])
  // A choice that has nothing behind it any more (an agent whose cards are all gone) isn't applied.
  const onBoard = useMemo(() => new Set(agentsOnBoard.map(({ agent }) => agent.id)), [agentsOnBoard])
  // What the filters show as chosen, and what the board is narrowed to (the same, once it has caught up).
  const active = useMemo(() => ({ mine: filter.mine && !!me, agents: filter.agents.filter((id) => onBoard.has(id)) }), [filter, me, onBoard])
  const narrowed = useMemo(() => ({ mine: boardFilter.mine && !!me, agents: boardFilter.agents.filter((id) => onBoard.has(id)) }), [boardFilter, me, onBoard])
  const words = useMemo(() => searchWords(boardSearch), [boardSearch])
  const view = `${narrowed.mine}|${narrowed.agents.join(',')}|${words.join(' ')}`
  // Mine: cards I made, and what an agent I own holds or is meant for. An agent's: what it holds or is meant for. A card
  // with parts shows when one of them is; and when its title, number or one of its parts' is what's searched for.
  const shownCards = useMemo(() => {
    const chosen = new Set(narrowed.agents)
    const fitsWho = (c: Card) => (!narrowed.mine || sameLogin(c.createdBy, me) || mineAgents.has(c.agentId ?? '') || mineAgents.has(c.meantFor ?? ''))
      && (!chosen.size || chosen.has(c.agentId ?? '') || chosen.has(c.meantFor ?? ''))
    const fitsWords = (c: Card) => searchFits(words, c)
    const parted = new Set([...partsOf.values()].flat().map((c) => c.id))
    return cards.filter((c) => {
      if (parted.has(c.id)) return false
      const parts = partsOf.get(c.id) ?? []
      return (fitsWho(c) || parts.some(fitsWho)) && (fitsWords(c) || parts.some(fitsWords))
    })
  }, [cards, partsOf, narrowed, words, me, mineAgents])
  // A proposal is mine when I or an agent of mine made it, or it's meant for one; an agent's when it made it or it's for it.
  const proposals = useMemo(() => {
    const chosen = new Set(narrowed.agents)
    return allProposals.filter((p) => p.state === 'new' && (binder === 'all' || p.binderId === binder)
      && (!narrowed.mine || sameLogin(p.by, me) || mineAgents.has(p.by) || mineAgents.has(p.meantFor ?? ''))
      && (!chosen.size || chosen.has(p.by) || chosen.has(p.meantFor ?? ''))
      && searchFits(words, p))
  }, [allProposals, binder, narrowed, words, me, mineAgents])
  // A note that's one card shows what was proposed from it as one item, the parts of that card.
  const notes = useHub((state) => state.notes)
  const noteWork = useHub((state) => state.noteWork)
  const folderRules = useHub((state) => state.folderRules)
  const folders = useHub((state) => state.folders)
  const proposalItems = useMemo((): ProposalItem[] => {
    if (!boardDistilled) return noItems
    const ways = { noteWork, folderRules, folders }
    const byNote = new Map<string, Proposal[]>()
    for (const p of proposals) byNote.set(p.noteId, [...(byNote.get(p.noteId) ?? []), p])
    const items: ProposalItem[] = []
    for (const [noteId, list] of byNote) {
      const note = notes.find((n) => n.id === noteId)
      if (list.length > 1 && (!note || workModeOf(ways, note) === 'one-card')) items.push({ kind: 'note', noteId, proposals: list })
      else items.push(...list.map((proposal): ProposalItem => ({ kind: 'one', proposal })))
    }
    return items
  }, [proposals, boardDistilled, notes, noteWork, folderRules, folders])
  const shownProposals = boardDistilled ? proposals : noProposals
  const columns = useMemo(() => {
    const cutoff = doneCutoff()
    return stages.map((stage) => {
      // Newest first; but a card being built keeps its place from when its agent took it, so the column doesn't reshuffle with every step an agent takes.
      const order = stage.id === 'working' ? takenAt : (c: Card) => c.updatedAt
      const all = shownCards.filter((c) => shownStage(c, partsOf.get(c.id) ?? []) === stage.id).sort((a, b) => order(b).localeCompare(order(a)))
      if (stage.id !== 'live') return { stage, cards: all, older: 0 }
      // A time that can't be read counts as recent: better one too many than one lost.
      const recent = all.filter((c) => !(Date.parse(c.updatedAt) < cutoff))
      return { stage, cards: boardOlder ? all : recent, older: all.length - recent.length }
    })
  }, [shownCards, partsOf, boardOlder])
  // What waits on you, as Home lists it: one slim line over the board, and the list itself a press away.
  const attention = forAttention(useWaiting(binder))
  const board = useRef<HTMLDivElement>(null)
  const stageCounts = useMemo(() => columns.map(({ stage, cards: here }) => here.length + (stage.id === 'proposed' ? proposalItems.length : 0)), [columns, proposalItems])
  const filtering = cards.length > 0 || allProposals.length > 0
  const nameOf = (id: string) => agentsOnBoard.find(({ agent }) => agent.id === id)?.agent.name ?? 'An agent'
  const anyActive = active.mine || active.agents.length > 0
  // Narrowed to nothing: one line says so, where every column would only say Nothing here.
  const nothingFits = (!!words.length || narrowed.mine || narrowed.agents.length > 0) && !shownCards.length && !proposals.length
  const onlyAgent = !active.mine && active.agents.length === 1 ? active.agents[0] : undefined
  const activeName = !anyActive ? 'Everyone' : active.mine && !active.agents.length ? 'Mine' : onlyAgent ? nameOf(onlyAgent) : 'Some agents'

  // Over the board, the activity panel closes on Escape, as anything else laid over it does.
  useEffect(() => {
    if (!feedOpen) return
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[role="dialog"], [role="menu"]')) setFeedOpen(false)
    }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [feedOpen])

  // A phone has no room for a chip each: the same choices in a menu, the one shown ticked.
  const viewItems = (): MenuItem[] => {
    const tick = (on: boolean) => (on ? <Check size={14} /> : <span className="menu-tick-space" />)
    return [
      { label: 'Everyone', icon: tick(!anyActive), onSelect: () => chooseFilter(noFilter) },
      ...(me ? [{ label: 'Mine', icon: tick(active.mine && !active.agents.length), onSelect: () => chooseFilter({ mine: true, agents: [] }) }] : []),
      ...agentsOnBoard.map(({ agent }) => ({ label: agent.name, icon: tick(onlyAgent === agent.id), onSelect: () => chooseFilter({ mine: false, agents: [agent.id] }) })),
    ]
  }

  return (
    <div className={`flow${feedOpen ? ' feed-open' : ''}`}>
      <div className="flow-main">
        <div className="board-bar">
          <div className="board-tools">
            {filtering && (
              <>
                <BoardFilters search={search} onSearch={chooseSearch} filter={active} onFilter={chooseFilter} agents={agentsOnBoard} me={!!me} />
                <button type="button" className={`button small board-view${anyActive ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={viewOpen} aria-label={`Show only: ${activeName}`} onClick={(event) => { if (openMenuUnder(event, viewItems(), { onClose: () => setViewOpen(false) })) setViewOpen(true) }}>
                  <ListFilter size={14} aria-hidden="true" /><span>{activeName}</span><ChevronDown size={14} aria-hidden="true" />
                </button>
              </>
            )}
            {attention.length > 0 && <WaitingStrip rows={attention} onOpen={() => setWaitingOpen(true)} />}
            <div className="board-tools-end">
              {proposals.length > 0 && (
                <button type="button" className="button quiet small distilled-toggle" onClick={() => chooseDistilled(!showDistilled)}>
                  {showDistilled ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}{showDistilled ? 'Hide proposed' : `Show ${proposals.length} proposed`}
                </button>
              )}
              <button type="button" className="button quiet small feed-toggle" onClick={() => setFeedOpen(!feedOpen)} aria-expanded={feedOpen} aria-controls="board-feed">
                <span className="live-dot" aria-hidden="true" />{feedOpen ? 'Hide activity' : 'Activity'}
              </button>
              {/* Work comes onto the board from specs: the board's own way in is a new one. */}
              {may && newSpec && <button type="button" className="button primary board-new" onClick={() => newSpec()} disabled={noBinders}><Plus size={16} aria-hidden="true" /><span>New spec</span></button>}
            </div>
          </div>
        </div>

        {nothingFits && (
          <p className="board-none" role="status">
            No cards match these filters.
            <button type="button" className="text-button" onClick={() => { chooseSearch(''); chooseFilter(noFilter) }}>Clear filters</button>
          </p>
        )}
        <StageSwitch counts={stageCounts} board={board} />

        <LayoutGroup>
          <div className="columns" ref={board}>
            <QuietCommit view={`${view}|${boardDistilled}|${boardOlder}`} pending={pending} />
            {columns.map(({ stage, cards: here, older }) => (
              <Column key={stage.id} view={`${view}|${boardDistilled}`} stage={stage} cards={here} proposals={stage.id === 'proposed' ? proposalItems : noItems} hidden={stage.id === 'proposed' ? proposals.length - shownProposals.length : 0} explain={loaded && !filtering} older={older} olderShown={boardOlder} toggleOlder={toggleOlder} agents={agents} loaded={loaded} drop={dropOn === stage.id} dragging={dragging} setDropOn={setDropOn} />
            ))}
          </div>
        </LayoutGroup>
      </div>

      <Feed cards={cards} agents={agents} close={() => setFeedOpen(false)} />

      <AnimatePresence>
        {waitingOpen && <WaitingDialog key="waiting" rows={attention} onClose={() => setWaitingOpen(false)} />}
      </AnimatePresence>
    </div>
  )
}

/**
 * What waits on you, in one line over the board: how many, and what they are. Pressing it opens the list, which is the
 * same as Home's, each row going where Home sends it.
 */
function WaitingStrip({ rows, onOpen }: { rows: Waiting[]; onOpen: () => void }) {
  // One thing waiting says which; several say what kinds.
  const what = rows.length === 1 ? `${whatWaits(rows)} · ${rows[0].title}` : whatWaits(rows)
  return (
    <button type="button" className="waiting-strip" aria-haspopup="dialog" onClick={onOpen}>
      <span className="waiting-strip-mark" aria-hidden="true" />
      <b>{rows.length} waiting on you</b>
      <span className="waiting-strip-what">{what}</span>
      <ChevronRight size={16} className="waiting-strip-go" aria-hidden="true" />
    </button>
  )
}

/** The list the strip opens: a dialog on a wide window, a sheet on a phone, with the Brain's drafts where it has them. */
function WaitingDialog({ rows, onClose }: { rows: Waiting[]; onClose: () => void }) {
  const first = useFirst(rows)
  const binders = useHub((state) => state.binders, sameList)
  const { binder } = useUI()
  return (
    <Dialog title="Waiting on you" onClose={onClose}>
      <div className="board-waiting">
        <WaitingItems rows={rows} first={first} binders={binder === 'all' && binders.length > 1 ? binders : []} />
      </div>
    </Dialog>
  )
}

const shortTitles: Partial<Record<Stage, string>> = { proposed: 'New', working: 'Working', review: 'Review' }

/** Where a phone's board opens: the first of these with anything in it, what waits on you first. */
const openFirst: Stage[] = ['proposed', 'blocked', 'review', 'working', 'ready', 'live']

/**
 * A phone's board is a column a screen: this switch says what's in each stage and goes to it, and follows the board as
 * it's swiped. Hidden wider up, where every column shows.
 */
function StageSwitch({ counts, board }: { counts: number[]; board: RefObject<HTMLDivElement | null> }) {
  const [at, setAt] = useState(0)

  useEffect(() => {
    const columns = board.current
    if (!columns) return
    const moved = () => {
      const [first, second] = columns.children as unknown as HTMLElement[]
      setAt(Math.round(columns.scrollLeft / ((second?.offsetLeft ?? 0) - (first?.offsetLeft ?? 0) || 1)))
    }
    columns.addEventListener('scroll', moved, { passive: true })
    return () => columns.removeEventListener('scroll', moved)
  }, [board])

  // The board's columns scroll, and nothing round them: scrollIntoView would move the page too, off its edge.
  const go = (index: number, now = false) => {
    const columns = board.current
    const column = columns?.children[index] as HTMLElement | undefined
    const first = columns?.children[0] as HTMLElement | undefined
    if (!columns || !column || !first) return
    const calm = now || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const left = column.offsetLeft - first.offsetLeft
    if (typeof columns.scrollTo === 'function') columns.scrollTo({ left, behavior: calm ? 'auto' : 'smooth' })
    else columns.scrollLeft = left
  }

  // Once, when the cards are in: open on a column with something in it, rather than an empty first one. Only where this
  // switch shows, a phone's, where a column is a screen.
  const opened = useRef(false)
  const total = counts.reduce((n, c) => n + c, 0)
  useEffect(() => {
    if (opened.current || !total || !board.current) return
    const nav = document.querySelector('.stage-chips')
    if (!nav || getComputedStyle(nav).display === 'none') return
    opened.current = true
    if (counts[0]) return
    const first = openFirst.map((id) => stages.findIndex((s) => s.id === id)).find((index) => index >= 0 && counts[index] > 0)
    if (first !== undefined && first > 0) go(first, true)
  }, [total]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <nav className="stage-chips" aria-label="Stages">
      {stages.map((stage, index) => (
        <button key={stage.id} type="button" aria-current={index === at ? 'true' : undefined} onClick={() => go(index)}>
          <span className="stage-chip-name">{shortTitles[stage.id] ?? stage.title}</span><span className="num"><i className={`dot ${stageTone[stage.id]}`} aria-hidden="true" />{counts[index]}</span>
        </button>
      ))}
    </nav>
  )
}

interface ColumnProps {
  stage: (typeof stages)[number]
  cards: Card[]
  proposals: ProposalItem[]
  /**
   * Which of them the board shows (its filter, and whether what's proposed is), so a change to it draws the proposals
   * at once: narrowed to one agent they're cards of their own, and together, grouped by note, and each that went would
   * take its time going, then send every card under it gliding up.
   */
  view: string
  /** How many proposals are set aside, for saying why an empty column is empty. */
  hidden: number
  /** The board has nothing at all yet: each column says what comes into it, in place of Nothing here. */
  explain: boolean
  /** Done only: how many finished before the last month. */
  older: number
  olderShown: boolean
  toggleOlder: () => void
  agents: Agent[]
  /** The hub has answered: an empty column is empty, not still on its way. */
  loaded: boolean
  drop: boolean
  dragging: RefObject<string | undefined>
  setDropOn: Dispatch<SetStateAction<Stage | undefined>>
}

/**
 * One stage: drawn again when its cards change or a drag comes over it, not for what happens in the others. Its lists
 * are filtered afresh on every change to the board, so they're compared card by card.
 */
const Column = memo(function Column({ stage, cards, proposals, view, hidden, explain, older, olderShown, toggleOlder, agents, loaded, drop, dragging, setDropOn }: ColumnProps) {
  const store = useActions()
  const may = useMayChangeBinder()
  const { newSpec } = useUI()
  const count = cards.length + proposals.length
  // The newest cards first, a page at a time: a column of hundreds is drawn as it's scrolled, so a busy binder's board
  // opens and moves as quickly as a new one's.
  const [shown, setShown] = useState(cardsPerPage)
  const drawn = cards.length > shown ? cards.slice(0, shown) : cards
  const more = useCallback(() => setShown((n) => n + cardsPerPage), [])
  // The cards it has when the board opens are drawn where they are; only a card that comes in while it's watched
  // grows in. Every card growing in at once kept a busy board changing for half a second after it was drawn.
  const [known, setKnown] = useState<ReadonlySet<string>>()
  if (!known && loaded) setKnown(new Set(cards.map((c) => c.id)))
  // Only a card an agent holds, blocked, can go back to working.
  const pausedHere = (id: string) => store.current().cards.some((c) => c.id === id && c.stage === 'blocked' && !!c.agentId)
  // A drop can't ask first like the buttons do, so one that takes a card from its agent says so after.
  const dropCard = (id: string) => {
    const state = store.current()
    const card = state.cards.find((c) => c.id === id)
    const held = !!card && (card.stage === 'working' || card.stage === 'blocked') && !!card.agentId
    store.moveCard(id, stage.id)
    if (held && stage.id === 'ready') toast(`Took it from ${state.agents.find((a) => a.id === card?.agentId)?.name ?? 'the agent'} and stopped its run.`)
  }
  const hint = `column-hint-${stage.id}`
  return (
    <section className={`column ${stage.id}${drop ? ' drop' : ''}`} aria-label={stage.title} aria-describedby={hint}
      onDragOver={(e) => { if (may && dragging.current && (stage.id !== 'working' || pausedHere(dragging.current))) { e.preventDefault(); setDropOn(stage.id) } }}
      onDragLeave={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDropOn(undefined) }}
      onDrop={(e) => { e.preventDefault(); setDropOn(undefined); if (may && dragging.current) dropCard(dragging.current); dragging.current = undefined }}>
      {/* Its name and count; what the stage means is a hover away, and read out with it. */}
      <header title={stage.hint}>
        <i className={`dot ${stageTone[stage.id]}`} aria-hidden="true" />
        <h2>{stage.title}</h2>
        <span className="num">{count}</span>
      </header>
      <p className="sr-only" id={hint}>{stage.hint}</p>
      <div className="column-cards">
        {stage.id === 'proposed' && (
          <AnimatePresence initial={false} key={view}>
            {proposals.map((item) => {
              if (item.kind === 'note') return <ProposalGroup key={`note-${item.noteId}`} noteId={item.noteId} proposals={item.proposals} />
              const p = item.proposal
              return <ProposalCard key={p.id} proposal={p} agent={agents.find((a) => a.id === p.meantFor)} />
            })}
          </AnimatePresence>
        )}
        {drawn.map((card) => (
          <div key={card.id} className="card-drag" draggable={may} onDragStart={(e) => { e.dataTransfer.setData('text/binders-card', card.id); e.dataTransfer.effectAllowed = 'move'; dragging.current = card.id }} onDragEnd={() => { dragging.current = undefined; setDropOn(undefined) }}>
            <CardView card={card} stage={stage.id} appear={!!known && !known.has(card.id)} />
          </div>
        ))}
        {count === 0 && (!loaded
          ? (
            <div className="column-loading" role="status">
              <span className="sr-only">Loading…</span>
              <span className="card-skeleton" aria-hidden="true"><Skeleton width="40%" height={10} /><Skeleton lines={2} height={12} /></span>
              <span className="card-skeleton" aria-hidden="true"><Skeleton width="30%" height={10} /><Skeleton width="80%" height={12} /></span>
            </div>
          )
          : explain
            ? (
              // A new board: what each stage is for, and the way in where work starts.
              <div className="column-empty column-explain">
                <span>{stage.hint}.</span>
                {stage.id === 'proposed' && may && newSpec && <button type="button" className="button small" onClick={() => newSpec()}><Plus size={14} aria-hidden="true" />Write a spec</button>}
              </div>
            )
            : <div className="column-empty">{hidden ? `${hidden} proposed hidden` : 'Nothing here'}</div>)}
        {cards.length > shown && <MoreCards left={cards.length - shown} onMore={more} />}
        {older > 0 && (
          <div className="column-more">
            <button type="button" className="text-button" onClick={toggleOlder}>{olderShown ? 'Hide older' : 'Show older'}</button>
            <span className="faint num">{older} from before the last 30 days</span>
          </div>
        )}
      </div>
    </section>
  )
}, (before, after) => (Object.keys(after) as (keyof ColumnProps)[]).every((key) => (key === 'cards' || key === 'proposals' || key === 'agents' ? sameList(before[key] as unknown[], after[key] as unknown[]) : before[key] === after[key])))

/** When its agent took a card: the last time it was claimed, or when it was made. */
const takenAt = (card: Card) => card.activity.findLast((a) => a.kind === 'claimed')?.at ?? card.createdAt

/**
 * How many of a column's cards are drawn at first, and how many more each time it's scrolled near its end: a column
 * shows about six, so sixteen reach past its bottom, and the next page is drawn before it's scrolled into sight.
 */
const cardsPerPage = 16

/** The end of what a column has drawn: the next page comes as it's scrolled into sight, or when it's pressed. */
function MoreCards({ left, onMore }: { left: number; onMore: () => void }) {
  const ref = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    const element = ref.current
    if (!element || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) onMore() }, { root: element.closest('.column-cards'), rootMargin: '0px 0px 600px 0px' })
    observer.observe(element)
    return () => observer.disconnect()
  }, [onMore, left])
  return (
    <div className="column-more">
      <button ref={ref} type="button" className="text-button" onClick={onMore}>Show more</button>
      <span className="faint num">{left} more</span>
    </div>
  )
}

const sizeNames: Record<Proposal['size'], string> = { S: 'Small', M: 'Medium', L: 'Large' }

/**
 * What an agent suggested from a note. Its title opens it in place to read what it says and the words it came from;
 * it's accepted into Ready, where an agent takes it at once, or taken in Proposed first, to fix its words, or dismissed.
 */
function ProposalCard({ proposal: p, agent }: { proposal: Proposal; agent?: Agent }) {
  const store = useActions()
  const may = useMayChangeBinder()
  const { openItem, binder: inBinder } = useUI()
  // Which binder it's in says something only on a board of them all.
  const everyBinder = inBinder === 'all'
  const binder = useHub((state) => state.binders.find((b) => b.id === p.binderId)?.name)
  const note = useHub((state) => state.notes.find((n) => n.id === p.noteId))
  const [open, setOpen] = useState(false)
  const [working, setWorking] = useState(false)
  const accept = async () => {
    const made = await attempt(() => store.acceptProposal(p.id))
    if (made) toast('On the board, in Ready.', made.id ? { action: { label: 'Open', run: () => openItem(made.id) } } : {})
  }
  const dismiss = () => {
    store.dismissProposal(p.id)
    toast('Dismissed.', { action: { label: 'Undo', run: () => store.restoreProposal(p.id) } })
  }
  const editFirst = async () => {
    setWorking(true)
    const made = await attempt(() => store.editFirst(p.id))
    setWorking(false)
    if (made) openItem(made.id)
  }
  return (
    <motion.div layout layoutDependency={p.state} className="card proposal" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.15 } }} transition={spring}>
      <div className="card-top">
        <span className="card-facts">
          <span className="proposal-from"><Sparkles size={12} aria-hidden="true" />From a note</span>
          {binder && everyBinder && <span>{binder}</span>}
        </span>
        {agent && <span className="proposal-for" title={`Meant for ${agent.name}`}><AgentAvatar agent={agent} size={18} /></span>}
        {may && <button type="button" className="card-dismiss" aria-label="Dismiss" title="Dismiss" onClick={dismiss}><X size={14} /></button>}
      </div>
      <h3>
        <button type="button" className="proposal-open" aria-expanded={open} aria-controls={`proposal-${p.id}`} onClick={() => setOpen(!open)}>
          <span>{p.title}</span>
          <ChevronDown size={14} aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : 'none' }} />
        </button>
      </h3>
      {open && (
        <dl className="proposal-body" id={`proposal-${p.id}`}>
          <dt>Brief</dt>
          <dd>{p.brief || 'No brief.'}</dd>
          {p.doneWhen && <><dt>Done when</dt><dd>{p.doneWhen}</dd></>}
          <dt>Size</dt>
          <dd>{sizeNames[p.size]}</dd>
          {agent && <><dt>For</dt><dd>{agent.name}</dd></>}
          {p.quote && <><dt>From the note</dt><dd><q>{p.quote}</q></dd></>}
          {note && <dd><a className="link-row" href={href({ screen: 'notes', id: note.id })}>{note.title} <ArrowUpRight size={12} aria-hidden="true" /></a></dd>}
        </dl>
      )}
      {may && (
        <div className="proposal-actions">
          <button type="button" className="button small primary" onClick={() => void accept()}>Accept</button>
          <button type="button" className="button small" disabled={working} onClick={() => void editFirst()} title="Put it on the board in Proposed, where no agent takes it, and open it to change its words">Edit first</button>
        </div>
      )}
    </motion.div>
  )
}

/**
 * What Distill proposed from a note that's one card: one item, the parts of that card. Its title opens the parts in place;
 * accepted, it's the note's card with them as its parts, worked together; dismissed, they all go.
 */
function ProposalGroup({ noteId, proposals }: { noteId: string; proposals: Proposal[] }) {
  const store = useActions()
  const may = useMayChangeBinder()
  const { openItem } = useUI()
  const note = useHub((state) => state.notes.find((n) => n.id === noteId))
  const agents = useHub((state) => state.agents)
  const [open, setOpen] = useState(false)
  const accept = async () => {
    const made = await attempt(() => store.acceptReading(noteId, proposals.map((p) => p.id)))
    const cards = made?.filter((c) => !c.parent).length ?? 0
    if (made?.[0]) toast(cards > 1 ? `On the board as ${cards} cards.` : 'On the board as one card, with its parts.', { action: { label: 'Open', run: () => openItem(made[0].id) } })
  }
  const dismiss = () => {
    for (const p of proposals) store.dismissProposal(p.id)
    toast('Dismissed.', { action: { label: 'Undo', run: () => { for (const p of proposals) store.restoreProposal(p.id) } } })
  }
  return (
    <motion.div layout layoutDependency={proposals.length} className="card proposal proposal-group" initial={{ opacity: 0, scale: 0.96 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.15 } }} transition={spring}>
      <div className="card-top">
        <span className="card-facts">
          <span className="proposal-from"><Sparkles size={12} aria-hidden="true" />From a note</span>
          <span className="num">{proposals.length} parts</span>
        </span>
        {may && <button type="button" className="card-dismiss" aria-label="Dismiss all" title="Dismiss all" onClick={dismiss}><X size={14} /></button>}
      </div>
      <h3>
        <button type="button" className="proposal-open" aria-expanded={open} aria-controls={`proposal-note-${noteId}`} onClick={() => setOpen(!open)}>
          <span>{note?.title ?? 'A note'}</span>
          <ChevronDown size={14} aria-hidden="true" style={{ transform: open ? 'rotate(180deg)' : 'none' }} />
        </button>
      </h3>
      {open && (
        <ol className="proposal-parts" id={`proposal-note-${noteId}`}>
          {proposals.map((p) => {
            const agent = agents.find((a) => a.id === p.meantFor)
            return <li key={p.id}><span>{p.title}</span><span className="size">{p.size}</span>{agent && <AgentAvatar agent={agent} size={16} />}</li>
          })}
        </ol>
      )}
      {may && (
        <div className="proposal-actions">
          <button type="button" className="button small primary" onClick={() => void accept()}>Accept as one card</button>
          <a className="button small" href={href({ screen: 'notes', id: noteId })}>Open the note</a>
        </div>
      )}
    </motion.div>
  )
}

/** A card's parts, in it on the board: each one's stage, title, what it's doing and who has it. Read, not pressed: the card opens to them. */
function CardParts({ parts }: { parts: Card[] }) {
  const agents = useHub((state) => state.agents)
  return (
    <ol className="card-parts" aria-label="Its parts">
      {parts.map((p) => {
        const agent = agents.find((a) => a.id === (p.agentId ?? p.meantFor))
        const asks = asksOf(p)
        return (
          <li key={p.id} className={`card-part ${p.stage}${asks ? ' asks' : ''}`}>
            <i className={`dot ${stageTone[p.stage]}`} aria-hidden="true" />
            <span className="card-part-title">{p.title}</span>
            <span className="sr-only">{stages.find((s) => s.id === p.stage)?.title}</span>
            {agent && <AgentAvatar agent={agent} size={14} live={p.stage === 'working'} />}
          </li>
        )
      })}
    </ol>
  )
}

/** What's been happening: every card's activity, newest first. Beside the board on a wide window, over it on the rest. */
const Feed = memo(function Feed({ cards, agents, close }: { cards: Card[]; agents: Agent[]; close: () => void }) {
  useClock()
  const loaded = useHub((state) => heard(state.sync))
  const feed = useMemo(() => cards
    .flatMap((card) => card.activity.filter((a) => a.kind !== 'step' && a.kind !== 'ran').map((a) => ({ ...a, card })))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, 40), [cards])
  return (
    <aside className="feed" id="board-feed" aria-label="Activity">
      <header>
        <h2>Activity</h2>
        <span className="live-dot" aria-hidden="true" />
        <button type="button" className="icon-button feed-close" aria-label="Close activity" onClick={close}><X size={16} /></button>
      </header>
      <ol>
        <AnimatePresence initial={false}>
          {feed.map((event, index) => (
            <motion.li key={`${event.card.id}-${event.at}-${event.text}`} layout layoutDependency={index} initial={{ opacity: 0, x: 12 }} animate={{ opacity: 1, x: 0 }} transition={spring} className={`feed-row ${event.kind === 'question' ? 'ship' : ''}`}>
              <Who id={event.by} size={22} />
              <p>
                <b>{nameFor({ agents }, event.by)}</b> {clip(afterName(nameFor({ agents }, event.by), event.text), 120)}
                <button type="button" className="feed-card" onClick={() => go({ screen: 'work', id: event.card.id })}>{event.card.title}</button>
              </p>
              <time className="num">{ago(event.at)}</time>
            </motion.li>
          ))}
        </AnimatePresence>
        {!feed.length && <li className="feed-empty">{loaded ? 'Nothing yet. Cards show what agents do here as they do it.' : 'Loading…'}</li>}
      </ol>
    </aside>
  )
})

/** What a card shows from elsewhere in the state: it draws again when one of these changes, or the card itself does. */
function cardFacts(state: State, card: Card) {
  const pull = state.pulls.find((p) => p.id === card.prId)
  return {
    agent: state.agents.find((a) => a.id === (card.agentId ?? meantForNow(state, card))),
    pull,
    set: pull && state.changeSets.find((c) => c.prIds.includes(pull.id)),
    binder: state.binders.find((b) => b.id === card.binderId),
    noteTitle: state.notes.find((n) => n.id === card.noteId)?.title,
    // Ready and nobody's: whether any agent may take it at all, by its binders and repos.
    untakeable: card.stage === 'ready' && !card.agentId && !state.agents.some((a) => !a.revoked && mayTake(state, a, card)),
  }
}

/**
 * A card on the board: one quiet line of facts, its title, a line for what's happening when something is, and a foot
 * with who has it and its pull request. What it waits for is in its colour and its line, so it shows across the room.
 */
const CardView = memo(function CardView({ card, stage, appear }: { card: Card; stage: Stage; appear: boolean }) {
  const store = useActions()
  const { openItem, splitCard } = useUI()
  const may = useMayChangeBinder()
  const split = splitCard && may ? () => splitCard(card.id) : undefined
  const select = useCallback((state: State) => cardFacts(state, card), [card])
  const { agent, pull, set, binder, noteTitle, untakeable } = useHub(select, sameValues)
  const selectParts = useCallback((state: State) => state.cards.filter((c) => c.parent === card.id), [card.id])
  const parts = useHub(selectParts, sameList)
  const partsDone = parts.filter((p) => p.stage === 'live' || p.stage === 'review').length
  const asks = asksOf(card)
  const code = codeRepo(card, pull?.repo, binder?.repo)
  const checks = pull && checksSummary(pull.checks)

  return (
    // The whole card opens it for a pointer, and its title's button for a keyboard or a screen reader: a button can't hold the card's others.
    // Its older activity, when the state left some out, is asked for as it's about to be opened (components/preload.ts).
    // Measured for a layout animation only when it moves column or starts or stops asking: every card on the board is
    // measured each time, so measuring as its agent's steps came in kept a busy board's main thread full.
    <motion.article layout layoutId={card.id} layoutDependency={`${stage}|${asks ? 'asks' : ''}`} className={`card ${stage}${asks ? ' asks' : ''}${card.stopped || stoppedBlock(card) ? ' stopped' : ''}`} {...preloadOn(() => store.histories.preload(card))} onClick={() => openItem(card.id)} onContextMenu={(e) => openMenu(e, cardMenuItems(card, store, openItem, split, may))} transition={spring} initial={appear ? { opacity: 0, scale: 0.96 } : false} animate={{ opacity: 1, scale: 1 }}>
      <div className="card-top">
        <span className="card-facts">
          <span className="mono" title={card.jira ? `Its Jira issue: ${card.jira.key}` : card.issue ? `Its issue: #${card.issue.number} in ${card.issue.repo}` : undefined}>{cardNumber(card) ?? binder?.name}</span>
          {code && <RepoTag repo={code} title={pull ? `Its pull request is in ${code}` : `The binder’s repo: ${code}`} />}
          {set && !card.jira && <span className="set-tag" title={`In change set #${set.number}`}>CS-{set.number}</span>}
        </span>
        <CardMenu card={card} open={openItem} split={split} />
      </div>
      <h3><button type="button" className="card-open"><span>{card.title}</span></button></h3>
      {card.stopped
        ? <p className="card-stopped" title={`${stoppedWords(card.stopped.times)}: ${card.stopped.why}`}><OctagonAlert size={12} aria-hidden="true" /><span>{stoppedWords(card.stopped.times)}: {card.stopped.why}</span></p>
        // Its long question says what to do, which its page does; the board says who it's waiting on, which isn't an agent.
        : stoppedBlock(card) ? <p className="card-stopped"><OctagonAlert size={12} aria-hidden="true" /><span>Stopped twice</span></p>
        : asks && <p className="card-asks"><MessageCircleQuestion size={12} aria-hidden="true" /><span>Asks: {asks}</span></p>}
      {card.stopped && !stoppedBlock(card) && asks && <p className="card-asks"><MessageCircleQuestion size={12} aria-hidden="true" /><span>Asks: {asks}</span></p>}
      {stage === 'working' && card.progress !== undefined && !parts.length && (
        <div className="card-work">
          <Progress value={card.progress} />
          <span className="doing">{card.doing ?? 'Working'}</span>
        </div>
      )}
      {parts.length > 0 && <CardParts parts={parts} />}
      <div className="card-foot">
        <span className="card-who">
          {parts.length
            ? <span className="parts-done num" title={card.sharedTree ? 'Its parts work in one shared tree' : undefined}>{partsDone} of {parts.length} parts done{card.sharedTree ? ', one tree' : ''}</span>
            : card.heldBy || card.meantForName
            ? <span className="unclaimed client" title={card.heldBy ? `@${card.heldBy.login}’s MCP client has it` : 'Meant for an MCP client, by the name it goes by'}><Plug size={12} aria-hidden="true" /> {card.heldBy?.as ?? card.meantForName}</span>
            : agent
            ? <AgentAvatar agent={agent} size={20} live={stage === 'working'} />
            : stage === 'ready' && !untakeable
            // Where an agent's picture goes once one takes it: an empty place for one, the words on a hover.
            ? <span className="unclaimed any" title="Any agent free can take it"><Bot size={12} aria-hidden="true" /><span className="sr-only">Any agent</span></span>
            : <span className={untakeable ? 'unclaimed none' : 'unclaimed'} title={untakeable ? 'No agent works in this binder and its repo: set an agent’s binders and repos on the Agents page, or mean this card for one.' : undefined}>{stage === 'ready' ? 'No agent can take it' : ''}</span>}
        </span>
        <span className="card-links">
          {(pull || stage === 'working' || stage === 'review') && <DebriefButton card={card} inline />}
          {pull && checks ? (
            <span className={`pr-mini ${checks.state}`} title={`Pull request #${pull.number}: ${checks.text}`}>
              <GitPullRequest size={12} aria-hidden="true" />
              <span className="mono">#{pull.number}</span>
              <CheckGlyph state={checks.state} size={12} />
              <span className="sr-only">{checks.text}</span>
            </span>
          ) : stage !== 'working' && stage !== 'review' && noteTitle ? (
            <span className="from-note" title={`From the note ${noteTitle}`}>{noteTitle}</span>
          ) : null}
        </span>
      </div>
    </motion.article>
  )
})
