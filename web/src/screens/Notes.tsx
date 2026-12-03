import { space } from '../data/space'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { ArrowUpRight, CalendarClock, Check, ChevronLeft, Layers, ListChecks, CircleAlert, CloudOff, FileQuestion, FileText, GitPullRequest, LoaderCircle, Lock, ChevronsLeft, ChevronsRight, ExternalLink, Maximize2, MessageSquare, Minimize2, PanelLeft, PanelRight, ScrollText, Sparkles, Trash2, X } from 'lucide-react'
import { useKeyboardRoom } from '../components/useKeyboardRoom'
import { stages } from '../data/model'
import { isOnline, nameFor, sameFields, sameValues, useActions, useClock, useHub, useLiveNote, useNoteText, usePresence, type State } from '../data/store'
import { linksOf, textOf } from '../data/noteText'
import { specProgress } from '../data/specs'
import { cardPrompt } from '../data/prompts'
import type { Card, Note } from '../data/model'
import { ago, usePhone } from '../components/bits'
import { isModelAgent, modelReady } from '../components/modelAgent'
import { attempt, toast } from '../components/Toast'
import { NoteViews, type NoteView } from '../components/NoteViews'
import { CameThrough } from '../components/CameThrough'
import { call } from '../data/api'
import { NoteControls, useMayChange } from '../components/NoteControls'
import { AgentAvatar, Who, stageTone } from '../components/bits'
import { NoteTree } from '../components/NoteTree'
import { NoteChat } from '../components/NoteChat'
import { openOnDistill, poppedOut, popOut, rememberedSide, rememberSide, useDistillAsked, useNotesLayout } from '../components/notesLayout'
import { MarkdownEditor, type EditorHandle } from '../editor/MarkdownEditor'
import { Toolbar } from '../editor/Toolbar'
import type { Marks, WorkMark } from '../editor/workMarks'
import { linksIn, slug } from '../../../shared/notes.ts'
import { cardNumber, changeSetOf, proposalKeptDays, workModeOf } from '../../../shared/work.ts'
import { go, href } from '../route'
import { useUI } from '../ui'
import { openMenu } from '../components/ContextMenu'
import { cardMenuItems } from '../components/CardMenu'
import { ScheduleDialog } from '../components/Schedules'
import { useMayChangeBinder } from './settings/access'
import { EmptyState, Skeleton } from '../kit'

const spring = { type: 'spring', stiffness: 380, damping: 34 } as const


const lastKey = (binder: string) => `binders-last-note:${binder}`
const lastNote = (binder: string) => {
  try { return window.localStorage.getItem(lastKey(binder)) ?? undefined } catch { return undefined }
}
const rememberNote = (binderId: string, noteId: string) => {
  try {
    window.localStorage.setItem(lastKey(binderId), noteId)
    window.localStorage.setItem(lastKey('all'), noteId)
  } catch { /* only a convenience */ }
}

/**
 * Which note to show: the one asked for. With none asked for (Notes from the sidebar), the one you were last on in this
 * binder, else its first. One asked for that isn't there is never swapped for another: `missing` says so.
 */
function pick(state: State, id: string, binder: string, last: string | undefined) {
  const inView = (binderId: string) => binder === 'all' || binderId === binder
  const asked = state.notes.find((n) => n.id === id)
  const note = asked ?? (id ? undefined : state.notes.find((n) => n.id === last && inView(n.binderId)) ?? state.notes.find((n) => inView(n.binderId)))
  // Until the hub has answered, a note not found may only not be here yet.
  return { askedBinder: asked?.binderId, noteId: note?.id, noteBinder: note?.binderId, missing: !!id && !asked, loaded: state.sync.version > 0 }
}

/** A note, the work that came from it marked where it came from, and Distill beside it. */
export function Notes({ id }: { id: string }) {
  const store = useActions()
  const binders = useHub((state) => state.binders)
  const mayChangeBinder = useMayChangeBinder()
  const { binder, setBinder } = useUI()
  // Notes from the sidebar opens the note you were last on in this binder, else its first.
  const last = lastNote(binder)
  const phone = usePhone()
  const { askedBinder, noteId, noteBinder, missing, loaded } = useHub((state) => pick(state, id, binder, last), sameValues)
  // A note deleted from its own screen: the address still names it for a moment, which isn't worth a word.
  const [deleted, setDeleted] = useState<string>()
  // A note opened from elsewhere (a link, search) takes you into its binder.
  useEffect(() => {
    if (askedBinder && binder !== 'all' && askedBinder !== binder) setBinder(askedBinder)
  }, [askedBinder, binder, setBinder])
  // Remembered for this binder and for all binders, and put in the address so back and reload keep it.
  useEffect(() => {
    if (!noteId || !noteBinder) return
    rememberNote(noteBinder, noteId)
    // On a phone Notes opens on the list, whose address it keeps: picking the note it remembers still goes to it.
    if (!id && !phone) window.history.replaceState(null, '', href({ screen: 'notes', id: noteId }))
  }, [noteId, noteBinder, id, phone])
  if (id && missing) {
    if (id === deleted) return null
    return (
      <div className="notes empty">
        {!phone && <NoteTree currentId="" />}
        <div className="notes-empty">
          {loaded ? (
            <EmptyState icon={<FileQuestion size={20} />} title="That note isn’t here any more" line="It may have been deleted, or moved out of reach."
              action={<a className="button primary" href={href({ screen: 'notes', id: '' })}>Go to your notes</a>} />
          ) : <p className="notes-opening" role="status">Opening the note…</p>}
        </div>
      </div>
    )
  }
  if (!noteId) {
    return (
      <div className="notes empty">
        <NoteTree currentId="" />
        <div className="notes-empty">
          <EmptyState icon={<FileText size={20} />} title="No notes yet"
            line={!mayChangeBinder ? 'Nothing has been written in this binder yet.' : binders.length ? 'Write one, then Distill it into work for your agents.' : 'Make a binder first: “New binder…” is in the switcher at the top left.'}
            action={binders[0] && mayChangeBinder && <button type="button" className="button primary" onClick={() => go({ screen: 'notes', id: store.addNote(binders[0].id) })}>New note</button>} />
        </div>
      </div>
    )
  }
  return <NoteScreen key="note" noteId={noteId} listFirst={!id} onDeleted={setDeleted} />
}

