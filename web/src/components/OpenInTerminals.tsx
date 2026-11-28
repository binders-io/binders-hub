import { SquareTerminal } from 'lucide-react'
import { sameValues, useHub, type State } from '../data/store'
import { openCockpit, type CockpitState } from '../data/cockpit'

const forCockpit = (state: State): CockpitState => ({ cards: state.cards, terminals: state.terminals, me: state.me })

/**
 * A card's cockpit in Terminals: its agents' live terminals together, beside the card. Opened once, it's a workspace of
 * its own, and opening the card there again comes back to it.
 */
export function OpenInTerminals({ cardId }: { cardId: string }) {
  const state = useHub(forCockpit, sameValues)
  return (
    <button type="button" className="button small open-in-terminals" onClick={() => void openCockpit(state, cardId)} title="Its agents’ terminals together, beside the card">
      <SquareTerminal size={14} aria-hidden="true" />Open in Terminals
    </button>
  )
}
