import type { Card } from './model'
import type { AgentTerminals } from './sync'
import { space as pageSpace } from './space'
import { addWorkspace, layouts, newId, newPane, newWorkspace, type Tile, type Workspace } from './layouts'
import { go } from '../route'

// A card's cockpit: every agent working it, each in its live terminal, beside the card itself. A card split into parts
// has a terminal for each part whose agent has its run open in one; a card of one piece has its own.

/** What a cockpit is made from: the board, the terminals of your agents, and the binder they're in. */
export interface CockpitState {
  cards: Card[]
  terminals?: Record<string, AgentTerminals>
  me?: { space?: string }
}

/** The tiles in a line, each the same share of it. */
function line(tiles: Tile[], dir: 'row' | 'column'): Tile {
  if (tiles.length === 1) return tiles[0]
  return { id: newId('s'), dir, ratio: 1 / tiles.length, a: tiles[0], b: line(tiles.slice(1), dir) }
}

/** The tiles as near a square as they go: rows of the same length, the last maybe shorter. */
export function grid(tiles: Tile[]): Tile {
  const across = Math.ceil(Math.sqrt(tiles.length))
  const rows: Tile[] = []
  for (let i = 0; i < tiles.length; i += across) rows.push(line(tiles.slice(i, i + across), 'row'))
  return line(rows, 'column')
}

/** The live run terminals working a card, or its parts: an agent and its terminal each. */
export function runsFor(state: CockpitState, cardId: string) {
  const card = state.cards.find((c) => c.id === cardId)
  if (!card) return []
  const parts = state.cards.filter((c) => c.parent === card.id)
  return (parts.length ? parts : [card]).flatMap((part) => {
    const session = part.agentId ? state.terminals?.[part.agentId]?.sessions.find((s) => s.card === part.id && s.run) : undefined
    return session ? [{ card: part.id, agent: part.agentId!, sid: session.sid }] : []
  })
}

/**
 * A workspace for a card: the card on the left, and a terminal for each live run of its parts (or its own) in a grid
 * beside it. Undefined for a card that isn't on this board.
 */
export function cockpitFor(state: CockpitState, cardId: string): Workspace | undefined {
  const card = state.cards.find((c) => c.id === cardId)
  if (!card) return undefined
  const space = state.me?.space || pageSpace
  const runs = runsFor(state, cardId).map((run) => newPane({ kind: 'terminal', space, agent: run.agent, sid: run.sid }))
  const cardPane = newPane({ kind: 'card', card: card.id })
  const root: Tile = runs.length ? { id: newId('s'), dir: 'row', ratio: 0.3, a: cardPane, b: grid(runs) } : cardPane
  return newWorkspace(card.title.replace(/\s+/g, ' ').trim().slice(0, 40) || 'Card', root, card.id)
}

/** Goes to a card's cockpit in Terminals: the workspace made for it before, or a new one. */
export async function openCockpit(state: CockpitState, cardId: string) {
  const now = await layouts.load()
  const kept = now.workspaces.find((w) => w.card === cardId)
  if (kept) layouts.update((l) => ({ ...l, current: kept.id }))
  else {
    const cockpit = cockpitFor(state, cardId)
    if (cockpit) layouts.update((l) => addWorkspace(l, cockpit))
  }
  go({ screen: 'terminals' })
}