/**
 * What of a note stays put as you type. Everything here is built on this rather than the note itself, so a keystroke
 * reaches the editor and the line over it, and not the list, the chat, or the marks in the editor.
 */
const sameShape = sameFields<Note>('id', 'binderId', 'folderId', 'title')

const isDistill = (title: string) => title.startsWith('Distill “')

function NoteScreen({ noteId, listFirst, onDeleted }: { noteId: string; listFirst: boolean; onDeleted: (noteId: string) => void }) {
  const store = useActions()
  const { openItem } = useUI()
  const mayChangeBinder = useMayChangeBinder()
  const note = useHub((state) => state.notes.find((n) => n.id === noteId), sameShape)
  const allProposals = useHub((state) => state.proposals)
  const allCards = useHub((state) => state.cards)
  const allAgents = useHub((state) => state.agents)
  const binders = useHub((state) => state.binders)
  const folders = useHub((state) => state.folders)
  const login = useHub((state) => state.me?.user.login)
  const scheduled = useHub((state) => (state.schedules ?? []).filter((x) => x.noteId === noteId && x.enabled).length)
  const ownSet = useHub((state) => {
    const here = state.notes.find((n) => n.id === noteId)
    return !!here && changeSetOf(state, here) === 'own'
  })
  // The branch the note's work goes to (a release candidate, say): its cards start from it and their pull requests go to it.
  const base = useHub((state) => (state.noteWork ?? []).find((w) => w.noteId === noteId)?.base ?? '')
  // The change set its work goes to by name (a release, say), shared with every note given the same name.
  const setName = useHub((state) => (state.noteWork ?? []).find((w) => w.noteId === noteId)?.setName ?? '')
  // Most notes are one card, with what Distill finds as its parts; a list of separate jobs is a card per item.
  const oneCard = useHub((state) => {
    const here = state.notes.find((n) => n.id === noteId)
    return !here || workModeOf(state, here) === 'one-card'
  })
  usePresence()
  const proposals = useMemo(() => allProposals.filter((p) => p.noteId === noteId && p.state !== 'dismissed'), [allProposals, noteId])
  const fresh = useMemo(() => proposals.filter((p) => p.state === 'new'), [proposals])
  // A reading done change by change: what quotes a note this one links to is that note's card, what quotes this one a
  // card of its own each. How many cards accepting it all makes.
  const byChange = fresh.some((p) => p.fromNoteId)
  const cardsMade = byChange ? new Set(fresh.map((p) => p.fromNoteId ?? p.id)).size : 1
  // The linked notes' titles, as one string so typing in a note (which changes the notes) doesn't redraw this.
  const fromKey = useHub((state) => [...new Set(proposals.map((p) => p.fromNoteId).filter(Boolean))].map((id) => `${id}\u0001${state.notes.find((n) => n.id === id)?.title ?? 'a linked note'}`).join('\u0002'))
  const fromTitles = useMemo(() => Object.fromEntries(fromKey ? fromKey.split('\u0002').map((entry) => entry.split('\u0001')) : []), [fromKey])
  // The work itself: a card with parts is counted by its parts.
  const items = useMemo(() => allCards.filter((c) => c.noteId === noteId && !isDistill(c.title) && !allCards.some((p) => p.parent === c.id)), [allCards, noteId])
  const distillCard = useMemo(() => allCards.filter((c) => c.noteId === noteId && isDistill(c.title)).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0], [allCards, noteId])
  const distilling = !!distillCard && distillCard.stage !== 'live'
  const agents = useMemo(() => allAgents.filter((a) => !a.revoked), [allAgents])
  const { layout, change, focus, setFocus, popped, drag } = useNotesLayout()
  const [scheduling, setScheduling] = useState(false)
  // On a phone the notes list opens over the note, and goes once a note is picked.
  const phone = usePhone()
  const [listFor, setListFor] = useState<string | undefined>(phone && listFirst ? noteId : undefined)
  // Notes from the tab bar is the list; a note picked from it, the note.
  useEffect(() => {
    if (phone) setListFor(listFirst ? noteId : undefined)
    // Only when it goes between the two: the list's button opens and closes it in between.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [listFirst, phone])
  const listOpen = phone && listFor !== undefined && listFor === noteId
  const [distiller, setDistiller] = useState('')
  const [chosenSide, setSide] = useState<'chat' | 'distill'>(() => (poppedOut() === 'chat' ? 'chat' : rememberedSide()))
  // Distill puts cards on the board: a reader has the chat, which only asks.
  const side = mayChangeBinder ? chosenSide : 'chat'
  const chooseSide = (next: 'chat' | 'distill') => {
    setSide(next)
    rememberSide(next)
  }
  // Writing, in the note or in the chat, on a phone: the page is as tall as what the keyboard leaves.
  const [focused, setFocused] = useState(false)
  const [chatFocused, setChatFocused] = useState(false)
  // On a phone the note, its chat and Distill each fill the screen, one at a time; every note opens on itself.
  const [shown, setShown] = useState<{ noteId: string; view: NoteView }>({ noteId, view: 'note' })
  const view = phone && shown.noteId === noteId ? (!mayChangeBinder && shown.view === 'distill' ? 'chat' : shown.view) : 'note'
  const chooseView = (next: NoteView) => {
    // The box being left behind may not say it lost focus.
    setFocused(false)
    setChatFocused(false)
    setShown({ noteId, view: next })
    if (next !== 'note') chooseSide(next)
  }
  // Asked for from another screen (Home's proposed cards, a Proposed mark in the note): Distill, open.
  useDistillAsked(noteId, () => {
    if (!mayChangeBinder) return
    chooseSide('distill')
    if (phone) {
      setListFor(undefined)
      chooseView('distill')
    } else {
      change({ sideOpen: true })
      if (focus === 'note') setFocus('none')
    }
  })
  // The one you picked, else one that's listening, else one you set up yourself, else one that says it distills.
  const chosen = agents.find((a) => a.id === distiller)
    ?? agents.find((a) => isOnline(a))
    ?? agents.find((a) => a.owner.toLowerCase() === login?.toLowerCase())
    ?? agents.find((a) => a.skills.some((s) => /distill/i.test(s)))
    ?? agents[0]
  const { discardIfEmpty } = store

  // Leaving a note you never wrote in throws it away, as Notes on the Mac does: for another note, or for another screen.
  const previous = useRef(noteId)
  const staying = useRef(false)
  useEffect(() => {
    if (previous.current !== noteId) discardIfEmpty(previous.current)
    previous.current = noteId
  }, [noteId, discardIfEmpty])
  useEffect(() => {
    staying.current = true
    return () => {
      staying.current = false
      // In development the screen is set up, torn down and set up again at once: only one that stays gone counts.
      window.setTimeout(() => { if (!staying.current) discardIfEmpty(previous.current) }, 0)
    }
  }, [discardIfEmpty])

  const editor = useRef<EditorHandle>(null)
  const [raw, setRaw] = useState(() => {
    try {
      return window.localStorage.getItem('binders-hub-raw') === '1'
    } catch {
      return false
    }
  })
  const showRaw = (on: boolean) => {
    setRaw(on)
    try {
      window.localStorage.setItem('binders-hub-raw', on ? '1' : '0')
    } catch {
      // For this tab only.
    }
  }

  // A reader's note opens read-only; so does a locked one for whoever the lock stops.
  const mayChange = useMayChange(note ?? { id: noteId }) && mayChangeBinder
  const writing = phone && focused && view === 'note'
  useKeyboardRoom(writing || (phone && chatFocused && view === 'chat'))
  if (!note) return null

  const binder = binders.find((b) => b.id === note.binderId)
  const trail: string[] = []
  let folder = folders.find((f) => f.id === note.folderId)
  while (folder) {
    trail.unshift(folder.name)
    folder = folders.find((f) => f.id === folder!.parentId)
  }
  const path = ['notes', binder?.name ?? '', ...trail].map(slug).join('/') + `/${slug(note.title)}.md`
  const toggleOwnSet = () => void attempt(() => call('PUT', `/api/notes/${note.id}/change-set`, { changeSet: ownSet ? 'shared' : 'own' })).then((done) => { if (done !== undefined) toast(ownSet ? 'This note’s work joins the open change set.' : 'This note’s work gets its own change set.') })
  const toggleWorkMode = () => void attempt(() => call('PUT', `/api/notes/${note.id}/work-mode`, { workMode: oneCard ? 'card-per-item' : 'one-card' })).then((done) => { if (done !== undefined) toast(oneCard ? 'What Distill finds here becomes a card each.' : 'This note is one card, with what Distill finds as its parts.') })
  const workModeItem = { label: oneCard ? 'A card for each item' : 'One card for the note', icon: oneCard ? <ListChecks size={14} /> : <Layers size={14} />, onSelect: toggleWorkMode }
  const deleteThis = () => {
    // The note next to it in the same binder opens, else the first anywhere.
    const rest = store.current().notes.filter((n) => n.id !== note.id)
    const next = rest.find((n) => n.binderId === note.binderId && n.folderId === note.folderId) ?? rest.find((n) => n.binderId === note.binderId) ?? rest[0]
    onDeleted(note.id)
    store.deleteNote(note.id)
    go({ screen: 'notes', id: next?.id })
  }

  const showTree = phone ? listOpen : focus === 'none' && layout.treeOpen
  // On a phone the note stays drawn (so its place and its caret are kept) and is hidden while its chat or Distill shows.
  const showNote = phone || focus !== 'chat'
  const showSide = phone ? !listOpen && view !== 'note' : focus === 'chat' || (focus === 'none' && layout.sideOpen)
  const panel = phone && view !== 'note' ? view : side
  const views = phone && !listOpen
  const columns = phone || focus === 'note' ? 'minmax(0, 1fr)' : focus === 'chat' ? 'minmax(0, 1fr)'
    : [showTree ? `${layout.tree}px` : '', 'minmax(0, 1fr)', showSide ? (layout.wide ? 'minmax(360px, 50%)' : `${layout.side}px`) : ''].filter(Boolean).join(' ')

  return (
    <div className={`notes${focus !== 'none' ? ` focus-${focus}` : ''}${popped ? ' popped' : ''}${listOpen ? ' list-open' : ''}${views ? ' views' : ''}${!phone && !showTree ? ' tree-hidden' : ''}${!phone && !showSide ? ' side-hidden' : ''}`} style={{ gridTemplateColumns: columns }}>
      {showTree && <NoteTree currentId={note.id} />}
      {views && <NoteViews view={view} onChange={chooseView} waiting={fresh.length} noDistill={!mayChangeBinder} />}

      {showNote && <article className="note" hidden={phone && view !== 'note'}>
        {showTree && !phone && <div className="resize-handle" onPointerDown={drag('tree')} role="separator" aria-orientation="vertical" aria-label="Resize the notes list" />}
        <NoteMeta noteId={note.id} trail={[binder?.name, ...trail].join(' / ')} where={`${space || 'notes'}/${path}`}>
          {phone ? (
            <>
              {focus === 'none' && <button type="button" className="note-back" onClick={() => setListFor(listOpen ? undefined : note.id)} aria-expanded={listOpen} aria-label={listOpen ? 'Hide the notes list' : 'Show the notes list'}><ChevronLeft size={18} /> Specs</button>}
              <NoteControls note={note} mayChange={mayChange} more={mayChangeBinder ? [
                { label: scheduled ? `Schedules (${scheduled})` : 'Schedule it', icon: <CalendarClock size={14} />, onSelect: () => setScheduling(true) },
                { label: ownSet ? 'Join the open change set' : 'Give it its own change set', icon: <GitPullRequest size={14} />, onSelect: toggleOwnSet },
                workModeItem,
                { separator: true },
                { label: 'Delete this note', icon: <Trash2 size={14} />, danger: true, confirm: 'Delete this note for good?', onSelect: deleteThis },
              ] : []} />
            </>
          ) : (
            <span className="view-buttons">
              {/* What the note is and what's done to it, then how the screen is laid out; the rare things in its ⋯. */}
              <NoteControls note={note} mayChange={mayChange} bar
                flags={mayChangeBinder && (scheduled > 0 || ownSet || !oneCard) ? (
                  <>
                    {scheduled > 0 && <button type="button" className="note-flag" onClick={() => setScheduling(true)} title="Run as a card on a timer. Press to see its schedules"><CalendarClock size={13} aria-hidden="true" /> Scheduled</button>}
                    {ownSet && <span className="note-flag" title="This note’s work gets a change set of its own"><GitPullRequest size={13} aria-hidden="true" /> Own change set</span>}
                    {!oneCard && <span className="note-flag" title="What Distill finds in this note becomes a card each, not parts of one card"><ListChecks size={13} aria-hidden="true" /> A card per item</span>}
                  </>
                ) : undefined}
                more={[
                  ...(mayChangeBinder ? [
                    { label: scheduled ? `Schedules (${scheduled})` : 'Schedule it', icon: <CalendarClock size={14} />, onSelect: () => setScheduling(true) },
                    { label: ownSet ? 'Join the open change set' : 'Give it its own change set', icon: <GitPullRequest size={14} />, onSelect: toggleOwnSet },
                    workModeItem,
                  ] : []),
                  ...(!popped ? [{ label: 'Open in a window of its own', icon: <ExternalLink size={14} />, onSelect: () => popOut('note', note.id) }] : []),
                  ...(mayChangeBinder ? [{ separator: true as const }, { label: 'Delete this note', icon: <Trash2 size={14} />, danger: true, confirm: 'Delete this note for good? Press again', onSelect: deleteThis }] : []),
                ]}>
                <span className="note-layout-buttons">
                  {focus === 'none' && <button type="button" className="icon-button" onClick={() => change({ treeOpen: !layout.treeOpen })} title={layout.treeOpen ? 'Hide the notes list' : 'Show the notes list'} aria-label={layout.treeOpen ? 'Hide the notes list' : 'Show the notes list'}><PanelLeft size={16} /></button>}
                  {focus === 'none' && <button type="button" className="icon-button" onClick={() => change({ sideOpen: !layout.sideOpen })} title={layout.sideOpen ? 'Hide the chat and Distill' : 'Show the chat and Distill'} aria-label={layout.sideOpen ? 'Hide the side panel' : 'Show the side panel'}><PanelRight size={16} /></button>}
                  {!popped && <button type="button" className="icon-button" onClick={() => setFocus(focus === 'note' ? 'none' : 'note')} title={focus === 'note' ? 'Leave full screen (Esc)' : 'Full screen'} aria-label={focus === 'note' ? 'Leave full screen' : 'Full screen'}>{focus === 'note' ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>}
                </span>
              </NoteControls>
            </span>
          )}
        </NoteMeta>
        <CameThrough noteId={note.id} />
        {note.locked && !mayChange && <p className="note-locked"><Lock size={13} /> Locked by @{note.locked.by}.{mayChangeBinder && ' Use the versions button to propose a change for review.'}</p>}
        <SpecStrip noteId={note.id} />
        {mayChange && !phone && <Toolbar editor={editor} raw={raw} onRaw={showRaw} />}
        <NoteEditor key={`${note.id}:${mayChange ? 'edit' : 'read'}`} noteId={note.id} binderId={note.binderId} folderId={note.folderId} editor={editor} raw={raw} readOnly={!mayChange} onFocusChange={setFocused} />
        {mayChange && writing && <Toolbar editor={editor} raw={raw} onRaw={showRaw} onDone={() => editor.current?.view()?.contentDOM.blur()} />}
        {!writing && <Backlinks noteId={note.id} title={note.title} />}
      </article>}

      {showSide && <aside className={`distill${phone ? ' view' : ''}`} aria-label={phone ? (panel === 'chat' ? 'Chat about the note' : 'Distill the note') : 'Beside the note'}>
        {!phone && focus === 'none' && <div className="resize-handle" onPointerDown={drag('side')} onDoubleClick={() => change({ wide: !layout.wide })} role="separator" aria-orientation="vertical" aria-label="Resize the side panel" />}
        {!phone && <div className="side-head">
          <div className="tabs side-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={side === 'chat'} onClick={() => chooseSide('chat')}><MessageSquare size={14} aria-hidden="true" /> Chat</button>
            {mayChangeBinder && <button type="button" role="tab" aria-selected={side === 'distill'} onClick={() => chooseSide('distill')}><Sparkles size={14} aria-hidden="true" /> Distill{fresh.length > 0 && <i className="waiting num">{fresh.length}</i>}</button>}
          </div>
          {focus === 'none' && <button type="button" className="icon-button" onClick={() => change({ wide: !layout.wide })} title={layout.wide ? 'Narrower' : 'Wider'} aria-label={layout.wide ? 'Narrower' : 'Wider'}>{layout.wide ? <ChevronsRight size={16} /> : <ChevronsLeft size={16} />}</button>}
          {!popped && <button type="button" className="icon-button" onClick={() => { chooseSide('chat'); setFocus(focus === 'chat' ? 'none' : 'chat') }} title={focus === 'chat' ? 'Leave full screen (Esc)' : 'Chat full screen'} aria-label={focus === 'chat' ? 'Leave full screen' : 'Chat full screen'}>{focus === 'chat' ? <Minimize2 size={16} /> : <Maximize2 size={16} />}</button>}
          {!popped && <button type="button" className="icon-button" onClick={() => popOut('chat', note.id)} title="Chat in a window of its own" aria-label="Pop out the chat"><ExternalLink size={16} /></button>}
        </div>}
        {!phone && focus === 'chat' && <p className="chat-about">About <a href={href({ screen: 'notes', id: note.id })} onClick={() => setFocus('none')}>{note.title}</a></p>}
        {panel === 'chat' ? <NoteChat key={note.id} note={note} agents={agents} initial={chosen} onFocusChange={setChatFocused} /> : <>
        <header className="distill-head">
          <h2><Sparkles size={16} aria-hidden="true" /> Distill</h2>
          <button type="button" className="button primary small" onClick={() => chosen && void attempt(() => store.distill(note.id, chosen.id))} disabled={distilling || !chosen}>
            {distilling ? 'Reading…' : items.length || proposals.length ? 'Distill again' : 'Distill'}
          </button>
        </header>
        {agents.length ? (
          <label className="distill-with">
            <AgentAvatar agent={chosen} size={18} />
            <select id="distiller" value={chosen?.id ?? ''} onChange={(e) => setDistiller(e.target.value)} disabled={distilling}>
              {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
            reads the whole spec and proposes its work, leaving out what’s on the board.
          </label>
        ) : (
          <p className="distill-with">Set up an agent in <a href={href({ screen: 'agents' })}>Agents</a>, and it can distill this spec into work items.</p>
        )}
        {mayChangeBinder && <TargetBranch noteId={note.id} base={base} />}
        {mayChangeBinder && <SetName noteId={note.id} name={setName} />}
        {distillCard && distilling && <DistillStatus card={distillCard} />}

        {items.length > 0 && (
          <div className="note-progress">
            <div className="segments">
              {stages.filter((s) => s.id !== 'proposed').map((s) => {
                const n = items.filter((i) => i.stage === s.id).length
                return n ? <motion.i key={s.id} layout className={stageTone[s.id]} style={{ flexGrow: n }} title={`${s.title}: ${n}`} transition={spring} /> : null
              })}
            </div>
            <p className="num">
              {items.length} on the board · {items.filter((i) => i.stage === 'working').length} being worked · {items.filter((i) => i.stage === 'live').length} done
            </p>
          </div>
        )}

        <div className="proposals">
          {fresh.length > 1 && (
            <div className="proposals-head">
              <span>{oneCard ? (byChange ? `${fresh.length} parts, in ${cardsMade} cards` : `${fresh.length} parts of this spec’s card`) : `${fresh.length} proposed`}</span>
              <span className="proposals-all">
                {oneCard
                  ? <button className="button small primary" onClick={() => void attempt(() => store.acceptReading(note.id)).then((made) => { if (made?.[0]) toast(byChange ? `On the board as ${made.filter((c) => !c.parent).length} cards.` : 'On the board as one card, with its parts.', { action: { label: 'Open', run: () => openItem(made[0].id) } }) })}>{byChange ? `Accept as ${cardsMade} cards` : 'Accept as one card'}</button>
                  : <button className="text-button" onClick={() => void (async () => { for (const p of fresh) await attempt(() => store.acceptProposal(p.id)) })()}>Accept all</button>}
                <button className="text-button" onClick={() => { for (const p of fresh) store.dismissProposal(p.id) }}>Dismiss all</button>
              </span>
            </div>
          )}
          {fresh.length > 0 && <p className="proposals-kept faint">What nobody accepts or dismisses goes after {proposalKeptDays} days, and Distill again replaces it.</p>}
          <AnimatePresence initial={false}>
            {proposals.map((p) => {
              const by = allAgents.find((a) => a.id === p.by)
              const meant = allAgents.find((a) => a.id === p.meantFor)
              return (
                <motion.div key={p.id} layout className={`proposal-card ${p.state}`} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={spring}>
                  <div className="card-top">
                    {by && <AgentAvatar agent={by} size={18} />}
                    {meant && <span className="faint">for {meant.name}</span>}
                    <span className="size">{p.size}</span>
                  </div>
                  <h3>{p.title}</h3>
                  {p.fromNoteId && <span className="faint proposal-from-note">From “{fromTitles[p.fromNoteId]}”</span>}
                  <q>{p.quote}</q>
                  {p.state === 'new' ? (
                    <div className="proposal-actions">
                      <button className={`mini-button${oneCard && fresh.length > 1 ? '' : ' primary'}`} title={oneCard && fresh.length > 1 ? 'A card of its own, not a part of the note’s card' : undefined} onClick={() => void attempt(() => store.acceptProposal(p.id))}><Check size={12} strokeWidth={3} /> {oneCard && fresh.length > 1 ? 'Its own card' : 'Accept'}</button>
                      <button className="mini-button" onClick={() => store.dismissProposal(p.id)}><X size={12} strokeWidth={3} /> Dismiss</button>
                    </div>
                  ) : (
                    <button className="on-board" onClick={() => p.cardId && openItem(p.cardId)}>
                      <Check size={12} strokeWidth={3} /> On the board
                    </button>
                  )}
                </motion.div>
              )
            })}
          </AnimatePresence>
          {!proposals.length && !distilling && <EmptyState compact icon={<Sparkles size={18} />} title="Nothing proposed yet" line="Distill reads this spec into work items, each with who it’s for. Nothing reaches the board until you accept it." />}
        </div>
        </>}
      </aside>}
      <AnimatePresence>{scheduling && <ScheduleDialog key="schedule" noteId={note.id} onClose={() => setScheduling(false)} />}</AnimatePresence>
    </div>
  )
}

/**
 * The line over a note: where it is, who edited it and when, and whether it's saved. All of it changes as you type.
 * "Saved" is the word; its commit, branch and file are a hover or a press away, for whoever wants them.
 */
function NoteMeta({ noteId, trail, where, children }: { noteId: string; trail: string; /** The note's file in the notes repo. */ where: string; children: ReactNode }) {
  const note = useHub((state) => state.notes.find((n) => n.id === noteId))
  const binder = useHub((state) => state.binders.find((b) => b.id === note?.binderId))
  const connection = useHub((state) => state.sync.connection)
  const [detail, setDetail] = useState(false)
  if (!note) return null
  // The hub pushes a binder's notes to its repo unless that's turned off, or there's no repo.
  const toGitHub = !!binder?.repo && binder.notes !== false
  const committed = !!note.commit && !note.committing
  const branch = binder?.notesBranch || 'binders-notes'
  const about = [
    committed ? `Commit ${note.commit}.` : 'Not committed to the notes repo yet: the hub does it once typing pauses.',
    toGitHub ? `Goes to ${binder!.repo}, on branch ${branch}.` : 'Kept in the hub: this binder has no repo for its notes.',
    `File: ${where}`,
  ].join(' ')
  return (
    <>
      <div className="note-meta">
        <span className="trail">{trail}</span>
        <EditedAt note={note} />
        <span className="note-saved">
          {note.saving ? (
            connection === 'live' ? <><LoaderCircle size={12} className="spin" /> Saving</> : <span className="pending" title="Kept in this browser, and sent when the hub is back">Waiting for the hub</span>
          ) : (
            <button type="button" className={`note-saved-button${!committed && toGitHub ? ' pending' : ''}`} aria-expanded={detail} aria-controls="note-saved-detail" title={about} onClick={() => setDetail((was) => !was)}>
              <Check size={12} /> {!committed && toGitHub ? 'Saved, not on GitHub yet' : 'Saved'}
            </button>
          )}
        </span>
        <span className="note-editors">
          {note.editors.map((e) => <Who key={e} id={e} size={22} />)}
        </span>
        {children}
      </div>
      {detail && <p id="note-saved-detail" className="note-path mono">{about}</p>}
    </>
  )
}

/** The work from this note at its words: cards with their number and stage, and what Distill proposed. */
function workOf(state: State, noteId: string): WorkMark[] {
  const note = state.notes.find((n) => n.id === noteId)
  return [
    ...(note?.work ?? []).map((w) => {
      const card = state.cards.find((c) => c.id === w.itemId)
      return { quote: w.quote, kind: 'card' as const, label: (card && cardNumber(card)) ?? (card ? chipTitle(card.title) : 'card'), tone: card ? stageTone[card.stage] : 'faint', stage: card ? stages.find((s) => s.id === card.stage)?.title : undefined, itemId: card?.id }
    }),
    ...state.proposals.filter((p) => p.noteId === noteId && p.state === 'new').map((p) => ({ quote: p.quote, kind: 'proposed' as const, label: 'Proposed' })),
  ]
}

// New marks make the editor work them out again, so they're only new when something in them is.
const sameWork = (a: WorkMark[], b: WorkMark[]) => a.length === b.length && a.every((mark, index) => sameValues(mark, b[index]))

interface EditorProps {
  noteId: string
  binderId: string
  folderId?: string
  editor: RefObject<EditorHandle | null>
  raw: boolean
  readOnly?: boolean
  onFocusChange?: (focused: boolean) => void
}

/**
 * What stands where the note will be while its text comes from the hub: nothing at first, so a note that's quick doesn't
 * flash, then a faint word. The editor is not here: it would send what's typed in it as the whole note.
 */
function NoteLoading({ failed, offline, again }: { failed: boolean; offline: boolean; again: () => void }) {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = window.setTimeout(() => setLate(true), 200)
    return () => window.clearTimeout(timer)
  }, [])
  if (offline) return <div className="note-loading"><EmptyState compact icon={<CloudOff size={18} />} title="This note isn’t on this device yet. It loads when you’re back online." /></div>
  if (failed) return <div className="note-loading" role="alert"><EmptyState compact icon={<CircleAlert size={18} />} title="This note couldn’t be loaded." action={<button type="button" className="button small" onClick={again}>Try again</button>} /></div>
  // The note's shape while its words come: a title and a few lines.
  return late ? <div className="note-loading" role="status"><span className="sr-only">Loading…</span><Skeleton width="55%" height={30} /><Skeleton lines={4} height={14} /></div> : null
}

/**
 * The note itself. Once its document is here the editor keeps its own text, so a keystroke goes no further than this.
 * The editor is made only once the note's text is here, and then stays for that note, even if a snapshot from the hub
 * brings the note back without its text: it has the text, and is never shown an empty one.
 */
const NoteEditor = memo(function NoteEditor({ noteId, binderId, folderId, editor, raw, readOnly, onFocusChange }: EditorProps) {
  const store = useActions()
  const { openItem } = useUI()
  const may = useMayChangeBinder()
  const live = useLiveNote(noteId)
  const { text: here, failed, again } = useNoteText(noteId)
  const offline = useHub((state) => state.sync.connection === 'offline')
  // The last text this editor had, with the note it's of: a text is never shown for any note but its own.
  const kept = useRef<{ noteId: string; text: string }>(undefined)
  if (here !== undefined) kept.current = { noteId, text: here }
  const text = kept.current?.noteId === noteId ? kept.current.text : undefined
  const work = useHub((state) => workOf(state, noteId), sameWork)
  const marks = useMemo<Marks>(() => ({
    work,
    open: openItem,
    distill: () => openOnDistill(noteId),
    menu: (itemId, event) => {
      const card = store.current().cards.find((c) => c.id === itemId)
      if (card) openMenu(event, cardMenuItems(card, store, openItem, undefined, may))
    },
  }), [work, openItem, store, noteId, may])
  // What [[links]] reach: the notes by title. One that isn't there yet is made beside this note.
  const links = useMemo(() => ({
    titles: () => store.current().notes.map((n) => n.title),
    exists: (title: string) => store.current().notes.some((n) => n.title.toLowerCase() === title.toLowerCase()),
    open: (title: string) => {
      const found = store.current().notes.find((n) => n.title.toLowerCase() === title.toLowerCase())
      // A reader follows a link to a note that's there; one that isn't would have to be written.
      if (found || may) go({ screen: 'notes', id: found ? found.id : store.addNote(binderId, folderId, `# ${title}\n\n`) })
    },
  }), [store, binderId, folderId, may])
  if (text === undefined) return <NoteLoading failed={failed} offline={offline} again={again} />
  return <MarkdownEditor ref={editor} noteId={noteId} text={text} live={live} onChange={(next, changes) => { kept.current = { noteId, text: next }; store.editNote(noteId, next, changes) }} links={links} marks={marks} raw={raw} readOnly={readOnly} onFocusChange={onFocusChange} />
})

/**
 * Notes that link here: each with its title, and the line that does when it's known. A note held whole has it at once;
 * one without its text has it from the hub, which is asked when the notes that link here change.
 */
function backlinksTo(state: State, noteId: string, title: string) {
  const wanted = title.toLowerCase()
  return state.notes
    .filter((n) => n.id !== noteId && linksOf(n).includes(wanted))
    .map((n) => {
      const text = textOf(n)
      return { id: n.id, title: n.title, line: text === undefined ? undefined : lineLinking(text, wanted) }
    })
}

/** The first line of a text with a link to this title, without what starts a list item, a quote or a heading. */
const lineLinking = (text: string, wanted: string) => text.split('\n').find((l) => linksIn(l).some((t) => t.toLowerCase() === wanted))?.replace(/^[-*>#\s]+/, '') ?? ''

type Backlink = ReturnType<typeof backlinksTo>[number]
const sameBacklinks = (a: Backlink[], b: Backlink[]) => a.length === b.length && a.every((link, index) => sameValues(link, b[index]))

const Backlinks = memo(function Backlinks({ noteId, title }: { noteId: string; title: string }) {
  const backlinks = useHub((state) => backlinksTo(state, noteId, title), sameBacklinks)
  // The lines of notes whose text isn't here come from the hub, for the notes that link here as they are now.
  const linking = backlinks.map((l) => l.id).join()
  const unread = backlinks.some((l) => l.line === undefined)
  const [asked, setAsked] = useState<{ noteId: string; title: string; linking: string; lines: Record<string, string> }>()
  useEffect(() => {
    if (!unread) return
    let gone = false
    call<{ notes?: { id: string; line: string }[] }>('GET', `/api/notes/${encodeURIComponent(noteId)}/backlinks`).then(
      (answer) => {
        if (!gone) setAsked({ noteId, title, linking, lines: Object.fromEntries((answer.notes ?? []).map((n) => [n.id, n.line])) })
      },
      () => undefined,
    )
    return () => {
      gone = true
    }
  }, [noteId, title, linking, unread])
  const lines = asked && asked.noteId === noteId && asked.title === title ? asked.lines : {}
  return (
    <section className="backlinks" aria-label="Linked mentions">
      <h2>Linked mentions <span className="num">{backlinks.length}</span></h2>
      {backlinks.map((from) => (
        <a key={from.id} href={href({ screen: 'notes', id: from.id })} className="backlink">
          <b>{from.title} <ArrowUpRight size={12} /></b>
          <span>{(from.line ?? lines[from.id] ?? '').replace(/\[\[([^\]|]+)(\|([^\]]*))?\]\]/g, (_m, t: string, _a, alias?: string) => alias || t)}</span>
        </a>
      ))}
      {!backlinks.length && <p>No note links here yet. Type [[{title}]] in another note to link it.</p>}
    </section>
  )
})

/**
 * A Distill on its way: who's reading the note, or who it waits for. An agent like Claude Code only calls Binders when
 * asked, so when the one it's meant for isn't listening, this says what to tell it, and the request can be called off.
 */
function DistillStatus({ card }: { card: Card }) {
  const store = useActions()
  const agents = useHub((state) => state.agents)
  usePresence()
  const { openItem } = useUI()
  const [copied, setCopied] = useState(false)
  const taken = !!card.agentId
  const agent = agents.find((a) => a.id === (card.agentId ?? card.meantFor))
  const listening = agent ? (isModelAgent(agent) ? modelReady(agent) : isOnline(agent)) : agents.some((a) => !a.revoked && isOnline(a))
  const name = agent?.name ?? 'an agent'
  const copy = async () => {
    await navigator.clipboard.writeText(cardPrompt(card.id)).catch(() => {})
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }
  return (
    <div className={`distill-status${!taken && !listening ? ' stuck' : ''}`}>
      {(taken || listening) && <span className="shimmer" />}
      <p>
        <b>{taken ? `${name} is reading it` : `Waiting for ${name} to take it`}</b>
        {card.doing ? `: ${card.doing}` : ''}
        <span className="faint"> · asked {ago(card.createdAt) === 'now' ? 'just now' : `${ago(card.createdAt)} ago`}</span>
      </p>
      {!taken && !listening && (
        <p className="distill-hint">
          Its runner isn’t running. In Claude Code (or wherever it runs), paste this:
          <code>{cardPrompt(card.id)}</code>
        </p>
      )}
      <div className="distill-actions">
        {!taken && !listening && <button className="mini-button primary" onClick={() => void copy()}>{copied ? 'Copied' : 'Copy what to say'}</button>}
        <button className="mini-button" onClick={() => openItem(card.id)}>Open the card</button>
        {!taken && <button className="mini-button" onClick={() => store.deleteCard(card.id)}>Call it off</button>}
      </div>
    </div>
  )
}

/** When the note last changed and who changed it: "Edited 5m ago by ana", the full date and time on hover. */
function EditedAt({ note }: { note: { editedAt: string; editedBy?: string; editors: string[] } }) {
  const agents = useHub((state) => state.agents)
  useClock()
  if (Number.isNaN(Date.parse(note.editedAt))) return null
  const when = ago(note.editedAt)
  const phrase = when === 'now' ? 'just now' : /^\d/.test(when) ? `${when} ago` : `on ${when}`
  const by = note.editedBy ?? (note.editors.length === 1 ? note.editors[0] : undefined)
  const full = new Date(note.editedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return <time className="note-edited" dateTime={note.editedAt} title={`Last edited ${full}`}>Edited {phrase}{by ? ` by ${nameFor({ agents }, by)}` : ''}</time>
}

/**
 * The change set a note's work goes to, by name: every note given the same name (a release, say) has its pull requests in
 * one set, made with that name. Its open pull requests waiting in another set that's assembling move there too. Empty:
 * the set that's open, or its own.
 */
function SetName({ noteId, name }: { noteId: string; name: string }) {
  const [value, setValue] = useState(name)
  useEffect(() => setValue(name), [name])
  const save = () => {
    const next = value.trim()
    if (next === name) return
    void attempt(() => call<{ moved: number }>('PUT', `/api/notes/${noteId}/set-name`, { name: next || null })).then((done) => {
      if (done === undefined) return setValue(name)
      const moved = done?.moved ? `, with its ${done.moved} open pull request${done.moved === 1 ? '' : 's'}` : ''
      toast(next ? `This note’s work goes to the change set “${next}”${moved}.` : `This note’s work joins the open change set${moved}.`)
    })
  }
  return (
    <label className="distill-base">
      <span>Change set</span>
      <input value={value} onChange={(e) => setValue(e.target.value)} onBlur={save} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} placeholder="The one that’s open" aria-label="Change set for this note’s work, by name" spellCheck={false} maxLength={60} />
    </label>
  )
}

/**
 * The branch a note's work goes to, set as it's distilled: its cards start from it and their pull requests go to it, in
 * each repo that has it. Empty: each repo's default branch.
 */
function TargetBranch({ noteId, base }: { noteId: string; base: string }) {
  const [value, setValue] = useState(base)
  useEffect(() => setValue(base), [base])
  const save = () => {
    const next = value.trim()
    if (next === base) return
    void attempt(() => call('PUT', `/api/notes/${noteId}/base`, { base: next || null })).then((done) => {
      if (done !== undefined) toast(next ? `This note’s work goes to ${next}, where a repo has it.` : 'This note’s work goes to each repo’s default branch.')
      else setValue(base)
    })
  }
  return (
    <label className="distill-base">
      <span>Target branch</span>
      <input value={value} onChange={(e) => setValue(e.target.value)} onBlur={save} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur() }} placeholder="Each repo’s default" aria-label="Target branch for this note’s work" spellCheck={false} autoCapitalize="off" maxLength={100} />
    </label>
  )
}

