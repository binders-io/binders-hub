import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from 'react'
import { AnimatePresence } from 'motion/react'
import { ArrowUp, ArrowUpRight, Bot, Brain, Check, ChevronDown, Eye, FileText, Hand, LoaderCircle, MessageSquarePlus, Network, ScrollText, SquareKanban, Zap, type LucideIcon } from 'lucide-react'
import { call } from '../data/api'
import type { KeptTurn } from '../data/brain'
import { useActions, useHub } from '../data/store'
import { useMayChangeBinder } from './settings/access'
import { attempt } from '../components/Toast'
import { ConfirmButton } from '../components/ConfirmButton'
import { citeMark, Rendered } from '../components/Rendered'
import { onTouch, usePhone } from '../components/bits'
import { newSpec } from '../data/specs'
import { SettingsLink } from '../components/SettingsLink'
import { useKeyboardRoom } from '../components/useKeyboardRoom'
import { Rail } from '../brain/rail/Rail'
import { useNeedsYou } from '../brain/rail/useNeedsYou'
import { space } from '../data/space'
import { go } from '../route'
import { useUI } from '../ui'
import { readView, viewOffers } from '../../../shared/view.ts'

// The Brain: where the hub's questions and its doings meet. Ask it about this binder's notes and cards, or every
// binder you're in, and it answers with the notes and cards the answer rests on numbered under it, and from how the work
// stands now. Without a model on the hub, the passages that match best. Home's question line and ⌘K's "Ask the Brain"
// row bring a question here. Asked to do something, it says what that would do, in the hub's own words, and does it only
// when you say so here. An answer can become a note or a card, and can carry a view (a picture of how things fit
// together) drawn under its words. Every question asked stays above the box with its answer, oldest first, and a question
// is asked with the last few before it, so a follow-up means what it follows. The hub keeps the conversation for the
// person, in this Binder, so it's here again on another device and after a reload; "New conversation" starts afresh.
// Beside the conversation, on a wide screen, is the rail called Now: what needs you, and what the agents are doing.
// On a narrow screen the two take turns, behind a switch at the top.

/** Below this width the conversation and the rail can't sit side by side: one shows at a time. */
export const narrowQuery = '(max-width: 1099px)'

/** Whether the window is too narrow for two columns: a phone, or anything under the width the rail needs. */
function useNarrow() {
  const phone = usePhone()
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowQuery).matches)
  useEffect(() => {
    const media = window.matchMedia(narrowQuery)
    const change = () => setNarrow(media.matches)
    media.addEventListener('change', change)
    return () => media.removeEventListener('change', change)
  }, [])
  return phone || narrow
}

/** What an answer draws under its words. It's loaded when the first one is shown: most answers have none. */
const BrainView = lazy(() => import('../brain/view/BrainView'))

/** What a person can start with, before anything is asked: one of each kind of answer it gives. */
const starters: { text: string; icon: LucideIcon }[] = [
  { text: 'What needs me?', icon: Hand },
  { text: 'What are my agents working on?', icon: Bot },
  { text: 'What’s in review?', icon: Eye },
  { text: 'Draw how the open work fits together', icon: Network },
]

interface Source {
  n: number
  binder: string
  binderName: string
  kind: 'note' | 'card'
  id: string
  title: string
  context?: string
  text: string
  url: string
}

interface Result {
  answer?: { text: string; parts: { text: string; sources: number[] }[] }
  sources: Source[]
  model?: string
  searchedBy: 'words' | 'words and meaning'
  problem?: string
  proposal?: Proposal
  /** What it went and looked at on the way to the answer, when its model works in steps. */
  looked?: { what: string }[]
  /** What to draw under the words, as the hub gave it: BrainView reads it, and draws nothing it can't make sense of. */
  view?: unknown
}

/** Something it would do, once you say so. */
interface Proposal {
  id: string
  what: string
  button: string
}

interface Turn {
  id: number
  question: string
  result: Result
  everywhere: boolean
}

/** The last question from ⌘K or Home this tab asked: this screen goes away and comes back, and asks each only once. */
let lastAsked = 0
/** The model the conversation is asked of, while the page is open: '' for the hub's own. */
let askModel = ''

/** How many questions, with their answers, go along with a new one: the hub takes the last six. */
const taken = 6
/** The most of any one question or answer that goes along. */
const cutAt = 1200

