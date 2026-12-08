// What an agent is writing on a card, as its model writes it: passed to the people watching the card (Hub.typing, sent
// over /api/live) and kept nowhere. Its runner passes it on (routes/agentStep.ts), or the hub does as it asks the model.

/** The most of a reply being written that's passed on: its end, which is what a page shows. */
export const typingMost = 1500
/** How often what an agent is writing goes to the people watching, at most. */
const typingEvery = 400

/**
 * A reply's pieces, as its model writes them, passed to the people watching its card a few times a second: its words,
 * or its reasoning before them. Done, the reply is whole (empty text), and reaches the card as what the agent said.
 */
export function typingTo(hub: { typing: (now: { card: string; kind: 'text' | 'reasoning'; text: string }) => void }, card: string) {
  let kind: 'text' | 'reasoning' = 'text'
  let text = ''
  let sent = ''
  let last = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const send = () => {
    timer = undefined
    last = Date.now()
    if (text === sent) return
    sent = text
    hub.typing({ card, kind, text: text.slice(-typingMost) })
  }
  return {
    piece(delta: { kind: 'text' | 'reasoning'; text: string }) {
      text = (delta.kind === kind ? text + delta.text : delta.text).slice(-typingMost * 2)
      kind = delta.kind
      timer ??= setTimeout(send, Math.max(0, last + typingEvery - Date.now()))
    },
    /** The reply is whole: what's last of it, then that it's done; the next one starts afresh. */
    done() {
      if (timer) clearTimeout(timer)
      timer = undefined
      if (!text) return
      send()
      hub.typing({ card, kind: 'text', text: '' })
      kind = 'text'
      text = ''
      sent = ''
    },
  }
}
