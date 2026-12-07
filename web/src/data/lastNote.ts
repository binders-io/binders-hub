import type { State } from './store'

// Which note Notes opens from the sidebar: the one you were last on in the binder, else its first. Here, out of the Notes
// screen's own code, so the sidebar can ask it to load that note's text as Notes is pointed at.

const lastKey = (binder: string) => `binders-last-note:${binder}`

export const lastNote = (binder: string) => {
  try { return window.localStorage.getItem(lastKey(binder)) ?? undefined } catch { return undefined }
}

export const rememberNote = (binderId: string, noteId: string) => {
  try {
    window.localStorage.setItem(lastKey(binderId), noteId)
    window.localStorage.setItem(lastKey('all'), noteId)
  } catch { /* only a convenience */ }
}

/** The binder's note Notes shows when none is asked for: the one you were last on there, else its first. */
export function sidebarNote(state: Pick<State, 'notes'>, binder: string, last = lastNote(binder)) {
  const inView = (binderId: string) => binder === 'all' || binderId === binder
  return state.notes.find((n) => n.id === last && inView(n.binderId)) ?? state.notes.find((n) => inView(n.binderId))
}