/** A source's address as this tab opens it: in place when it's in this binder, else the hub's address for it. */
function linkOf(source: Source) {
  try {
    const url = new URL(source.url)
    // The first Binder's address is the hub's bare one, and it's in place at its own too.
    if (url.origin === window.location.origin && (url.pathname === window.location.pathname || source.binder === space)) return url.hash
  } catch {
    // Not a full address: as it is.
  }
  return source.url
}

/** The answer as one piece of Markdown, each stretch's citations at its end, before any space that ends it. */
const answerMarkdown = (parts: { text: string; sources: number[] }[]) =>
  parts.map((part) => part.text.replace(/\s*$/, (space) => `${part.sources.map(citeMark).join('')}${space}`)).join('')

/** A note or card with the passages of it that were found: a source often has two, and is one row. */
function bySource(sources: Source[]) {
  const rows = new Map<string, { first: Source; passages: Source[] }>()
  for (const source of sources) {
    const key = `${source.binder}:${source.kind}:${source.id}`
    const row = rows.get(key)
    if (row) row.passages.push(source)
    else rows.set(key, { first: source, passages: [source] })
  }
  return [...rows.values()]
}

/** The answer as plain words, with no citation marks, for a note or a card's brief. */
const answerText = (parts: { text: string; sources: number[] }[]) => parts.map((part) => part.text).join('').trim()

/** The conversation so far, as the hub takes it with a new question: what was asked and what was answered, the latest few. */
const earlier = (list: KeptTurn<Result>[]) => list.slice(-taken).flatMap((t) => [
  { role: 'user', text: t.question.slice(0, cutAt) },
  ...(t.result.answer ? [{ role: 'assistant', text: answerText(t.result.answer.parts).slice(0, cutAt) }] : []),
])

