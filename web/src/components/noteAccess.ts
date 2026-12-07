import { call } from '../data/api'
import type { Note } from '../data/model'

// Whether you may change a locked note, as the hub says (GET /api/notes/:id/access), shared by the note's screen and the
// notes list, which asks as a note is about to be opened.

/**
 * What the hub last said about a locked note, by the note and who locked it: a locked note opened again opens as it was
 * left, where it showed "Locked" each time until the hub had answered again.
 */
const access = new Map<string, boolean>()

const asking = new Map<string, Promise<boolean>>()

/**
 * When the hub last answered, by the same key: an answer this new is the one a note's screen opening asks for, as the
 * list asked when it was pointed at a moment before, so it isn't asked again (as the store's copies, data/hubCopy.ts).
 */
const heardAt = new Map<string, number>()
const freshMs = 3000

/** What the hub last said, if it has. */
export const knownAccess = (noteId: string, by: string) => access.get(`${noteId}:${by}`)

/** Asks the hub whether you may change a locked note, one request at a time for each, and keeps the answer. */
export function askAccess(noteId: string, by: string) {
  const key = `${noteId}:${by}`
  const out = asking.get(key)
  if (out) return out
  const known = access.get(key)
  if (known !== undefined && Date.now() - (heardAt.get(key) ?? 0) < freshMs) return Promise.resolve(known)
  const answer = call<{ mayChange: boolean }>('GET', `/api/notes/${noteId}/access`)
    .then((body) => {
      access.set(key, body.mayChange)
      heardAt.set(key, Date.now())
      return body.mayChange
    })
    .finally(() => asking.delete(key))
  asking.set(key, answer)
  return answer
}

/** A note about to be opened: if it's locked, whether you may change it is asked now, once a visit. */
export function preloadAccess(note: Pick<Note, 'id' | 'locked'>) {
  const by = note.locked?.by
  if (by && !access.has(`${note.id}:${by}`)) void askAccess(note.id, by).catch(() => undefined)
}

/** For tests, each with a hub of its own. */
export function forgetAccess() {
  access.clear()
  asking.clear()
  heardAt.clear()
}
