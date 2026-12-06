import { call } from '../data/api'
import type { SendTarget } from './NoteControls'

// The Binders a note can go to, asked for once for every list and note open at the time: the notes list and an open
// note each want them, and opening a note asked the hub twice, every note. Asked again when they're a minute old, for a
// Binder made or joined since; what's known shows meanwhile, so a menu doesn't open empty.
let knownTargets: SendTarget[] | undefined
let asked: { at: number; list: Promise<SendTarget[]> } | undefined

export const askSendTargets = () => {
  if (asked && Date.now() - asked.at < 60_000) return asked.list
  const asking = { at: Date.now(), list: Promise.resolve<SendTarget[]>([]) }
  asking.list = call<{ binders?: SendTarget[] }>('GET', '/api/notes/send-to').then((answer) => (knownTargets = answer.binders ?? []), () => {
    // Not kept: the next to ask tries again.
    if (asked === asking) asked = undefined
    return knownTargets ?? []
  })
  asked = asking
  return asking.list
}

/** For tests, each with a hub of its own. */
export const forgetSendTargets = () => {
  asked = undefined
  knownTargets = undefined
}

/** What the hub last said, for a list or menu to show before it answers again. */
export const knownSendTargets = () => knownTargets ?? []