/** A card's title short enough for the chip beside its words: cut at a word, with an ellipsis, never mid-word. */
function chipTitle(title: string, most = 24) {
  if (title.length <= most) return title
  const cut = title.slice(0, most)
  const space = cut.lastIndexOf(' ')
  return `${(space > most / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/**
 * Over a spec: how much of it is written, a section at a time, and once its Why, What and Done when are, the way to
 * Distill it into work. Nothing over a note that isn't a spec.
 */
function SpecStrip({ noteId }: { noteId: string }) {
  // Its own reading of the note's words, so it follows the typing without the page drawing again for each key.
  const progress = useHub((state) => {
    const found = state.notes.find((n) => n.id === noteId)
    return JSON.stringify(specProgress(found ? textOf(found) : undefined) ?? null)
  })
  const parsed = JSON.parse(progress) as ReturnType<typeof specProgress> | null
  return <SpecStripView noteId={noteId} progress={parsed ?? undefined} />
}

function SpecStripView({ noteId, progress }: { noteId: string; progress: ReturnType<typeof specProgress> }) {
  if (!progress) return null
  // Why, What and Done when make it ready; Not now is there for what's left out, and needn't be written.
  const must = progress.sections.filter((s) => s.name !== 'Not now')
  const done = must.filter((s) => s.written).length
  return (
    <div className={`spec-strip${progress.ready ? ' ready' : ''}`} role="group" aria-label="This spec">
      <span className="spec-kind"><ScrollText size={13} aria-hidden="true" /> Spec</span>
      <ol className="spec-sections">
        {progress.sections.map((s) => (
          <li key={s.name} className={[s.written ? 'written' : '', s.name === 'Not now' ? 'optional' : ''].filter(Boolean).join(' ') || undefined} title={s.name === 'Not now' ? 'Optional: what’s left out on purpose' : undefined}>
            <i aria-hidden="true">{s.written ? <Check size={10} strokeWidth={3} /> : null}</i>
            {s.name}<span className="sr-only">{s.written ? ', written' : s.name === 'Not now' ? ', optional' : ', not written yet'}</span>
          </li>
        ))}
      </ol>
      <span className="spec-count num">{progress.ready ? 'Ready' : `${done} of ${must.length}`}</span>
      {progress.ready
        ? <button type="button" className="button small primary spec-distill" onClick={() => openOnDistill(noteId)}><Sparkles size={13} aria-hidden="true" /> Distill it</button>
        : <span className="spec-hint">Write its Why, What and Done when, then Distill it.</span>}
    </div>
  )
}
