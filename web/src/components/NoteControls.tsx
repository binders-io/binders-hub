import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { BookMarked, Ellipsis, History, Link2, Lock, LockOpen, Send, Sparkles } from 'lucide-react'
import { guideMost } from '../../../shared/guide.ts'
import { lineDiff, fromMarkdown, type Note, type NoteProposal } from '../../../shared/notes.ts'
import { call } from '../data/api'
import { spaceHeaders, spaceHref } from '../data/space'
import { useActions, useHub, useNoteText } from '../data/store'
import { sizeOf, textOf } from '../data/noteText'
import { openMenuUnder, type MenuItem } from './ContextMenu'
import { Dialog } from './Dialog'
import { MenuButton } from '../kit'
import { href } from '../route'
import { attempt, failure, toast } from './Toast'
import { useMayChangeBinder } from '../screens/settings/access'
import { Who, ago } from './bits'
import { askAccess, knownAccess } from './noteAccess'
import { askSendTargets, knownSendTargets } from './sendTargets'

// What's kept around a note: its lock, its versions, what's proposed for it while it's locked, and whether it's the
// guide every agent in its binder reads first.

/** Puts a note's link on the clipboard, and says so. */
export const copyNoteLink = (id: string) => {
  const link = new URL(href({ screen: 'notes', id }), window.location.href).toString()
  void navigator.clipboard.writeText(link).then(() => toast('Link copied.'), () => failure('Couldn’t copy the link.'))
}

/** Whether you may change a note. Only a locked one needs asking, and until the hub says (once a visit), you may not. */
export function useMayChange(note: Pick<Note, 'id' | 'locked'>) {
  const by = note.locked?.by
  const key = `${note.id}:${by ?? ''}`
  const [known, setKnown] = useState<{ key: string; may: boolean }>()
  useEffect(() => {
    if (!by) return
    let gone = false
    void askAccess(note.id, by).then((may) => {
      if (!gone) setKnown({ key, may })
    }, () => undefined)
    return () => { gone = true }
  }, [note.id, by, key])
  if (!by) return true
  return known?.key === key ? known.may : knownAccess(note.id, by) ?? false
}

// Sending a note to another of your Binders, and summing it up: what a note's ⋯ menu adds, on a phone and in the list.

export interface SendTarget {
  id: string
  name: string
  personal: boolean
}

/** The Binders a note can go to: your others. The hub says which, as it knows which you're in. */
export function useSendTargets() {
  const [targets, setTargets] = useState<SendTarget[]>(knownSendTargets)
  useEffect(() => {
    let gone = false
    void askSendTargets().then((found) => { if (!gone) setTargets(found) })
    return () => { gone = true }
  }, [])
  return targets
}

/** Where a note is in another Binder: that Binder's own address, on this hub. */
export const noteInBinder = (binder: string, id: string) => spaceHref(binder, `#/notes/${id}`)

/** Copies a note to another Binder, and says where it went: with Open, and when it's a second copy, that. */
export async function sendNote(note: Pick<Note, 'id'>, target: SendTarget) {
  const sent = await attempt(() => call<{ id: string; binder: string; binderName: string; again: boolean }>('POST', `/api/notes/${note.id}/send`, { binder: target.id }))
  if (!sent) return
  toast(sent.again ? `Sent to ${sent.binderName} again. It has two copies of this note now.` : `Sent to ${sent.binderName}.`, {
    action: { label: 'Open', run: () => window.location.assign(noteInBinder(sent.binder, sent.id)) },
  })
}

// The notes being summed up now, for a menu to say so.
const summing = new Set<string>()
const watchers = new Set<() => void>()
const watchSumming = (tell: () => void) => {
  watchers.add(tell)
  return () => { watchers.delete(tell) }
}
export const isSumming = (id: string) => summing.has(id)

