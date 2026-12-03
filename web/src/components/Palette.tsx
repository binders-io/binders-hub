import { useEffect, useMemo, useState } from 'react'
import { motion } from 'motion/react'
import { Bot, Brain, ChartGantt, CircleAlert, CircleUser, CornerDownLeft, FileText, GitPullRequestArrow, House, KeyRound, Orbit, PanelLeft, Plus, Rocket, ScrollText, Search, SearchCheck, Settings, Sparkles, SquareCheck, SquareKanban, SquareTerminal } from 'lucide-react'
import { useStore } from '../data/store'
import { call } from '../data/api'
import { useUI } from '../ui'
import { go } from '../route'
import { cardNumber } from '../../../shared/work.ts'
import { forAttention, type WaitKind } from '../../../shared/waiting.ts'
import { openRow, waitingFor } from '../data/notify'
import { useMayChangeBinder } from '../screens/settings/access'
import { useModal } from './useModal'

interface Command {
  id: string
  label: string
  group: string
  icon: typeof Search
  hint?: string
  /** A line under it: the words of a passage that matched. */
  detail?: string
  run: () => void
}

interface Passage {
  kind: 'note' | 'card'
  id: string
  title: string
  context?: string
  text: string
}

/** Words that open a question: Enter should ask it, not open the first title that happens to share a word. */
const questionWords = /^(what|whats|what's|why|how|when|where|who|whose|which|did|does|do|is|are|was|were|can|could|should|would|will|has|have|had)\b/i
const isQuestion = (text: string) => /\?\s*$/.test(text) || questionWords.test(text)

/** The groups of things found only by typing: there are too many to list before there's a word to narrow them. */
const numbered = ['Change sets', 'Pull requests']

/** What each kind of row that waits on you says to do, and its icon. */
const doing: Record<WaitKind, { verb: string; icon: typeof Search }> = {
  question: { verb: 'Answer', icon: Sparkles },
  stopped: { verb: 'See why it stopped', icon: CircleAlert },
  permission: { verb: 'Allow or refuse', icon: KeyRound },
  changeSet: { verb: 'Review', icon: GitPullRequestArrow },
  proposals: { verb: 'Look at what was proposed from', icon: Sparkles },
  noteChange: { verb: 'Decide a change to', icon: FileText },
  findings: { verb: 'Look at what the Challenge found on', icon: SearchCheck },
  promotion: { verb: '', icon: Rocket },
}

/**
 * ⌘K: every screen, note, change set, pull request and card, the actions that matter right now, and the passages that match by their
 * words and what they mean. Its "Ask the Brain" row takes what you typed to the Brain for a cited answer.
 */
export function Palette({ onClose }: { onClose: () => void }) {
  const store = useStore()
  const { state } = store
  const { openItem, connectClaudeCode, askQuestion, binder, newSpec, toggleRail } = useUI()
  // A reader is offered what reads and asks: the actions that change things are left out.
  const mayChange = useMayChangeBinder()
  const [found, setFound] = useState<Passage[]>([])
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)

  const commands = useMemo<Command[]>(() => {
    const list: Command[] = []
    // Where work starts, first: a spec.
    if (newSpec && mayChange) list.push({ id: 'new-spec', label: 'New spec', group: 'Actions', icon: Plus, hint: 'S', run: () => newSpec() })
    // What waits on you or anyone, from the one place that works it out.
    for (const row of forAttention(waitingFor(state))) {
      const { verb, icon } = doing[row.kind]
      list.push({ id: `wait-${row.id}`, label: verb ? `${verb}: ${row.title}` : row.title, detail: row.detail, group: 'Actions', icon, run: () => openRow(row) })
    }
    // In the binder you're in, as N is; with all of them showing, the first.
    const target = binder !== 'all' && state.binders.some((b) => b.id === binder) ? binder : state.binders[0]?.id
    if (target && mayChange) list.push({ id: 'new-note', label: 'New note', group: 'Actions', icon: FileText, hint: 'N', run: () => go({ screen: 'notes', id: store.addNote(target) }) })
    if (mayChange) list.push({ id: 'new-agent', label: 'Set up an agent', group: 'Actions', icon: Bot, run: () => go({ screen: 'agents' }) })
    if (connectClaudeCode) list.push({ id: 'claude-code', label: 'Add the hub to Claude Code', group: 'Actions', icon: SquareTerminal, hint: 'MCP', run: connectClaudeCode })
    list.push(
      { id: 'home', label: 'Home', group: 'Go to', icon: House, hint: '1', run: () => go({ screen: 'home' }) },
      { id: 'brain-screen', label: 'Brain', group: 'Go to', icon: Brain, hint: '2', run: () => go({ screen: 'brain' }) },
      { id: 'notes', label: 'Specs', group: 'Go to', icon: ScrollText, hint: '3', run: () => go({ screen: 'notes', id: '' }) },
      { id: 'flow', label: 'Board', group: 'Go to', icon: SquareKanban, hint: '4', run: () => go({ screen: 'flow' }) },
      { id: 'changes', label: 'Change sets', group: 'Go to', icon: GitPullRequestArrow, hint: '5', run: () => go({ screen: 'changes', id: '' }) },
      { id: 'timeline', label: 'Timeline', group: 'Go to', icon: ChartGantt, run: () => go({ screen: 'timeline' }) },
      { id: 'delivery', label: 'Delivery', group: 'Go to', icon: Rocket, hint: '6', run: () => go({ screen: 'delivery' }) },
      { id: 'network', label: 'Network', group: 'Go to', icon: Orbit, hint: '8', run: () => go({ screen: 'network' }) },
      { id: 'agents', label: 'Agents', group: 'Go to', icon: Bot, hint: '7', run: () => go({ screen: 'agents' }) },
      { id: 'settings', label: 'Settings', group: 'Go to', icon: Settings, hint: '9', run: () => go({ screen: 'settings' }) },
      { id: 'account', label: 'Your account', group: 'Go to', icon: CircleUser, run: () => go({ screen: 'account' }) },
    )
    if (toggleRail) list.push({ id: 'rail', label: 'Make the sidebar a rail, or whole again', group: 'Actions', icon: PanelLeft, hint: '⌘\\', run: toggleRail })
    // Every change set, and every pull request found by its number ("#482" or "482"), its title or its repo: these are
    // many, and only worth listing once something is typed, so the first view is still what you can do.
    for (const set of [...state.changeSets].sort((a, b) => b.number - a.number)) {
      list.push({ id: `s-${set.id}`, label: `Change set #${set.number}${set.title ? `: ${set.title}` : ''}`, group: 'Change sets', icon: GitPullRequestArrow, hint: state.binders.find((b) => b.id === set.binderId)?.name, run: () => go({ screen: 'changes', id: set.id }) })
    }
    for (const pull of state.pulls) {
      // It opens its card, else the change set it's in; with neither there's nowhere here to take you.
      const card = state.cards.find((c) => c.id === pull.cardId || c.prId === pull.id)
      const set = state.changeSets.find((s) => s.prIds.includes(pull.id))
      if (!card && !set) continue
      list.push({ id: `pr-${pull.id}`, label: `#${pull.number} ${pull.title}`, group: 'Pull requests', icon: GitPullRequestArrow, hint: pull.repo, run: () => (card ? openItem(card.id) : go({ screen: 'changes', id: set!.id })) })
    }
    for (const note of state.notes) list.push({ id: `n-${note.id}`, label: note.title, group: 'Notes', icon: FileText, hint: state.binders.find((b) => b.id === note.binderId)?.name, run: () => go({ screen: 'notes', id: note.id }) })
    for (const card of state.cards) list.push({ id: `c-${card.id}`, label: card.title, group: 'Cards', icon: SquareCheck, hint: cardNumber(card), run: () => openItem(card.id) })
    return list
  }, [state, store, openItem, connectClaudeCode, binder, mayChange, newSpec, toggleRail])

  // The passages come from the hub, when typing pauses. What was found stays until the next answer, so the list holds still.
  const asked = query.trim()
  useEffect(() => {
    if (asked.length < 3) return
    let current = true
    const timer = window.setTimeout(() => {
      void call<{ sources?: Passage[] }>('POST', '/api/brain/search', { query: asked }).then((r) => { if (current) setFound(r.sources ?? []) }, () => { if (current) setFound([]) })
    }, 250)
    return () => {
      current = false
      window.clearTimeout(timer)
    }
  }, [asked])

  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean)
    const matching = commands.filter((c) => words.every((w) => `${c.label} ${c.hint ?? ''} ${c.group} ${c.detail ?? ''}`.toLowerCase().includes(w)))
    // Before anything is typed: what you can do now, at most eight of it, then every screen, so a screen is never
    // pushed out of reach by a busy morning.
    if (!asked) {
      const first = matching.filter((c) => !numbered.includes(c.group))
      return [...first.filter((c) => c.group === 'Actions').slice(0, 8), ...first.filter((c) => c.group === 'Go to')]
    }
    const titles = matching.slice(0, 8)
    const askRow: Command[] = askQuestion ? [{ id: 'ask', label: `Ask the Brain: ${asked}`, group: 'Brain', icon: Brain, run: () => askQuestion(asked) }] : []
    // A passage of something already listed by its title adds nothing but noise.
    const listed = new Set(titles.map((c) => c.id))
    const seen = new Set<string>()
    const passages: Command[] = asked.length < 3 ? [] : found.flatMap((p) => {
      const id = p.kind === 'note' ? `n-${p.id}` : `c-${p.id}`
      if (listed.has(id) || seen.has(id)) return []
      seen.add(id)
      return [{
        id: `p-${id}`, label: p.title, group: 'In your notes and cards', icon: p.kind === 'note' ? FileText : SquareCheck, hint: p.context,
        detail: p.text.replace(/^#+\s*/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140),
        run: () => { if (p.kind === 'note') go({ screen: 'notes', id: p.id }); else openItem(p.id) },
      }]
    }).slice(0, 6)
    return isQuestion(asked) || !titles.length ? [...askRow, ...titles, ...passages] : [...titles, ...askRow, ...passages]
  }, [commands, query, asked, found, askQuestion, openItem])

  const run = (command?: Command) => {
    if (!command) return
    onClose()
    command.run()
  }

  const box = useModal<HTMLDivElement>(onClose)

  // In runs of a group, as they're sorted: each one a group of options, named for a screen reader by its heading.
  const groups: { name: string; commands: { command: Command; at: number }[] }[] = []
  shown.forEach((command, at) => {
    const last = groups[groups.length - 1]
    if (last?.name === command.group) last.commands.push({ command, at })
    else groups.push({ name: command.group, commands: [{ command, at }] })
  })

  return (
    <>
      <motion.div className="scrim strong" onClick={onClose} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} />
      <motion.div
        ref={box}
        tabIndex={-1}
        className="palette"
        role="dialog"
        aria-modal="true"
        aria-label="Search or ask"
        initial={{ opacity: 0, scale: 0.97, y: -8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.98, y: -4 }}
        transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
      >
        <label className="palette-input">
          <Search size={16} />
          <input
            id="palette-query"
            autoFocus
            role="combobox"
            aria-label="Search or ask your binders"
            aria-expanded="true"
            aria-controls="palette-list"
            aria-autocomplete="list"
            aria-activedescendant={shown[index] ? `palette-option-${index}` : undefined}
            placeholder="Search or ask your binders…"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setIndex(0) }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') { event.preventDefault(); setIndex((i) => Math.min(i + 1, shown.length - 1)) }
              if (event.key === 'ArrowUp') { event.preventDefault(); setIndex((i) => Math.max(i - 1, 0)) }
              if (event.key === 'Enter') run(shown[index])
            }}
          />
        </label>
        <div id="palette-list" className="palette-list" role="listbox" aria-label="Results">
          {groups.map((group) => (
            <div key={group.name} role="group" aria-label={group.name}>
              <h4 aria-hidden="true">{group.name}</h4>
              {group.commands.map(({ command, at }) => {
                const Icon = command.icon
                return (
                  // Focus stays in the box, which says which this is: Tab has nowhere to go but out.
                  <button key={command.id} id={`palette-option-${at}`} tabIndex={-1} className={`${at === index ? 'on' : ''}${command.detail ? ' with-detail' : ''}`.trim() || undefined} role="option" aria-selected={at === index} onMouseEnter={() => setIndex(at)} onClick={() => run(command)}>
                    <Icon size={15} />
                    <span>{command.label}{command.detail && <small>{command.detail}</small>}</span>
                    {command.hint && <em>{command.hint}</em>}
                    {at === index && <CornerDownLeft size={13} className="enter" />}
                  </button>
                )
              })}
            </div>
          ))}
        </div>
        <p className={shown.length ? 'sr-only' : 'palette-empty'} role="status">{shown.length ? `${shown.length} result${shown.length === 1 ? '' : 's'}` : `Nothing matches “${query}”.`}</p>
        {/* The keys it answers to, along its foot: for whoever hasn't learned them yet. */}
        <footer className="palette-foot" aria-hidden="true">
          <span><kbd>↑</kbd><kbd>↓</kbd> to move</span>
          <span><kbd>↵</kbd> to open</span>
          <span><kbd>esc</kbd> to close</span>
          <span className="palette-foot-ask">A question goes to the Brain</span>
        </footer>
      </motion.div>
    </>
  )
}
