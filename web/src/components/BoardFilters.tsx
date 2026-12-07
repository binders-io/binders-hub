import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Search, X } from 'lucide-react'
import type { Agent } from '../data/model'
import { noFilter, searchWords, type BoardFilter } from './boardFilter'
import { AgentAvatar } from './bits'

// The board's filters, as a tracker's board has them: a search over the cards, Only mine, and the agents to show the
// cards of, ticked in a list under one button. They used to be a chip for every agent that had ever had a card, removed
// ones too, which on a binder of some age ran to three rows over the board.

/** An agent the board can be narrowed to, and how many of the cards on it now are its. */
export interface AgentOnBoard {
  agent: Agent
  cards: number
  yours: boolean
}

export function BoardFilters({ search, onSearch, filter, onFilter, agents, me }: {
  search: string
  onSearch: (next: string) => void
  filter: BoardFilter
  onFilter: (next: BoardFilter) => void
  agents: AgentOnBoard[]
  me: boolean
}) {
  const any = !!search || filter.mine || filter.agents.length > 0
  return (
    <div className="board-filters" role="group" aria-label="Filter the board">
      <label className={`board-search${search ? ' on' : ''}`}>
        <Search size={14} aria-hidden="true" />
        <input
          type="search"
          value={search}
          placeholder="Search this board"
          aria-label="Search this board"
          onChange={(event) => onSearch(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Escape' && search) { event.preventDefault(); onSearch('') } }}
        />
      </label>
      {me && <button type="button" className="board-chip" aria-pressed={filter.mine} onClick={() => onFilter({ ...filter, mine: !filter.mine })}>Only mine</button>}
      {agents.length > 0 && <AgentFilter agents={agents} chosen={filter.agents} onChoose={(next) => onFilter({ ...filter, agents: next })} />}
      {any && <button type="button" className="text-button board-clear" onClick={() => { onSearch(''); onFilter(noFilter) }}>Clear filters</button>}
    </div>
  )
}

/** The agents to show the cards of: a list to tick under one button, with a box to find one when there are many. */
function AgentFilter({ agents, chosen, onChoose }: { agents: AgentOnBoard[]; chosen: string[]; onChoose: (next: string[]) => void }) {
  const [open, setOpen] = useState(false)
  const [find, setFind] = useState('')
  const box = useRef<HTMLDivElement>(null)
  const button = useRef<HTMLButtonElement>(null)
  const list = useId()
  // What was typed to find one goes with the list.
  const close = () => {
    setOpen(false)
    setFind('')
  }
  useEffect(() => {
    if (!open) return
    const away = (event: PointerEvent) => { if (!box.current?.contains(event.target as Node)) close() }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      close()
      button.current?.focus()
    }
    document.addEventListener('pointerdown', away)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', away)
      document.removeEventListener('keydown', escape)
    }
  }, [open])
  const picked = agents.filter(({ agent }) => chosen.includes(agent.id))
  const words = searchWords(find)
  const shown = useMemo(() => agents.filter(({ agent }) => words.every((word) => agent.name.toLowerCase().includes(word))), [agents, words])
  const toggle = (id: string) => onChoose(chosen.includes(id) ? chosen.filter((c) => c !== id) : [...chosen, id])
  const label = picked.length === 0 ? 'Agents' : picked.length === 1 ? picked[0].agent.name : `${picked.length} agents`
  return (
    <div className="board-agents" ref={box}>
      <button
        ref={button}
        type="button"
        className={`board-chip${picked.length ? ' on' : ''}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? list : undefined}
        aria-label={picked.length ? `Agents: ${picked.map(({ agent }) => agent.name).join(', ')}` : 'Agents'}
        onClick={() => (open ? close() : setOpen(true))}
      >
        {picked.length > 0 && (
          <span className="board-chip-faces" aria-hidden="true">
            {picked.slice(0, 3).map(({ agent }) => <AgentAvatar key={agent.id} agent={agent} size={16} />)}
          </span>
        )}
        <span className="board-chip-label">{label}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open && (
        <div className="board-pop" id={list} role="dialog" aria-label="Show the cards of">
          {agents.length > 7 && (
            <label className="board-pop-find">
              <Search size={14} aria-hidden="true" />
              {/* eslint-disable-next-line jsx-a11y/no-autofocus -- opened to pick from: typing goes to the list's box */}
              <input type="search" autoFocus value={find} placeholder="Find an agent" aria-label="Find an agent" onChange={(event) => setFind(event.target.value)} />
            </label>
          )}
          <ul>
            {shown.map(({ agent, cards, yours }) => {
              const on = chosen.includes(agent.id)
              return (
                <li key={agent.id}>
                  <label className={on ? 'on' : undefined}>
                    <input type="checkbox" checked={on} onChange={() => toggle(agent.id)} />
                    <span className="board-pop-tick" aria-hidden="true">{on && <Check size={12} />}</span>
                    <AgentAvatar agent={agent} size={18} />
                    <span className="board-pop-name">{agent.name}{yours && <em> · yours</em>}</span>
                    <span className="board-pop-count" aria-label={`${cards} ${cards === 1 ? 'card' : 'cards'}`}>{cards}</span>
                  </label>
                </li>
              )
            })}
            {!shown.length && <li className="board-pop-none">No agent by that name has cards on the board.</li>}
          </ul>
          {chosen.length > 0 && (
            <footer>
              <button type="button" className="text-button" onClick={() => onChoose([])}><X size={12} aria-hidden="true" />Show every agent’s</button>
            </footer>
          )}
        </div>
      )}
    </div>
  )
}