/** Has the hub's model sum a note up: its summary goes in beside the words, and a toast says when it's there. */
export async function sumUp(note: Pick<Note, 'id'>) {
  if (summing.has(note.id)) return
  summing.add(note.id)
  watchers.forEach((tell) => tell())
  const done = await attempt(() => call('POST', `/api/notes/${note.id}/sum-up`))
  summing.delete(note.id)
  watchers.forEach((tell) => tell())
  if (done) toast('Summed up. The summary is in the note.')
}

/**
 * Whether a note has enough words to be worth summing up, and none of a summary yet. A note whose text isn't here can't
 * be told, and isn't offered: it's offered once it's been opened.
 */
export const canSumUp = (note: Pick<Note, 'text' | 'left'>) => {
  const text = textOf(note)
  return text !== undefined && text.replace(/^#[^\n]*\n?/, '').trim().split(/\s+/).length >= 25 && !text.includes('\n## Summary\n')
}

/** "Send to…" and "Sum it up" for a note's menu: each only when it can be done. */
export function sendAndSumItems(note: Pick<Note, 'id' | 'text' | 'left'>, targets: SendTarget[]): MenuItem[] {
  const working = isSumming(note.id)
  return [
    ...(targets.length ? [{ label: 'Send to…', icon: <Send size={14} />, submenu: targets.map((target) => ({ label: target.name, onSelect: () => void sendNote(note, target) })) }] : []),
    ...(canSumUp(note) || working ? [{ label: working ? 'Summing it up…' : 'Sum it up', icon: <Sparkles size={14} />, disabled: working, onSelect: () => void sumUp(note) }] : []),
  ]
}

const noProposals: NoteProposal[] = []

const whoIs = (id: string, agents: { id: string; name: string }[]) => agents.find((a) => a.id === id)?.name ?? `@${id}`

function Diff({ before, after }: { before: string; after: string }) {
  const lines = lineDiff(before, after)
  const changed = lines.some((l) => l.kind !== ' ')
  // The changes and a little around them: a long note's other lines aren't what's being decided.
  const near = (index: number) => lines.slice(Math.max(0, index - 2), index + 3).some((l) => l.kind !== ' ')
  const shown = lines.map((line, index) => ({ line, index })).filter(({ index }) => near(index))
  if (!changed) return <p className="faint">No differences.</p>
  return (
    <div className="note-diff mono" role="group" aria-label="What changes">
      {shown.map(({ line, index }, at) => (
        <div key={index}>
          {at > 0 && shown[at - 1].index !== index - 1 && <div className="d-line faint"><span className="d-sign"> </span><span className="d-text">…</span></div>}
          <div className={`d-line${line.kind === '+' ? ' add' : line.kind === '-' ? ' del' : ''}`}><span className="d-sign">{line.kind}</span><span className="d-text">{line.text}</span></div>
        </div>
      ))}
    </div>
  )
}

/** `now` is the note's text as it is now, undefined until it's here. */
function ProposalRow({ proposal, now, mayChange, agents }: { proposal: NoteProposal; now: string | undefined; mayChange: boolean; agents: { id: string; name: string }[] }) {
  // A reader reads what's suggested and what was said; they add nothing.
  const reads = !useMayChangeBinder()
  const [said, setSaid] = useState('')
  const open = proposal.state === 'open'
  const stale = open && now !== undefined && proposal.base !== now
  const decide = (accept: boolean) => void attempt(() => call('POST', `/api/note-proposals/${proposal.id}/decide`, { accept }))
  const comment = () => void attempt(() => call('POST', `/api/note-proposals/${proposal.id}/comments`, { text: said })).then((done) => { if (done) setSaid('') })
  return (
    <section className="note-proposal">
      <header className="note-proposal-head">
        <Who id={proposal.by} size={24} />
        <p><b>{whoIs(proposal.by, agents)}</b> <span className="faint">suggests{open ? '' : `, ${proposal.state} by ${whoIs(proposal.decidedBy ?? '', agents)}`}</span></p>
        <time className="faint" dateTime={proposal.at}>{ago(proposal.at)}</time>
      </header>
      <p className="note-proposal-why">{proposal.why}</p>
      <Diff before={proposal.base} after={proposal.text} />
      {proposal.comments.length > 0 && (
        <ol className="note-proposal-thread">
          {proposal.comments.map((c, index) => (
            <li key={index}>
              <Who id={c.by} size={20} />
              <div><p><b>{whoIs(c.by, agents)}</b> <time className="faint" dateTime={c.at}>{ago(c.at)}</time></p><p>{c.text}</p></div>
            </li>
          ))}
        </ol>
      )}
      {open && !reads && (
        <>
          <label className="field"><span className="field-label">Talk it over</span>
            <textarea id={`proposal-comment-${proposal.id}`} rows={2} value={said} onChange={(e) => setSaid(e.target.value)} />
          </label>
          {stale && <p className="field-hint">The note has changed since this was suggested, so accepting it would undo that. Ask for it to be suggested again.</p>}
          <div className="note-proposal-actions">
            <button type="button" className="button" disabled={!said.trim()} onClick={comment}>Comment</button>
            {mayChange && <button type="button" className="button" onClick={() => decide(false)}>Turn down</button>}
            {mayChange && <button type="button" className="button primary" disabled={stale || now === undefined} onClick={() => decide(true)}>Accept</button>}
          </div>
        </>
      )}
    </section>
  )
}

interface Commit {
  sha: string
  short: string
  at: string
  subject: string
}

function Versions({ note, now, mayChange, onPropose }: { note: Note; now: string | undefined; mayChange: boolean; onPropose: (text: string) => void }) {
  const reads = !useMayChangeBinder()
  const [commits, setCommits] = useState<Commit[]>()
  const [chosen, setChosen] = useState<{ sha: string; text: string }>()
  useEffect(() => {
    void call<{ commits: Commit[] }>('GET', `/api/notes/${note.id}/history`).then((r) => setCommits(r.commits), () => setCommits([]))
  }, [note.id, note.commit])
  const open = (sha: string) => void fetch(`/api/notes/${note.id}/at/${sha}`, { credentials: 'same-origin', headers: { 'x-binders': '1', ...spaceHeaders } }).then(async (r) => {
    if (r.ok) setChosen({ sha, text: fromMarkdown(await r.text()) })
  })
  if (!commits) return <p className="faint">Reading its versions…</p>
  if (!commits.length) return <p className="faint">No versions yet. One is saved shortly after each edit.</p>
  return (
    <div className="note-versions">
      <ol reversed>
        {commits.map((commit, index) => (
          <li key={commit.sha}>
            <button type="button" className={`note-version${chosen?.sha === commit.sha ? ' on' : ''}`} onClick={() => open(commit.sha)}>
              <b>v{commits.length - index}</b> <span>{commit.subject}</span> <span className="faint">{new Date(commit.at).toLocaleString()}</span>
            </button>
          </li>
        ))}
      </ol>
      {chosen && now === undefined && <p className="faint">Reading the note…</p>}
      {chosen && now !== undefined && (
        <div>
          <p className="faint">From that version to the note now:</p>
          <Diff before={chosen.text} after={now} />
          {chosen.text.trim() !== now.trim() && !reads && (
            mayChange
              ? <button type="button" className="button" onClick={() => void attempt(() => call('POST', `/api/notes/${note.id}/restore`, { sha: chosen.sha }))}>Go back to this version</button>
              : <button type="button" className="button" onClick={() => onPropose(chosen.text)}>Suggest going back to this version</button>
          )}
        </div>
      )}
    </div>
  )
}

function ProposeForm({ note, now, start, onDone }: { note: Note; now: string | undefined; start: string; onDone: () => void }) {
  const [text, setText] = useState(start)
  const [why, setWhy] = useState('')
  const send = () => void attempt(() => call('POST', `/api/notes/${note.id}/proposals`, { text, why })).then((done) => { if (done) onDone() })
  return (
    <div className="form">
      <label className="field"><span className="field-label">How it should read</span>
        <textarea id="proposal-text" className="mono" rows={12} value={text} onChange={(e) => setText(e.target.value)} />
      </label>
      <label className="field"><span className="field-label">Why</span>
        <textarea id="proposal-why" rows={2} value={why} onChange={(e) => setWhy(e.target.value)} />
      </label>
      <div className="note-proposal-actions">
        <button type="button" className="button" onClick={onDone}>Cancel</button>
        <button type="button" className="button primary" disabled={!why.trim() || now === undefined || text === now} onClick={send}>Suggest</button>
      </div>
    </div>
  )
}

/** A note's open proposals and its versions, in one place to review them. */
function NoteReview({ note, mayChange, onClose, opening }: { note: Note; mayChange: boolean; onClose: () => void; opening: 'proposals' | 'versions' }) {
  const proposals = useHub((state) => state.noteProposals ?? noProposals)
  const agents = useHub((state) => state.agents)
  const reads = !useMayChangeBinder()
  // The note as it is now, for what's compared with it: until it's here, nothing is.
  const { text: now } = useNoteText(note.id)
  const [tab, setTab] = useState(opening)
  const [proposing, setProposing] = useState<string>()
  const mine = proposals.filter((p) => p.noteId === note.id).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.at.localeCompare(a.at))
  return (
    <Dialog title={note.title || 'Untitled'} onClose={onClose} wide>
      {proposing !== undefined
        ? <ProposeForm note={note} now={now} start={proposing} onDone={() => { setProposing(undefined); setTab('proposals') }} />
        : (
          <>
            <div className="note-review-head">
              <div className="tabs note-review-tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === 'proposals'} onClick={() => setTab('proposals')}>Suggested changes{mine.some((p) => p.state === 'open') && <span className="count">{mine.filter((p) => p.state === 'open').length}</span>}</button>
                <button type="button" role="tab" aria-selected={tab === 'versions'} onClick={() => setTab('versions')}>Versions</button>
              </div>
              {note.locked && !mayChange && !reads && <button type="button" className="button small" disabled={now === undefined} onClick={() => now !== undefined && setProposing(now)}>Suggest a change</button>}
            </div>
            {tab === 'versions'
              ? <Versions note={note} now={now} mayChange={mayChange} onPropose={setProposing} />
              : mine.length
                ? mine.map((p) => <ProposalRow key={p.id} proposal={p} now={now} mayChange={mayChange} agents={agents} />)
                : <p className="faint">{reads ? 'No suggested changes.' : note.locked ? 'No suggested changes. Anyone in this binder can suggest one, and agents do it with propose_note_change.' : 'Suggested changes are for locked notes. This one can be edited directly.'}</p>}
          </>
        )}
    </Dialog>
  )
}

