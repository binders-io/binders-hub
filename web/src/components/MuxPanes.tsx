import { useCallback, useEffect, useRef, useState } from 'react'
import { SquareTerminal } from 'lucide-react'
import type { Terminal as XTerm } from '@xterm/xterm'
import { mux, type PaneListener } from '../data/mux'
import { sameList, useHub, type State } from '../data/store'
import { stages, type Agent, type Card, type Stage } from '../data/model'
import { AgentAvatar, ago, stageTone } from './bits'
import { fontEvent, makeTerminal, savedFont, TermKeys, withCtrl } from './termKit'
import { href } from '../route'
import { useUI } from '../ui'
import { EmptyState, Status, type Tone } from '../kit'
import { asksOf } from '../../../shared/work.ts'
import type { MachineTerminals } from '../../../shared/terminal.ts'

// What a pane of the multiplexer shows: a terminal on one of your machines (or the list to choose one from), a card,
// or the board.

/** A terminal in a pane: its screen, joined to the terminal through the page's one socket while the pane is there. */
export function MuxTerminal({ pane, space, agent, sid, visible, keys, onSid, onChoose }: {
  pane: string
  space: string
  agent: string
  sid?: string
  /** Shown now: a hidden one has no size to fit to. */
  visible: boolean
  /** The keys a phone's keyboard lacks, under it. */
  keys: boolean
  /** The terminal it's joined to, once the hub says; undefined when it's to start a new one. */
  onSid: (sid: string | undefined) => void
  /** Back to the list of machines. */
  onChoose: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const termRef = useRef<XTerm>(undefined)
  const startRef = useRef<(sid?: string) => void>(undefined)
  const fitRef = useRef<() => void>(undefined)
  const ctrl = useRef(false)
  const [ctrlOn, setCtrlOn] = useState(false)
  const [note, setNote] = useState<{ text: string; tone: 'info' | 'error' }>()
  const [ended, setEnded] = useState<string>()
  // The latest of what changes, for the handlers set up once.
  const latest = useRef({ sid, onSid })
  useEffect(() => { latest.current = { sid, onSid } })

  useEffect(() => {
    if (!box.current) return
    const { term, fit } = makeTerminal(box.current)
    termRef.current = term
    // Ended or refused: the word that comes after (closed) adds nothing.
    let finished = false
    // A passing word (starting, reconnecting): gone once the terminal writes again.
    let passing = false
    const listener: PaneListener = (message) => {
      switch (message.type) {
        case 'replay':
          term.reset()
          term.write(message.data)
          break
        case 'output':
          term.write(message.data)
          if (passing) {
            passing = false
            setNote(undefined)
          }
          break
        case 'ready':
          passing = false
          setNote(undefined)
          if (message.session.sid !== latest.current.sid) latest.current.onSid(message.session.sid)
          break
        case 'status':
          if (finished) break
          passing = true
          setNote({ text: message.text, tone: 'info' })
          break
        case 'error':
          finished = true
          setNote({ text: message.text, tone: 'error' })
          break
        case 'exit':
          finished = true
          setNote(undefined)
          setEnded(message.why ?? (message.code ? `It ended (exit ${message.code}).` : 'It ended.'))
          term.write('\r\n\x1b[2m[ended]\x1b[0m\r\n')
          break
        case 'closed':
          if (!finished) setNote({ text: message.why ?? 'It closed.', tone: 'error' })
          finished = true
          break
      }
    }
    const start = (want?: string) => {
      finished = false
      setEnded(undefined)
      setNote(undefined)
      mux.open(pane, { space, agent, sid: want, cols: term.cols, rows: term.rows }, listener)
    }
    startRef.current = start
    const refit = () => {
      // Hidden, or behind a zoomed pane: it has no size to fit to.
      if (!box.current?.offsetWidth) return
      const before = `${term.cols}x${term.rows}`
      fit.fit()
      if (`${term.cols}x${term.rows}` !== before) mux.resize(pane, term.cols, term.rows)
    }
    fitRef.current = refit
    refit()
    start(latest.current.sid)
    const typed = term.onData((data) => {
      const held = ctrl.current ? withCtrl(data) : undefined
      if (held) {
        ctrl.current = false
        setCtrlOn(false)
      }
      mux.input(pane, held ?? data)
    })
    const resized = () => {
      term.options.fontSize = savedFont()
      refit()
    }
    window.addEventListener(fontEvent, resized)
    let sized: number | undefined
    const observer = new ResizeObserver(() => {
      window.clearTimeout(sized)
      sized = window.setTimeout(refit, 60)
    })
    observer.observe(box.current)
    return () => {
      window.clearTimeout(sized)
      observer.disconnect()
      window.removeEventListener(fontEvent, resized)
      typed.dispose()
      // The pane goes; its terminal goes on.
      mux.detach(pane)
      term.dispose()
    }
  }, [pane, space, agent])

  // Shown again (another workspace, or a zoom undone): fitted to the room it has now.
  useEffect(() => {
    if (visible) requestAnimationFrame(() => fitRef.current?.())
  }, [visible])

  const fresh = () => {
    termRef.current?.reset()
    latest.current.onSid(undefined)
    startRef.current?.(undefined)
  }

  return (
    <div className="mux-terminal">
      <div className="mux-term-box" ref={box} onClick={() => box.current?.querySelector('textarea')?.focus()} />
      {keys && <TermKeys term={termRef} send={(data) => mux.input(pane, data)} ctrl={ctrlOn} onCtrl={(on) => { ctrl.current = on; setCtrlOn(on) }} box={box} />}
      {(note || ended) && (
        <p className={`term-note ${ended ? 'ended' : note!.tone}`} role={ended || note?.tone === 'error' ? 'alert' : 'status'}>
          <SquareTerminal size={14} aria-hidden="true" /> <span>{ended ?? note!.text}</span>
          {ended && <button type="button" className="button small" onClick={fresh}>New terminal here</button>}
          {!ended && note?.tone === 'error' && <button type="button" className="button small" onClick={() => startRef.current?.(latest.current.sid)}>Try again</button>}
          {(ended || note?.tone === 'error') && <button type="button" className="button small quiet" onClick={onChoose}>Choose another</button>}
        </p>
      )}
    </div>
  )
}

const selectCards = (state: State) => state.cards

/** What to put in an empty terminal pane: each of your machines, with a new terminal or one of those open on it. */
export function TerminalPicker({ machines, onPick }: {
  machines?: MachineTerminals[]
  onPick: (want: { space: string; agent: string; sid?: string }) => void
}) {
  const cards = useHub(selectCards)
  const cardTitle = (id: string) => cards.find((c) => c.id === id)?.title ?? 'A card in another binder'
  if (!machines) return <p className="mux-picker-wait" role="status">Looking for your machines…</p>
  if (!machines.length) {
    return (
      <EmptyState compact icon={<SquareTerminal size={18} />} title="No machines of yours yet"
        line="An agent you own shows here, with its terminals, once its runner is linked."
        action={<a className="button small" href={href({ screen: 'agents' })}>Go to Agents</a>} />
    )
  }
  return (
    <div className="mux-picker">
      <p className="mux-picker-lead">Open a terminal on one of your machines.</p>
      <ul className="mux-machines" aria-label="Your machines">
        {machines.map((m) => (
          <li key={`${m.space}/${m.agentId}`} className={`mux-machine${m.online ? '' : ' offline'}`}>
            <div className="mux-machine-head">
              <i className={`dot ${m.online ? 'green' : 'faint'}`} aria-hidden="true" />
              <span className="mux-machine-name">
                <b>{m.agentName}</b>
                <span className="mux-machine-meta">{[m.spaceName, m.runsOn, m.online ? 'online' : 'offline'].filter(Boolean).join(' · ')}</span>
              </span>
              <button type="button" className="button small" disabled={!m.online} onClick={() => onPick({ space: m.space, agent: m.agentId })}
                aria-label={`New terminal on ${m.agentName}`} title={m.online ? undefined : 'Its runner isn’t linked: start it to open a terminal'}>
                New terminal
              </button>
            </div>
            {m.sessions.length > 0 && (
              <ul className="mux-sessions" aria-label={`Open on ${m.agentName}`}>
                {m.sessions.map((s) => (
                  <li key={s.sid}>
                    <button type="button" className="mux-session" disabled={!m.online} onClick={() => onPick({ space: m.space, agent: m.agentId, sid: s.sid })} title={s.dir}>
                      <SquareTerminal size={13} aria-hidden="true" />
                      <span className="mux-session-name">{s.name ?? s.tool}</span>
                      {s.run && <span className="mux-session-run">agent’s live run</span>}
                      {s.card && <span className="mux-session-card">{cardTitle(s.card)}</span>}
                      <span className="mux-session-when">{ago(s.startedAt)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </div>
  )
}

/** A card's stage as the kit's pill shows it. */
const stageStatus: Record<Stage, Tone> = { proposed: 'waiting', ready: 'off', working: 'running', blocked: 'bad', review: 'review', live: 'ok' }
const stageTitle = (stage: Stage) => stages.find((s) => s.id === stage)?.title ?? stage
const selectAgents = (state: State) => state.agents

/** Who has a card, and what they're doing or asking now. */
function Doing({ card, agents }: { card: Card; agents: Agent[] }) {
  const who = agents.find((a) => a.id === card.agentId)
  const asks = asksOf(card)
  const now = asks ? `Asks: ${asks}` : card.stage === 'working' ? card.doing ?? 'Working' : undefined
  return (
    <>
      <span className="mux-part-who">{who ? <><AgentAvatar agent={who} size={16} live={card.stage === 'working'} /> {who.name}</> : card.heldBy ? card.heldBy.as : 'No agent yet'}</span>
      {now && <span className={`mux-part-now${asks ? ' asks' : ''}`}>{now}</span>}
    </>
  )
}

/** A card: its title and stage, and its parts, each with who has it and what it's doing; a plain card, its agent. */
export function CardPane({ cardId, onPick }: { cardId?: string; onPick: (id: string) => void }) {
  const selectCard = useCallback((state: State) => state.cards.find((c) => c.id === cardId), [cardId])
  const selectParts = useCallback((state: State) => (cardId ? state.cards.filter((c) => c.parent === cardId) : []), [cardId])
  const card = useHub(selectCard)
  const parts = useHub(selectParts, sameList)
  const agents = useHub(selectAgents)
  if (!cardId) return <CardChooser onPick={onPick} />
  if (!card) return <EmptyState compact title="That card isn’t on this board" line="It’s in another binder, or it was deleted." action={<CardChooser onPick={onPick} />} />
  const done = parts.filter((p) => p.stage === 'review' || p.stage === 'live').length
  return (
    <div className="mux-card">
      <div className="mux-card-top">
        <a className="mux-card-title" href={href({ screen: 'work', id: card.id })}>{card.title}</a>
        <Status tone={stageStatus[card.stage]}>{stageTitle(card.stage)}</Status>
      </div>
      {parts.length > 0 ? (
        <>
          <p className="mux-card-count">{done} of {parts.length} parts done</p>
          <ul className="mux-parts" aria-label="Its parts">
            {parts.map((p) => (
              <li key={p.id} className={`mux-part ${p.stage}`}>
                <a className="mux-part-title" href={href({ screen: 'work', id: p.id })}>
                  <i className={`dot ${stageTone[p.stage]}`} aria-hidden="true" />
                  <span>{p.title}</span>
                  <span className="sr-only">, {stageTitle(p.stage)}</span>
                </a>
                <Doing card={p} agents={agents} />
              </li>
            ))}
          </ul>
        </>
      ) : (
        <div className="mux-part alone"><Doing card={card} agents={agents} /></div>
      )}
    </div>
  )
}

/** The board's cards of the binder you're in, by the stages that are moving, to put in a pane. */
function useBinderCards() {
  const { binder } = useUI()
  const select = useCallback((state: State) => state.cards.filter((c) => !c.parent && (binder === 'all' || c.binderId === binder)), [binder])
  return useHub(select, sameList)
}

const moving: Stage[] = ['ready', 'working', 'blocked', 'review']

function CardChooser({ onPick }: { onPick: (id: string) => void }) {
  const cards = useBinderCards()
  return (
    <div className="mux-choose">
      <label className="field">
        <span className="field-label">Which card?</span>
        <select value="" onChange={(e) => e.target.value && onPick(e.target.value)}>
          <option value="">Choose a card</option>
          {moving.map((stage) => {
            const here = cards.filter((c) => c.stage === stage)
            return here.length ? <optgroup key={stage} label={stageTitle(stage)}>{here.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}</optgroup> : null
          })}
        </select>
      </label>
    </div>
  )
}

/** The board, read only and small: the cards that are moving, by stage, each opening its card. */
export function BoardPane() {
  const cards = useBinderCards()
  return (
    <div className="mux-board">
      {moving.map((stage) => {
        const here = cards.filter((c) => c.stage === stage)
        return (
          <section key={stage} className="mux-board-stage" aria-label={stageTitle(stage)}>
            <h3><i className={`dot ${stageTone[stage]}`} aria-hidden="true" />{stageTitle(stage)} <span className="num">{here.length}</span></h3>
            {here.length ? (
              <ul>
                {here.map((c) => (
                  <li key={c.id}>
                    <a href={href({ screen: 'work', id: c.id })}>{c.title}</a>
                    {asksOf(c) && <span className="mux-part-now asks">Asks you</span>}
                  </li>
                ))}
              </ul>
            ) : <p className="mux-board-none">None</p>}
          </section>
        )
      })}
    </div>
  )
}
