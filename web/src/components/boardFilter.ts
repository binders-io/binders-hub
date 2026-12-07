import { cardNumber } from '../../../shared/work.ts'
import type { Card } from '../data/model'

// What the board's filters choose (components/BoardFilters.tsx), and how a card is matched to them.

/** Which cards the board shows, by who: mine, and the agents ticked (any of them). Both, when both are set. */
export interface BoardFilter {
  mine: boolean
  agents: string[]
}

export const noFilter: BoardFilter = { mine: false, agents: [] }

/** What this browser kept: the filter as JSON, or as it was kept before, `mine` or `agent:<id>`. */
export function readFilter(saved: string | null): BoardFilter {
  if (!saved) return noFilter
  if (saved === 'mine') return { mine: true, agents: [] }
  if (saved.startsWith('agent:')) return { mine: false, agents: [saved.slice(6)] }
  try {
    const kept = JSON.parse(saved) as Partial<BoardFilter>
    return { mine: kept.mine === true, agents: Array.isArray(kept.agents) ? kept.agents.filter((id): id is string => typeof id === 'string') : [] }
  } catch {
    return noFilter
  }
}

export const keptFilter = (filter: BoardFilter) => (filter.mine || filter.agents.length ? JSON.stringify(filter) : null)

/** Whether a card is what's searched for: every word in its title, its number (#12, a Jira key) or its repo. */
export function searchFits(words: string[], card: Pick<Card, 'title' | 'jira' | 'issue'>, more = '') {
  if (!words.length) return true
  const text = `${card.title} ${cardNumber(card) ?? ''} ${more}`.toLowerCase()
  return words.every((word) => text.includes(word))
}

export const searchWords = (search: string) => search.toLowerCase().split(/\s+/).filter(Boolean)
