import type { Card } from './work.ts'

// Which of the cards waiting on a person wait for the same thing. The hub says so with the Brain's drafts
// (GET /api/brain/first), and a browser works it out from its own state for the first frame of a list, so the list
// doesn't draw every card and fold them into groups a round trip later. Both work it out here, with the same keys.

/** Cards that wait on a person for the same thing: the same question, or work from one note. */
export interface Gathered {
  key: string
  why: 'question' | 'note'
  /** The question they share, or the note they came from. */
  title: string
  cards: string[]
}

/** Whether a card waits on a person for something the Brain can look at: an agent's question, or a stop. */
export const waitsOnPerson = (card: Card) => !!card.needsYou || (!!card.stopped && card.stage === 'blocked')

const plain = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

const clip = (text: string, most: number) => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > most ? `${one.slice(0, most - 1)}…` : one
}

/** A short name for a question, the same in a browser as on the hub: 16 hex digits, from two 32-bit FNV-1a hashes. */
function keyOf(text: string) {
  let a = 0x811c9dc5
  let b = 0x01000193 ^ 0x9e3779b9
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    a = Math.imul(a ^ c, 0x01000193)
    b = Math.imul(b ^ c, 0x01000193) ^ (a >>> 13)
  }
  return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0')
}

/**
 * The cards that wait for the same thing. First those asking the same question, word for word once case and
 * punctuation are set aside; then, among the rest, three or more that came from one note. A card is in one group.
 */
export function gather(state: { cards: Card[]; notes: { id: string; title: string }[] }, waiting: Card[] = state.cards.filter(waitsOnPerson)): Gathered[] {
  const groups: Gathered[] = []
  const taken = new Set<string>()
  const byQuestion = new Map<string, Card[]>()
  for (const card of waiting) {
    const asked = card.needsYou ? plain(card.needsYou) : ''
    if (asked.length >= 8) byQuestion.set(asked, [...(byQuestion.get(asked) ?? []), card])
  }
  for (const [asked, cards] of byQuestion) {
    if (cards.length < 2) continue
    groups.push({ key: `question:${keyOf(asked)}`, why: 'question', title: clip(cards[0].needsYou!, 200), cards: cards.map((c) => c.id) })
    for (const card of cards) taken.add(card.id)
  }
  const byNote = new Map<string, Card[]>()
  for (const card of waiting) if (card.noteId && !taken.has(card.id)) byNote.set(card.noteId, [...(byNote.get(card.noteId) ?? []), card])
  for (const [noteId, cards] of byNote) {
    if (cards.length < 3) continue
    groups.push({ key: `note:${noteId}`, why: 'note', title: clip(state.notes.find((n) => n.id === noteId)?.title || 'One note', 200), cards: cards.map((c) => c.id) })
  }
  return groups
}
