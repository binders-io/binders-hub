import { useSyncExternalStore } from 'react'

// What an agent is writing on a card, as the hub passes it on (its runner reads the agent's reply as it comes): shown
// on the card under its session while it works. Kept only in this page, and only the latest of each card: the reply
// reaches the card whole either way, as what the agent said.

/** The latest of one card: its words or its reasoning so far, when it came, and whether that reply is whole now. */
export interface Writing {
  kind: 'text' | 'reasoning'
  text: string
  at: number
  whole: boolean
}

const writing = new Map<string, Writing>()
const listeners = new Set<() => void>()

/** What the hub said a card's agent is writing now. Empty text: the reply is whole, and on its way to the card. */
export function setTyping(card: string, kind: 'text' | 'reasoning', text: string, now = Date.now()) {
  const was = writing.get(card)
  writing.set(card, text ? { kind, text, at: now, whole: false } : was ? { ...was, whole: true } : { kind, text, at: now, whole: true })
  listeners.forEach((listen) => listen())
}

/** Forgets every card's: a test's, or a page that changed Binder. */
export function clearTyping() {
  writing.clear()
  listeners.forEach((listen) => listen())
}

const subscribe = (listen: () => void) => {
  listeners.add(listen)
  return () => listeners.delete(listen)
}

/** What a card's agent is writing, as it comes. */
export function useTyping(card: string): Writing | undefined {
  return useSyncExternalStore(subscribe, () => writing.get(card))
}
