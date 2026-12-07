import { call } from './api'
import type { Activity, Card } from './model'

// A card's whole activity, from GET /api/cards/:id/activity, when the state left some of its lines out. Asked for as the
// card opens, or as it's pointed at on the board, and kept by the store for the visit: a card opened again shows it at
// once, where it was asked for each time and its older lines came in on top of the list a round trip later.

/** How many cards' activity is kept: the last ones asked for. */
const keptCards = 50

export class CardHistories {
  /** By the card, with how many lines the state had left out when the hub sent it. */
  private kept = new Map<string, { more: number; activity: Activity[] }>()
  private asking = new Map<string, Promise<Activity[]>>()

  /**
   * What's kept for a card that leaves out `more` lines now, if it still covers them: once more lines have dropped out
   * of the state since, some of them would be in neither, and it's asked for again.
   */
  known(id: string, more: number) {
    const found = this.kept.get(id)
    return found && found.more === more ? found.activity : undefined
  }

  /** The card's whole activity from the hub, one request at a time for each, kept once it's here. */
  ask(id: string, more: number) {
    const key = `${id}:${more}`
    const out = this.asking.get(key)
    if (out) return out
    const answer = call<{ activity: Activity[] }>('GET', `/api/cards/${encodeURIComponent(id)}/activity`)
      .then(({ activity }) => {
        this.kept.delete(id)
        this.kept.set(id, { more, activity })
        for (const old of this.kept.keys()) {
          if (this.kept.size <= keptCards) break
          this.kept.delete(old)
        }
        return activity
      })
      .finally(() => this.asking.delete(key))
    this.asking.set(key, answer)
    return answer
  }

  /** A card about to be opened: its whole activity is asked for now, if the state left lines out and it isn't kept. */
  preload(card: Pick<Card, 'id' | 'activityMore'>) {
    const more = card.activityMore ?? 0
    if (more > 0 && !this.known(card.id, more)) void this.ask(card.id, more).catch(() => undefined)
  }
}