/** "Long for a guide" when the note is longer than what every run is given of it. Its length is known whether its text is here or not. */
function GuideLength({ noteId }: { noteId: string }) {
  const long = useHub((state) => {
    const note = state.notes.find((n) => n.id === noteId)
    return !!note && sizeOf(note) > guideMost
  })
  return long ? <span className="note-flag warn" title={`Agents are given the first ${guideMost.toLocaleString()} characters, and can read the rest`}>Long for a guide</span> : null
}

/**
 * A note's own controls. Over a note on a wide window (`bar`, or nothing given): what it is (the binder's guide, locked,
 * and what `flags` adds), its versions as a button, what `children` adds, and the rest in a ⋯ menu with what `more`
 * adds. On a phone (`more` without `bar`): one ⋯ button for all of it.
 */
export function NoteControls({ note, mayChange, more, bar = false, flags, children }: { note: Note; mayChange: boolean; more?: MenuItem[]; bar?: boolean; flags?: ReactNode; children?: ReactNode }) {
  const store = useActions()
  // A reader gets what reads: the versions and the link. The guide, the lock, Send to and Sum up change the Binder.
  const reads = !useMayChangeBinder()
  const binder = useHub((state) => state.binders.find((b) => b.id === note.binderId))
  const open = useHub((state) => (state.noteProposals ?? []).filter((p) => p.noteId === note.id && p.state === 'open').length)
  const [review, setReview] = useState<'proposals' | 'versions'>()
  const targets = useSendTargets()
  // Redrawn when this note's summary starts and ends, so its menu item says which.
  useSyncExternalStore(watchSumming, () => isSumming(note.id))
  const guide = binder?.guideNoteId === note.id
  const lockTitle = note.locked
    ? mayChange ? `Locked by @${note.locked.by}: only they and this Binder’s owners and admins can change it` : `Locked by @${note.locked.by}: suggest changes for review`
    : 'Lock it: others, agents included, can only suggest changes'
  const toggleGuide = () => store.updateBinder(note.binderId, { guideNoteId: guide ? '' : note.id })
  const toggleLock = () => void attempt(() => call('POST', `/api/notes/${note.id}/lock`, { locked: !note.locked }))
  const openReview = () => setReview(open || note.locked ? 'proposals' : 'versions')
  if (more && !bar) {
    // Made when the menu opens, from the note as it is then: whether it can be summed up is read from its text.
    const items = (): MenuItem[] => [
      { label: open ? `Review ${open} suggested change${open === 1 ? '' : 's'}` : 'Versions and suggested changes', icon: <History size={14} />, onSelect: openReview },
      ...(reads ? [] : [
        { label: note.locked ? 'Unlock' : 'Lock', icon: note.locked ? <LockOpen size={14} /> : <Lock size={14} />, disabled: !!note.locked && !mayChange, onSelect: toggleLock },
        { label: guide ? 'Stop using as the guide' : 'Make it the binder’s guide', icon: <BookMarked size={14} />, onSelect: toggleGuide },
      ]),
      { label: 'Copy link', icon: <Link2 size={14} />, onSelect: () => copyNoteLink(note.id) },
      ...(reads ? [] : sendAndSumItems(store.current().notes.find((n) => n.id === note.id) ?? note, targets)),
      ...more,
    ]
    return (
      <>
        <button type="button" className="icon-button note-more" onClick={(event) => openMenuUnder(event, items())} aria-haspopup="menu" aria-label="More for this note">
          <Ellipsis size={18} />{open > 0 && <i className="waiting num">{open}</i>}
        </button>
        {review && <NoteReview note={note} mayChange={mayChange} opening={review} onClose={() => setReview(undefined)} />}
      </>
    )
  }
  // The rarer things are in the menu, made when it opens, as on a phone.
  const items = (): MenuItem[] => [
    ...(reads ? [] : [
      { label: note.locked ? 'Unlock' : 'Lock', icon: note.locked ? <LockOpen size={14} /> : <Lock size={14} />, disabled: !!note.locked && !mayChange, onSelect: toggleLock },
      { label: guide ? 'Stop using as the guide' : 'Make it the binder’s guide', icon: <BookMarked size={14} />, onSelect: toggleGuide },
    ]),
    { label: 'Copy link', icon: <Link2 size={14} />, onSelect: () => copyNoteLink(note.id) },
    ...(reads ? [] : sendAndSumItems(store.current().notes.find((n) => n.id === note.id) ?? note, targets)),
    ...(more?.length ? [{ separator: true as const }, ...more] : []),
  ]
  return (
    <>
      {(guide || note.locked || flags) && (
        <span className="note-flags">
          {note.locked && <span className="note-flag" title={lockTitle}><Lock size={13} aria-hidden="true" /> Locked</span>}
          {guide && <span className="note-flag" title="Every agent in this binder reads it first"><BookMarked size={13} aria-hidden="true" /> Binder’s guide</span>}
          {guide && <GuideLength noteId={note.id} />}
          {flags}
        </span>
      )}
      <button type="button" className={`icon-button note-versions-button${open ? ' on' : ''}`} onClick={openReview} title={open ? `${open} suggested change${open === 1 ? '' : 's'} to review` : 'Versions and suggested changes'} aria-label="Versions and suggested changes"><History size={16} />{open > 0 && <i className="waiting num">{open}</i>}</button>
      {children}
      <MenuButton className="note-more" label="More for this note" items={items} />
      {review && <NoteReview note={note} mayChange={mayChange} opening={review} onClose={() => setReview(undefined)} />}
    </>
  )
}
