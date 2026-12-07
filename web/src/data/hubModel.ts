import { call } from './api'

// Whether the hub has a model of its own to answer a note's chat with. Every note opened asked the hub's whole brain
// for it (GET /api/brain, which also counts the binder's search index) and, until it answered, a note's chat took it
// that there was none, so it could change from an agent to the hub a moment after the note opened. Now one answer
// serves every note opened in the minute after it; what's known shows at once; the brain's settings say when it
// changes.

let known: boolean | undefined
let asked: { at: number; answer: Promise<boolean> } | undefined

export function askHubModel() {
  if (asked && Date.now() - asked.at < 60_000) return asked.answer
  const asking = { at: Date.now(), answer: Promise.resolve(false) }
  asking.answer = call<{ brain?: { inUse?: string } }>('GET', '/api/brain').then((r) => (known = !!r?.brain?.inUse), () => {
    // Not kept: the next note asks again.
    if (asked === asking) asked = undefined
    return known ?? false
  })
  asked = asking
  return asking.answer
}

/** What the hub last said, for a note's chat to start from; undefined until it has. */
export const knownHubModel = () => known

/** The brain's settings, read or changed: what's in use now, kept as if just asked. */
export function heardHubModel(inUse: boolean) {
  known = inUse
  asked = { at: Date.now(), answer: Promise.resolve(inUse) }
}

/** For tests, each with a hub of its own. */
export function forgetHubModel() {
  known = undefined
  asked = undefined
}