/** A source as a link in a note: a note of the same binder by its title, as notes link to each other; anything else by its address. */
function sourceLink(source: Source, binder: string) {
  if (source.kind === 'note' && source.binder === binder && !/[[\]|#^\n]/.test(source.title)) return `[[${source.title}]]`
  return `[${source.title.replace(/[[\]\n]/g, '')}](${linkOf(source)})`
}

/** What "Save as a note" writes: the question as its title, the answer, then each source it rests on as a link. */
function noteText(turn: Turn, binder: string) {
  const links = bySource(turn.result.sources).map(({ first }) => `- ${sourceLink(first, binder)}`)
  return `# ${turn.question.replace(/\s+/g, ' ').trim()}\n\n${answerText(turn.result.answer?.parts ?? [])}\n${links.length ? `\n## Sources\n\n${links.join('\n')}\n` : ''}`
}

/** Long enough that a passage shows its start, with the rest a tap away. */
const longPassage = 320

function Passage({ turn, source, opened, onToggle }: { turn: number; source: Source; opened: boolean; onToggle: () => void }) {
  const long = source.text.length > longPassage
  return (
    <div id={`ask-source-${turn}-${source.n}`} className={`ask-passage${long && !opened ? ' clipped' : ''}`}>
      <Rendered text={source.text} compact />
      {long && (
        <button type="button" className="ask-more" aria-expanded={opened} onClick={onToggle}>
          <ChevronDown size={13} style={{ transform: opened ? 'rotate(180deg)' : undefined }} /> {opened ? 'Show less' : 'Show all of it'}
        </button>
      )}
    </div>
  )
}

function Proposed({ proposal }: { proposal: Proposal }) {
  const [busy, setBusy] = useState(false)
  const [said, setSaid] = useState<string>()
  const answer = async (go: boolean) => {
    setBusy(true)
    const done = await attempt(() => call<{ said: string }>('POST', '/api/brain/do', { id: proposal.id, go }))
    setBusy(false)
    if (done) setSaid(done.said)
  }
  // Drawn as a view's offer is: one card, what it would do, and its two buttons with the main one last.
  return (
    <section className={`ask-do view-offer${said ? ' answered' : ''}`} aria-label={proposal.button}>
      <div className="view-offer-head">
        <span className="view-offer-icon" aria-hidden="true"><Zap size={15} /></span>
        <p className="view-offer-what">{proposal.what}</p>
      </div>
      {said ? (
        <p className="view-offer-did ask-did" role="status"><Check size={14} aria-hidden="true" /> {said}</p>
      ) : (
        <div className="view-offer-foot">
          <span className="view-offer-note">Nothing changes until you press.</span>
          <div className="view-offer-buttons ask-do-buttons">
            <button type="button" className="button" disabled={busy} onClick={() => void answer(false)}>Not now</button>
            <button type="button" className="button primary" disabled={busy} onClick={() => void answer(true)}>{busy ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null} {proposal.button}</button>
          </div>
        </div>
      )}
    </section>
  )
}

/** One question and what came of it: its answer with the citations in place, what to do with it, and the sources. */
function Answer({ turn, onNote, onSpec, onAsk, mayKeep }: { turn: Turn; onNote: (turn: Turn) => void; onSpec: (turn: Turn) => void; onAsk: (question: string) => void; mayKeep: boolean }) {
  // Keeping an answer as a note or a card writes to the Binder: a reader reads it, and asks again.
  const may = useMayChangeBinder()
  const { result } = turn
  const [shown, setShown] = useState<number>()
  const [opened, setOpened] = useState<Set<number>>(new Set())
  const titles = useMemo(() => new Map(result.sources.map((s) => [s.n, s.title])), [result])
  const rows = useMemo(() => bySource(result.sources), [result])
  // What an answer rests on is listed under it; what was found and not used folds away, a press from being read. With
  // no answer, the passages are the answer, and all of them show.
  const cited = useMemo(() => new Set(result.answer?.parts.flatMap((part) => part.sources) ?? []), [result])
  const used = result.answer ? rows.filter((row) => row.passages.some((p) => cited.has(p.n))) : rows
  const unused = result.answer ? rows.filter((row) => !row.passages.some((p) => cited.has(p.n))) : []

  /** To a source in the list, in place: the screen's address stays, so the answer does too. */
  const toSource = (n: number) => {
    setShown(n)
    setOpened((was) => new Set(was).add(n))
    document.getElementById(`ask-source-${turn.id}-${n}`)?.scrollIntoView?.({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' })
  }

  const list = (some: typeof rows) => (
    <ol className="ask-sources">
      {some.map(({ first, passages }) => (
        <li key={`${first.binder}:${first.kind}:${first.id}`} className={passages.some((p) => p.n === shown) ? 'shown' : undefined}>
          <div className="ask-source-head">
            <span className="ask-ns num">{passages.map((p) => <span key={p.n} className="ask-n">{p.n}</span>)}</span>
            {first.kind === 'note' ? <FileText size={14} aria-hidden="true" /> : <SquareKanban size={14} aria-hidden="true" />}
            <a className="ask-source-title" href={linkOf(first)}>
              {first.title}
              {!linkOf(first).startsWith('#') && <ArrowUpRight size={12} />}
            </a>
          </div>
          {(first.context || turn.everywhere) && <p className="ask-source-where faint">{first.context ?? first.binderName}</p>}
          {passages.map((p) => (
            <Passage key={p.n} turn={turn.id} source={p} opened={opened.has(p.n)} onToggle={() => setOpened((was) => {
              const next = new Set(was)
              if (!next.delete(p.n)) next.add(p.n)
              return next
            })} />
          ))}
        </li>
      ))}
    </ol>
  )

  // What it offers to do is in its view, each offer a button with the things it's about: then the words are shown too,
  // and the view under them. A hub that gave one offer and no view of it is shown the old way, the offer alone.
  const offers = useMemo(() => {
    const read = result.view != null ? readView(result.view) : undefined
    return read ? viewOffers(read) : []
  }, [result])
  const offerAlone = !!result.proposal && !offers.length
  // When the words are an offer's own, its card says them: once is enough.
  const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
  const saidByOffer = !!result.answer && offers.some((offer) => flat(offer.what) === flat(answerText(result.answer!.parts)))
  // Its view, if the hub gave it one, drawn under the words. Asking from it sends that question as the next one.
  const drawn = result.view != null ? <Suspense fallback={null}><BrainView view={result.view} onAsk={onAsk} /></Suspense> : null

  return (
    <section id={`ask-turn-${turn.id}`} className="ask-result">
      <h2 className="ask-question">{turn.question}</h2>
      {offerAlone ? (
        <>
          <Proposed key={result.proposal!.id} proposal={result.proposal!} />
          {drawn}
        </>
      ) : result.answer ? (
        <>
          {!saidByOffer && (
            <Rendered
              className="ask-answer"
              text={answerMarkdown(result.answer.parts)}
              cite={(n) => <button type="button" className="ask-cite" title={titles.get(n)} onClick={() => toSource(n)} aria-label={`Source ${n}${titles.get(n) ? `: ${titles.get(n)}` : ''}`}>{n}</button>}
            />
          )}
          {drawn}
        </>
      ) : (
        <p className="setup-note">
          {!result.sources.length ? 'Nothing in your binders matches that.' : result.problem ? `No answer: ${result.problem} The passages that match best are below.` : <>The hub has no model to answer with yet, so here are the passages that match best. An admin can set one up in <SettingsLink section="brain" />.</>}
        </p>
      )}
      {!offerAlone && used.length > 0 && (
        <div className="ask-sources-block">
          <h3 className="ask-sources-title">Sources</h3>
          {list(used)}
        </div>
      )}
      {!offerAlone && (!!result.looked?.length || unused.length > 0) && (
        <div className="ask-reads">
          {!!result.looked?.length && (
            <details className="ask-read ask-looked">
              <summary>Looked at <span className="num">{result.looked.length}</span></summary>
              <ul>
                {result.looked.map((one, i) => <li key={i}>{one.what}</li>)}
              </ul>
            </details>
          )}
          {unused.length > 0 && (
            <details className="ask-read">
              <summary>Also read <span className="num">{unused.length}</span></summary>
              {list(unused)}
            </details>
          )}
        </div>
      )}
      <div className="ask-foot-line">
        {!offerAlone && result.answer && may && (
          <div className="ask-keep">
            <button type="button" className="button small quiet" disabled={!mayKeep} onClick={() => onNote(turn)}><FileText size={14} /> Save as a note</button>
            <button type="button" className="button small quiet" disabled={!mayKeep} onClick={() => onSpec(turn)}><ScrollText size={14} /> Start a spec</button>
          </div>
        )}
        <p className="ask-how"><Brain size={12} aria-hidden="true" /> Found by {result.searchedBy}{result.model ? `, answered by ${result.model}` : ''}.</p>
      </div>
    </section>
  )
}

export function BrainScreen({ asked: fromPalette }: { asked?: { question: string; at: number } }) {
  const phone = usePhone()
  const narrow = useNarrow()
  const store = useActions()
  const binders = useHub((state) => state.binders)
  const { binder } = useUI()
  const fresh = fromPalette && lastAsked !== fromPalette.at
  const [question, setQuestion] = useState(fresh ? fromPalette.question : '')
  // Who answers, the models it may ask and the conversation so far: the store's, kept for the visit (data/brain.ts), so
  // the screen is drawn with what was known and asks again.
  const kept = store.brain
  const conversation = useSyncExternalStore(kept.conversation.subscribe, kept.conversation.get) as KeptTurn<Result>[] | undefined
  const turns = useMemo(() => (conversation ?? []).map((t, i): Turn => ({ id: i + 1, question: t.question, result: t.result, everywhere: t.everywhere })), [conversation])
  const [everywhere, setEverywhere] = useState(() => conversation?.at(-1)?.everywhere ?? false)
  // The model this conversation is asked of: the hub's, or any chat model the Binder may use, chosen here.
  const [model, setModel] = useState(askModel)
  const catalogue = useSyncExternalStore(kept.models.subscribe, kept.models.get)
  const chatModels = useMemo(() => (catalogue ?? []).filter((m) => !m.hidden && m.jobs.includes('chat')), [catalogue])
  // Who answers: one of this person's own agents, on their machine, or the hub's model. Theirs to choose, kept by the
  // hub under their name. A hub from before this has none of it, and the menu is the models alone, as it was.
  const mine = useSyncExternalStore(kept.mine.subscribe, kept.mine.get)
  // Until the hub has said who answers, the picker's place is kept, so the box doesn't move when it comes: on a phone
  // the picker has a row of its own. One that couldn't be asked gives the place back.
  const [unheard, setUnheard] = useState(() => kept.mine.get() === undefined)
  useEffect(() => {
    void kept.models.ask()
    void kept.mine.ask().then(() => setUnheard(false))
  }, [kept])
  const answersWith = (value: string) => {
    // A model from the hub's catalogue is for this visit, as before; anything else is kept as who answers.
    if (value.startsWith('model:')) {
      askModel = value.slice('model:'.length)
      setModel(askModel)
      return
    }
    askModel = ''
    setModel('')
    void attempt(() => call('PUT', '/api/brain/mine', { choice: value })).then(() => kept.mine.again())
  }
  // Who a question goes to now, for saying so while it's on its way: an agent takes longer than a model the hub calls.
  const asksAgent = !model && mine?.using.kind === 'agent' ? mine.using : undefined
  // The question on its way, shown where its answer will be.
  const [pending, setPending] = useState<string>()
  // On a narrow screen, which of the two is showing; the conversation stays where it was while the other does.
  const [tab, setTab] = useState<'talk' | 'now'>('talk')
  const [typing, setTyping] = useState(false)
  const needs = useNeedsYou().length
  const scroller = useRef<HTMLDivElement>(null)
  const box = useRef<HTMLTextAreaElement>(null)
  // While a question is typed on a phone, the page is as tall as what the keyboard leaves, so the box stays in view.
  useKeyboardRoom(narrow && typing && onTouch())

  // What an answer is kept in: the binder you're in, as a new note is; with all of them showing, the first.
  const target = binder !== 'all' && binders.some((b) => b.id === binder) ? binder : binders[0]?.id

  const asks = useRef(0)
  /** Whether a question has been answered here since this screen opened: the conversation read from the hub is then older. */
  const changed = useRef(false)
  /** The conversation the hub has, being read: a question waits for it, so it goes with what it follows. */
  const reading = useRef<Promise<void>>(Promise.resolve())
  useEffect(() => {
    let current = true
    reading.current = kept.conversation.ask().then(() => {
      // The scope it was last asked with, unless something has been asked here meanwhile.
      const last = kept.conversation.get()?.at(-1)
      if (current && !changed.current && last) setEverywhere(last.everywhere)
    })
    return () => { current = false }
  }, [kept])

  /** Sends a question. What's typed in the box is cleared once it's answered, unless the question didn't come from the box. */
  const send = useCallback(async (q: string, all: boolean, clear = true) => {
    const mine = ++asks.current
    setPending(q)
    await reading.current
    const before = (kept.conversation.get() ?? []) as KeptTurn<Result>[]
    const result = await attempt(() => call<Result>('POST', '/api/brain/ask', { question: q, everywhere: all, turns: earlier(before), ...(askModel ? { model: askModel } : {}) }))
    if (mine !== asks.current) return
    setPending(undefined)
    if (result) {
      changed.current = true
      // What the hub keeps too: it's there when you come back, before the hub has been asked again.
      kept.conversation.set([...((kept.conversation.get() ?? []) as KeptTurn<Result>[]), { question: q, result, everywhere: all }])
      if (clear) setQuestion('')
    }
  }, [kept])

  // The hub forgets it, and so does this page.
  const startOver = async () => {
    if (!(await attempt(() => call('DELETE', '/api/brain/conversation')))) return
    asks.current++
    changed.current = true
    kept.conversation.set([])
    setQuestion('')
  }

  const submit = () => {
    const q = question.trim()
    if (q && !pending) void send(q, everywhere)
  }
  const ask = (event: FormEvent) => {
    event.preventDefault()
    submit()
  }
  // Enter sends and Shift+Enter makes a new line. While an input method is composing, Enter picks a candidate: it
  // doesn't send (some browsers report that as key code 229 once the composing has just ended).
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229) return
    event.preventDefault()
    submit()
  }
  /** A question put to it from a button or an answer's view: sent as the next one, unless one is already on its way. */
  const askNext = (q: string) => {
    if (!pending) void send(q, everywhere, false)
  }

  // A question from ⌘K or Home, once: coming back to this screen later doesn't ask it again.
  useEffect(() => {
    if (!fromPalette || lastAsked === fromPalette.at) return
    lastAsked = fromPalette.at
    setQuestion(fromPalette.question)
    setTab('talk')
    void send(fromPalette.question.trim(), false)
  }, [fromPalette, send])

  // The box grows with what's typed, from one line to about six, then scrolls.
  useLayoutEffect(() => {
    const field = box.current
    if (!field) return
    // Empty, it's its rows' height, which needs no measuring: measuring made the browser lay out the whole page while
    // the screen was still being drawn.
    if (!question) {
      field.style.height = ''
      return
    }
    field.style.height = 'auto'
    const style = window.getComputedStyle(field)
    const line = parseFloat(style.lineHeight) || 22
    const room = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0)
    field.style.height = `${Math.min(field.scrollHeight, line * 6 + room)}px`
  }, [question])

  // Coming back to the questions asked before, the latest is what's wanted; a new answer or a question on its way is
  // brought into view, as the box stays at the bottom and the page above it grows.
  const cameBack = useRef(turns.length > 0)
  useEffect(() => {
    const column = scroller.current
    if (column && cameBack.current) column.scrollTop = column.scrollHeight
  }, [])
  const last = useRef({ turns: turns.length, pending })
  useEffect(() => {
    const now = { turns: turns.length, pending }
    const same = last.current.turns === now.turns && last.current.pending === now.pending
    last.current = now
    if (same) return
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    const at = pending ? document.getElementById('ask-pending') : document.getElementById(`ask-turn-${turns.at(-1)?.id}`)
    // Only the conversation moves: scrollIntoView would also shift the page behind it, whose own overflow is hidden.
    const box = scroller.current
    if (at && box) box.scrollTo?.({ top: at.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12, behavior })
    following.current = at?.id
  }, [turns, pending])

  // What's above the latest turn can still grow after it's brought into view: an earlier answer's view is drawn a
  // moment later, and a drawing later still. The latest stays where it was put until the person scrolls for themselves.
  const following = useRef<string>(undefined)
  useEffect(() => {
    const box = scroller.current
    const column = box?.firstElementChild
    if (!box || !column || typeof ResizeObserver === 'undefined') return
    const settle = () => {
      const at = following.current ? document.getElementById(following.current) : null
      if (at) box.scrollTop = at.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 12
    }
    const watch = new ResizeObserver(settle)
    watch.observe(column)
    const letGo = () => { following.current = undefined }
    box.addEventListener('wheel', letGo, { passive: true })
    box.addEventListener('touchmove', letGo, { passive: true })
    box.addEventListener('keydown', letGo)
    box.addEventListener('pointerdown', letGo)
    return () => {
      watch.disconnect()
      box.removeEventListener('wheel', letGo)
      box.removeEventListener('touchmove', letGo)
      box.removeEventListener('keydown', letGo)
      box.removeEventListener('pointerdown', letGo)
    }
  }, [])

  const empty = !turns.length && !pending

  return (
    <div className={`brain${narrow ? ' narrow' : ''}`}>
      {narrow && (
        <div className="segmented brain-switch" role="group" aria-label="Show">
          <button type="button" aria-pressed={tab === 'talk'} onClick={() => setTab('talk')}>Talk</button>
          <button type="button" aria-pressed={tab === 'now'} onClick={() => setTab('now')}>Now{needs > 0 && <> <span className="count brain-count alert">{needs}</span></>}</button>
        </div>
      )}
      <div className="brain-talk" hidden={narrow && tab !== 'talk'}>
        <div className={`brain-scroll${empty ? ' empty' : ''}`} ref={scroller}>
          <div className="brain-column">
            {empty && (
              <header className="ask-intro">
                <span className="ask-intro-icon" aria-hidden="true"><Brain size={22} /></span>
                <h2>Brain</h2>
                <p>It answers from your specs and notes, the work they became and how it stands, and it can act on them too: it asks you first.</p>
                <div className="brain-starters">
                  {starters.map(({ text, icon: Icon }) => (
                    <button key={text} type="button" className="brain-starter" onClick={() => askNext(text)}>
                      <Icon size={16} aria-hidden="true" />
                      <span>{text}</span>
                    </button>
                  ))}
                </div>
              </header>
            )}

            <div className="brain-log" role="log" aria-live="polite" aria-label="Conversation with the Brain">
              {turns.map((turn) => (
                <Answer key={turn.id} turn={turn} mayKeep={!!target} onAsk={askNext} onNote={(t) => { if (target) go({ screen: 'notes', id: store.addNote(target, undefined, noteText(t, target)) }) }} onSpec={(t) => { if (target) go({ screen: 'notes', id: newSpec(store, target, t.question, answerText(t.result.answer?.parts ?? [])) }) }} />
              ))}

              {pending && (
                <section id="ask-pending" className="ask-result">
                  <h2 className="ask-question">{pending}</h2>
                  <div className="ask-waiting" role="status">
                    <p>{asksAgent ? `Reading your notes and cards, then asking ${asksAgent.name} on its machine…` : 'Reading your notes and cards…'}</p>
                    <i /><i /><i />
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>

        <form className="ask-form brain-compose" onSubmit={ask} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) setTyping(false) }}>
          <div className="brain-column">
            <div className="ask-box">
              <textarea
                id="ask-question"
                ref={box}
                rows={1}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                onKeyDown={onKeyDown}
                onFocus={() => setTyping(true)}
                placeholder="Ask or tell the Brain…"
                aria-label="Ask or tell the Brain"
                autoComplete="off"
                enterKeyHint="send"
                maxLength={2000}
                autoFocus={empty && !phone && !narrow}
              />
              {/* Pressing it leaves the box focused, so the keyboard on a phone stays up and the page doesn't move under the finger. */}
              <button type="submit" className="ask-send" disabled={!question.trim() || !!pending} aria-label={pending ? 'Asking' : 'Ask'} onPointerDown={(e) => e.preventDefault()}>
                {pending ? <LoaderCircle size={17} className="spin" /> : <ArrowUp size={17} strokeWidth={2.6} />}
              </button>
            </div>
            <div className="ask-foot">
              <label className="switch ask-scope" htmlFor="ask-everywhere">
                <input id="ask-everywhere" type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} />
                <span aria-hidden="true" />
                Every binder I’m in
              </label>
              {!mine && unheard && !chatModels.length ? <span className="ask-model-slot" aria-hidden="true" /> : mine && (mine.agents.length > 0 || chatModels.length > 0) ? (
                <select className="ask-model" aria-label="Who answers" value={model ? `model:${model}` : mine.choice} onChange={(e) => answersWith(e.target.value)}
                  title={mine.using.kind === 'agent' && !mine.using.able ? `${mine.using.name} can’t answer just now. ${mine.using.why ?? ''}` : 'Who answers your questions here: only you see what you ask, and the answers.'}>
                  <option value="auto">Automatic: {mine.using.kind === 'agent' && mine.choice === 'auto' ? mine.using.name : mine.agents.some((a) => a.able) ? mine.agents.find((a) => a.able)!.name : mine.hub ? 'the hub’s model' : 'no model yet'}</option>
                  {mine.agents.length > 0 && (
                    <optgroup label="Your agents">
                      {mine.agents.map((a) => <option key={a.id} value={a.id} title={a.why}>{a.name}{a.able ? '' : ' (can’t answer now)'}</option>)}
                    </optgroup>
                  )}
                  <optgroup label="The hub">
                    <option value="hub">{mine.hub ? `The hub’s model` : 'The hub’s model (none set up)'}</option>
                    {chatModels.map((m) => <option key={m.id} value={`model:${m.id}`}>{m.label}{m.local ? '' : ' (cloud)'}</option>)}
                  </optgroup>
                </select>
              ) : chatModels.length > 0 && (
                <select className="ask-model" aria-label="Model" value={model} onChange={(e) => { askModel = e.target.value; setModel(e.target.value) }}>
                  <option value="">The hub’s model</option>
                  {chatModels.map((m) => <option key={m.id} value={m.id}>{m.label}{m.local ? '' : ' (cloud)'}</option>)}
                </select>
              )}
              {empty
                ? <p className="ask-follows">It remembers this conversation, so you can ask a follow-up.</p>
                : <ConfirmButton className="button small quiet ask-new" question="Start over? Press again" disabled={!!pending} onConfirm={() => void startOver()}><MessageSquarePlus size={14} /> New conversation</ConfirmButton>}
            </div>
          </div>
        </form>
      </div>

      <aside className="brain-rail" aria-label="Now" hidden={narrow && tab !== 'now'}>
        <Rail />
      </aside>

      <AnimatePresence>
      </AnimatePresence>
    </div>
  )
}
