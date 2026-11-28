import type { Change } from '../../shared/state.ts'
import { linksIn, type Note } from '../../shared/notes.ts'
import { agentNamed, proposalSource, proposedSince, type Card } from '../../shared/work.ts'
import type { Actor, Hub } from './hub.ts'

// Distill's proposals: work items read from a note, waiting for a person to accept or dismiss them. Reading a note
// again replaces what's still waiting from before, and what nobody decides on goes after a week (the scheduler's
// expireProposals), so a note read many times, or one nobody went back to, doesn't fill the board's Proposed.

export interface ProposedItem {
  title: string
  quote: string
  brief?: string
  done_when?: string
  size?: Card['size']
  meant_for?: string
  /** The note its words come from, when not the one being read: a note that one links to (a feature's spec, say), by id or title. */
  from_note?: string
}

/** A note `note` links to, in its binder, named by id or title: where a proposal's words may come from instead of `note`. */
export function linkedSource(notes: Note[], note: Note, ref: string) {
  const wanted = ref.trim()
  const linked = new Set(linksIn(note.text).map((title) => title.toLowerCase()))
  return notes.find((n) => n.binderId === note.binderId && n.id !== note.id && linked.has(n.title.toLowerCase()) && (n.id === wanted || n.title.toLowerCase() === wanted.toLowerCase()))
}

/**
 * How long a reading of a note lasts: proposals made this close together are one reading of it, even sent in several
 * calls (a call takes at most 60), so the second doesn't replace the first's.
 */
export const readingMs = 60 * 60_000

/**
 * Proposes work items from a note, as `by`: each needs the note's words, and what's already proposed or on the board is
 * left out. What was still waiting from an earlier reading and isn't proposed again is dismissed as replaced.
 */
export async function proposeWork(hub: Hub, actor: Actor, by: string, note: Note, items: ProposedItem[], now = Date.now()) {
  const waiting = hub.state.proposals.filter((p) => p.noteId === note.id && p.state === 'new')
  // What's proposed or on the board already, by the note its words are from: this one, or one it links to.
  const key = (noteId: string, quote: string) => `${noteId}\u0000${quote}`
  const taken = new Set<string>()
  const read = new Set<string>()
  const takenFrom = (source: Note) => {
    if (read.has(source.id)) return
    read.add(source.id)
    for (const p of hub.state.proposals) if (p.state !== 'dismissed' && proposalSource(p) === source.id) taken.add(key(source.id, p.quote))
    for (const w of source.work ?? []) taken.add(key(source.id, w.quote))
  }
  takenFrom(note)
  const since = new Date(now).toISOString()
  const added: string[] = []
  const skipped: string[] = []
  const again = new Set<string>()
  for (const [index, item] of items.entries()) {
    const source = item.from_note ? linkedSource(hub.state.notes, note, item.from_note) : note
    if (!source) {
      skipped.push(`${item.title}: from_note “${item.from_note}” isn’t a note this one links to`)
      continue
    }
    takenFrom(source)
    if (!source.text.includes(item.quote)) {
      skipped.push(`${item.title}: its quote isn’t in ${source === note ? 'the note' : `“${source.title}”`} word for word`)
      continue
    }
    const words = key(source.id, item.quote)
    if (taken.has(words)) {
      again.add(words)
      skipped.push(`${item.title}: already proposed or on the board`)
      continue
    }
    const meant = item.meant_for ? agentNamed(hub.state.agents, item.meant_for)?.id : undefined
    const id = `prop-${now.toString(36)}-${index}`
    await hub.record(actor, { type: 'proposal.put', proposal: { id, binderId: note.binderId, noteId: note.id, ...(source.id !== note.id ? { fromNoteId: source.id } : {}), title: item.title.slice(0, 200), quote: item.quote, brief: item.brief ?? '', doneWhen: item.done_when ?? '', size: item.size ?? 'M', meantFor: meant, by, state: 'new', since } })
    taken.add(words)
    added.push(id)
  }
  // What an earlier reading proposed, nobody has decided on, and this one didn't propose again. A reading none of whose
  // items could be taken (quotes not the note's) says nothing about the earlier one, which stays.
  const wasRead = added.length > 0 || again.size > 0
  const replaced: Change[] = !wasRead ? [] : waiting
    .filter((p) => !again.has(key(proposalSource(p), p.quote)) && now - (proposedSince(p) ?? 0) >= readingMs)
    .map((p) => ({ type: 'proposal.update', id: p.id, fields: { state: 'dismissed', ended: 'replaced' } }))
  if (replaced.length) await hub.recordAll({ kind: 'hub' }, replaced)
  return { added, skipped, replaced: replaced.length }
}

/**
 * Proposals nobody accepted or dismissed in `keptMs` are dismissed by the hub; one with no date to count from is dated
 * now. At most `batch` at a time. Gives how many were changed.
 */
export async function expireProposals(hub: Hub, now: number, keptMs: number, batch = 50) {
  const changes: Change[] = []
  for (const proposal of hub.state.proposals) {
    if (changes.length >= batch) break
    if (proposal.state !== 'new') continue
    const since = proposedSince(proposal)
    if (since === undefined) changes.push({ type: 'proposal.update', id: proposal.id, fields: { since: new Date(now).toISOString() } })
    else if (now - since > keptMs) changes.push({ type: 'proposal.update', id: proposal.id, fields: { state: 'dismissed', ended: 'expired' } })
  }
  if (changes.length) await hub.recordAll({ kind: 'hub' }, changes)
  return changes.length
}
