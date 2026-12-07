import type { Note } from '../data/model'
import { askHubModel } from '../data/hubModel'
import { preloadAccess } from './noteAccess'
import { askSendTargets } from './sendTargets'

// A note about to be opened, pointed at in the sidebar or the notes list (preload.ts): what its screen asks the hub for
// as it opens is asked now, so the screen is drawn with it. Its text and its live document (the store), whether you may
// change it if it's locked, the Binders it can be sent to, and whether the hub answers its chat; those last two are kept
// a minute, so pointing at one note after another asks for them once.
export function preloadNote(store: { preloadNote: (noteId: string) => void }, note: Pick<Note, 'id' | 'locked'>) {
  store.preloadNote(note.id)
  preloadAccess(note)
  void askSendTargets()
  void askHubModel()
}
