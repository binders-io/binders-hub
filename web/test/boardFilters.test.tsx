// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agent, card, hubState, mount, standInHub } from './harness'
import { Toast } from '../src/components/Toast'
import type { Proposal } from '../src/data/model'
import { Flow } from '../src/screens/Flow'
import { rootProjectionNode } from 'motion/react'
import { UIContext } from '../src/ui'

// The board narrowed to what’s mine or one agent’s, Done keeping to the last month, what a card says of why it
// stopped, and where a new card went.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }
const board = () => mount(<UIContext.Provider value={ui}><Flow /><Toast /></UIContext.Provider>)
const mine = { ...agent, id: 'a1', name: 'Mine agent', owner: 'you' }
const theirs = { ...agent, id: 'a2', name: 'Their agent', owner: 'sam' }
const idle = { ...agent, id: 'a3', name: 'Idle agent', owner: 'sam' }
const column = (name: string) => screen.getByRole('region', { name })
const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600_000).toISOString()
const filters = () => screen.getByRole('group', { name: 'Filter the board' })
const press = (name: string) => fireEvent.click(within(filters()).getByRole('button', { name: name === 'Mine' ? 'Only mine' : name }))
/** Opens the agents' list, if it isn't, and ticks or unticks one. */
const pick = (name: string) => {
  if (!screen.queryByRole('dialog', { name: 'Show the cards of' })) fireEvent.click(within(filters()).getByRole('button', { name: /^Agents/ }))
  fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(name) }))
}
const listed = () => {
  if (!screen.queryByRole('dialog', { name: 'Show the cards of' })) fireEvent.click(within(filters()).getByRole('button', { name: /^Agents/ }))
  return within(screen.getByRole('dialog', { name: 'Show the cards of' })).getAllByRole('checkbox').map((box) => box.closest('label')!.querySelector('.board-pop-name')!.textContent)
}
const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({ id, binderId: 'b1', noteId: 'n1', title: id, quote: '', brief: '', doneWhen: '', size: 'S', by: 'sam', state: 'new', ...over })

beforeEach(() => {
  standInHub(() => hubState({
    agents: [mine, theirs, idle],
    cards: [
      card('Made by me', 'ready', { createdBy: 'you' }),
      card('Held by my agent', 'working', { createdBy: 'sam', agentId: 'a1' }),
      card('Meant for my agent', 'ready', { createdBy: 'sam', meantFor: 'a1' }),
      card('Held by their agent', 'working', { createdBy: 'sam', agentId: 'a2' }),
      card('Nobody’s', 'ready', { createdBy: 'sam' }),
    ],
    proposals: [proposal('Mine proposed', { by: 'you', noteId: 'n1' }), proposal('Theirs proposed', { by: 'sam', noteId: 'n2' }), proposal('For my agent', { by: 'sam', meantFor: 'a1', noteId: 'n3' })],
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('narrowing the board', () => {
  it('has a search, Only mine and one button for the agents, listing each that has cards and none without', async () => {
    await board()
    expect(within(filters()).getByRole('searchbox', { name: 'Search this board' })).toBeTruthy()
    expect(within(filters()).getAllByRole('button').map((b) => b.textContent!.trim())).toEqual(['Only mine', 'Agents'])
    expect(within(filters()).getByRole('button', { name: 'Only mine' }).getAttribute('aria-pressed')).toBe('false')
    // The most cards first; yours said so.
    expect(listed()).toEqual(['Mine agent · yours', 'Their agent'])
    expect(screen.getByRole('checkbox', { name: /Mine agent/ }).closest('label')!.querySelector('.board-pop-count')!.textContent).toBe('3')
  })

  it('shows cards I made, and ones an agent I own holds or is meant for, under Mine', async () => {
    await board()
    press('Mine')
    expect(within(filters()).getByRole('button', { name: 'Only mine' }).getAttribute('aria-pressed')).toBe('true')
    for (const title of ['Made by me', 'Held by my agent', 'Meant for my agent']) expect(screen.getByText(title)).toBeTruthy()
    for (const title of ['Held by their agent', 'Nobody’s']) expect(screen.queryByText(title)).toBeNull()
  })

  it('draws its cards where they are as it opens, without each measuring itself', async () => {
    await board()
    cleanup()
    const block = vi.spyOn(rootProjectionNode.current!, 'blockUpdate')
    await board()
    // Motion measured every card and activity row as the board was drawn, one at a time, 137 on a busy board.
    expect(block).toHaveBeenCalledTimes(1)
    block.mockRestore()
  })

  it('keeps the cards from gliding through the commit that narrows the board, which comes after the chip’s own', async () => {
    await board()
    const root = rootProjectionNode.current
    expect(root).toBeTruthy()
    const block = vi.spyOn(root!, 'blockUpdate')
    fireEvent.click(within(filters()).getByRole('button', { name: 'Agents' }))
    block.mockClear()
    pick('Their agent')
    // Once as it's ticked, and again for the board catching up: motion lifts it after the tick's own commit.
    expect(block).toHaveBeenCalledTimes(2)
    expect((screen.getByRole('checkbox', { name: /Their agent/ }) as HTMLInputElement).checked).toBe(true)
    expect(within(filters()).getByRole('button', { name: 'Agents: Their agent' })).toBeTruthy()
    expect(screen.queryByText('Nobody’s')).toBeNull()
    block.mockRestore()
  })

  it('draws the proposals at once as it narrows and widens, with none staying to fade out first', async () => {
    await board()
    press('Mine')
    // Going, each would hold its place for an animation, then send everything under it gliding up.
    expect(screen.queryByText('Theirs proposed')).toBeNull()
    expect(screen.getByText('Mine proposed')).toBeTruthy()
    press('Mine')
    expect(screen.getByText('Theirs proposed')).toBeTruthy()
    expect(screen.getAllByText('Mine proposed')).toHaveLength(1)
  })

  it('narrows proposals the same way, by who made them or who they’re for', async () => {
    await board()
    press('Mine')
    await waitFor(() => expect(screen.queryByText('Theirs proposed')).toBeNull())
    expect(within(column('Proposed')).getByText('Mine proposed')).toBeTruthy()
    expect(within(column('Proposed')).getByText('For my agent')).toBeTruthy()
  })

  it('shows one agent’s cards, whoever owns it, and the counts follow', async () => {
    await board()
    pick('Their agent')
    expect(screen.getByText('Held by their agent')).toBeTruthy()
    for (const title of ['Made by me', 'Held by my agent', 'Nobody’s']) expect(screen.queryByText(title)).toBeNull()
    expect(column('Ready').querySelector('header .num')!.textContent).toBe('0')
    expect(column('Agents working').querySelector('header .num')!.textContent).toBe('1')
  })

  it('goes back to everything when the same one is pressed again', async () => {
    await board()
    press('Mine')
    press('Mine')
    expect(screen.getByText('Nobody’s')).toBeTruthy()
    expect(within(filters()).getByRole('button', { name: 'Only mine' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('is remembered in this browser', async () => {
    await board()
    pick('Mine agent')
    cleanup()
    await board()
    expect(within(filters()).getByRole('button', { name: 'Agents: Mine agent' })).toBeTruthy()
    expect(screen.queryByText('Nobody’s')).toBeNull()
    expect(JSON.parse(window.localStorage.getItem('binders-board-filter')!)).toEqual({ mine: false, agents: ['a1'] })
  })

  it('isn’t applied once what it was set to has no cards any more', async () => {
    window.localStorage.setItem('binders-board-filter', 'agent:a3')
    await board()
    expect(screen.getByText('Nobody’s')).toBeTruthy()
    expect(within(filters()).queryByRole('button', { pressed: true })).toBeNull()
    expect(within(filters()).getByRole('button', { name: 'Agents' })).toBeTruthy()
  })

  it('takes what this browser kept the old way, Mine as “mine”', async () => {
    window.localStorage.setItem('binders-board-filter', 'mine')
    await board()
    expect(within(filters()).getByRole('button', { name: 'Only mine' }).getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByText('Nobody’s')).toBeNull()
  })

  it('shows several agents’ cards at once, and says how many are ticked', async () => {
    await board()
    pick('Mine agent')
    pick('Their agent')
    expect(within(filters()).getByRole('button', { name: 'Agents: Mine agent, Their agent' }).textContent).toContain('2 agents')
    for (const title of ['Held by my agent', 'Meant for my agent', 'Held by their agent']) expect(screen.getByText(title)).toBeTruthy()
    for (const title of ['Made by me', 'Nobody’s']) expect(screen.queryByText(title)).toBeNull()
    pick('Mine agent')
    expect(screen.queryByText('Held by my agent')).toBeNull()
    expect(screen.getByText('Held by their agent')).toBeTruthy()
  })

  it('narrows to a search of the cards’ titles and numbers, which Escape and Clear filters empty, and isn’t kept', async () => {
    await board()
    const box = within(filters()).getByRole('searchbox', { name: 'Search this board' })
    fireEvent.change(box, { target: { value: 'their HELD' } })
    expect(screen.getByText('Held by their agent')).toBeTruthy()
    for (const title of ['Held by my agent', 'Nobody’s', 'Mine proposed']) expect(screen.queryByText(title)).toBeNull()
    fireEvent.keyDown(box, { key: 'Escape' })
    expect(screen.getByText('Nobody’s')).toBeTruthy()
    fireEvent.change(box, { target: { value: 'proposed' } })
    expect(screen.getByText('Mine proposed')).toBeTruthy()
    expect(screen.queryByText('Nobody’s')).toBeNull()
    press('Mine')
    fireEvent.click(within(filters()).getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByText('Nobody’s')).toBeTruthy()
    expect((box as HTMLInputElement).value).toBe('')
    expect(within(filters()).getByRole('button', { name: 'Only mine' }).getAttribute('aria-pressed')).toBe('false')
    expect(window.localStorage.getItem('binders-board-filter')).toBeNull()
  })

  it('says so in one line when nothing fits, with Clear filters there too', async () => {
    await board()
    const line = () => screen.queryByText('No cards match these filters.')
    expect(line()).toBeNull()
    fireEvent.change(within(filters()).getByRole('searchbox', { name: 'Search this board' }), { target: { value: 'nothing is called this' } })
    expect(line()!.getAttribute('role')).toBe('status')
    fireEvent.click(within(line()!).getByRole('button', { name: 'Clear filters' }))
    expect(screen.getByText('Nobody’s')).toBeTruthy()
    expect(line()).toBeNull()
  })

  it('finds a card by its number', async () => {
    standInHub(() => hubState({ cards: [card('Numbered', 'ready', { issue: { repo: 'acme/web', number: 378, url: 'u' } }), card('Other', 'ready')] }))
    await board()
    fireEvent.change(within(filters()).getByRole('searchbox', { name: 'Search this board' }), { target: { value: '#378' } })
    expect(screen.getByText('Numbered')).toBeTruthy()
    expect(screen.queryByText('Other')).toBeNull()
  })

  it('doesn’t list an agent that was removed, nor one whose cards are all older than Done shows, until older are shown', async () => {
    const removed = { ...agent, id: 'a4', name: 'Removed agent', owner: 'sam', revoked: true }
    standInHub(() => hubState({
      agents: [mine, theirs, removed],
      cards: [card('Held by their agent', 'working', { agentId: 'a2' }), card('By the removed one', 'review', { agentId: 'a4' }), card('Long done', 'live', { agentId: 'a1', updatedAt: daysAgo(40) })],
    }))
    await board()
    expect(listed()).toEqual(['Their agent'])
    expect(screen.getByText('By the removed one')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(within(column('Done')).getByRole('button', { name: 'Show older' }))
    expect(listed()).toEqual(['Mine agent · yours', 'Their agent'])
  })

  it('finds an agent by name in a long list', async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ ...agent, id: `m${i}`, name: `Machine ${i}`, owner: 'sam' }))
    standInHub(() => hubState({ agents: many, cards: many.map((a, i) => card(`Card ${i}`, 'working', { agentId: a.id })) }))
    await board()
    expect(listed()).toHaveLength(9)
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find an agent' }), { target: { value: 'machine 7' } })
    expect(listed()).toEqual(['Machine 7'])
  })

  it('can be reached with the keyboard: they’re buttons that say whether they’re on', async () => {
    await board()
    for (const b of within(filters()).getAllByRole('button')) expect((b as HTMLButtonElement).tabIndex).toBe(0)
  })
})

describe('Done', () => {
  const finished = () => hubState({ agents: [mine], cards: [card('Last week', 'live', { updatedAt: daysAgo(7) }), card('Last month', 'live', { updatedAt: daysAgo(29) }), card('Long ago', 'live', { updatedAt: daysAgo(31) }), card('Years ago', 'live', { updatedAt: daysAgo(900) }), card('Unreadable time', 'live', { updatedAt: 'then' })] })

  it('shows the last 30 days, with Show older under it for the rest', async () => {
    standInHub(finished)
    await board()
    const done = column('Done')
    for (const title of ['Last week', 'Last month', 'Unreadable time']) expect(within(done).getByText(title)).toBeTruthy()
    for (const title of ['Long ago', 'Years ago']) expect(within(done).queryByText(title)).toBeNull()
    expect(within(done).getByText('2 from before the last 30 days')).toBeTruthy()
    expect(done.querySelector('header .num')!.textContent).toBe('3')
  })

  it('shows them all once asked, and hides them again', async () => {
    standInHub(finished)
    await board()
    fireEvent.click(within(column('Done')).getByRole('button', { name: 'Show older' }))
    for (const title of ['Long ago', 'Years ago']) expect(within(column('Done')).getByText(title)).toBeTruthy()
    fireEvent.click(within(column('Done')).getByRole('button', { name: 'Hide older' }))
    expect(within(column('Done')).queryByText('Long ago')).toBeNull()
  })

  it('has no button when nothing is older, and it’s only on Done', async () => {
    standInHub(() => hubState({ cards: [card('Recent', 'live', { updatedAt: daysAgo(2) }), card('Old but not done', 'review', { updatedAt: daysAgo(100) })] }))
    await board()
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull()
    expect(within(column('In review')).getByText('Old but not done')).toBeTruthy()
  })
})

describe('why a card stopped, on the board', () => {
  const twice = 'It stopped twice without finishing: Signed out of Claude Code. Fix what’s wrong, then answer here and it goes back to Ready.'

  it('is one line on the card, with how often', async () => {
    standInHub(() => hubState({ cards: [card('Ran long', 'ready', { stopped: { why: 'Ran out of time.', at: daysAgo(0), times: 1 } })] }))
    await board()
    const line = within(column('Ready')).getByText('Stopped once: Ran out of time.').closest('p')!
    expect(line.className).toBe('card-stopped')
    expect(line.getAttribute('title')).toBe('Stopped once: Ran out of time.')
  })

  it('says “Stopped twice” and the reason, not that an agent asks, on a blocked card nobody holds', async () => {
    standInHub(() => hubState({ cards: [card('Stuck', 'blocked', { needsYou: twice, stopped: { why: 'Signed out of Claude Code.', at: daysAgo(0), times: 2 } })] }))
    await board()
    expect(within(column('Blocked')).getByText('Stopped twice: Signed out of Claude Code.')).toBeTruthy()
    expect(screen.queryByText(/Asks:/)).toBeNull()
    // The line at the top of the board says what waits: a card that stopped, not that an agent asks.
    const strip = document.querySelector('.waiting-strip') as HTMLElement
    expect(strip.textContent).toContain('1 stopped card · Stuck')
    expect(strip.textContent).not.toMatch(/asks/)
  })

  it('says it for a card the hub blocked before it kept the reason, from its question', async () => {
    standInHub(() => hubState({ cards: [card('Stuck', 'blocked', { needsYou: twice })] }))
    await board()
    expect(within(column('Blocked')).getByText('Stopped twice')).toBeTruthy()
    expect(screen.queryByText(/Asks:/)).toBeNull()
  })

  it('still says an agent asks when one holds the card', async () => {
    standInHub(() => hubState({ agents: [mine], cards: [card('Question', 'blocked', { agentId: 'a1', needsYou: 'Left or right?' })] }))
    await board()
    expect(within(column('Blocked')).getByText('Asks: Left or right?')).toBeTruthy()
    expect((document.querySelector('.waiting-strip') as HTMLElement).textContent).toContain('1 question · Question')
  })
})

describe('a new piece of work', () => {
  it('starts from a spec: the board has New spec, and no New card', async () => {
    standInHub(() => hubState({ cards: [] }))
    const newSpec = vi.fn()
    await mount(<UIContext.Provider value={{ ...ui, newSpec }}><Flow /><Toast /></UIContext.Provider>)
    expect(screen.queryByRole('button', { name: 'New card' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'New spec' }))
    expect(newSpec).toHaveBeenCalled()
  })
})

describe('a new board, with nothing on it yet', () => {
  it('says in each column what comes into it, and has the way in where work starts', async () => {
    const newSpec = vi.fn()
    standInHub(() => hubState({ cards: [], agents: [] }))
    await mount(<UIContext.Provider value={{ ...ui, newSpec }}><Flow /></UIContext.Provider>)
    expect(await within(column('Ready')).findByText('An agent can take these.')).toBeTruthy()
    expect(within(column('Done')).getByText('Merged, or finished.')).toBeTruthy()
    expect(screen.queryByText('Nothing here')).toBeNull()
    fireEvent.click(within(column('Proposed')).getByRole('button', { name: 'Write a spec' }))
    expect(newSpec).toHaveBeenCalledTimes(1)
  })

  it('says Nothing here in an empty column once anything is on it', async () => {
    standInHub(() => hubState({ cards: [card('c1', 'ready')], agents: [] }))
    await mount(<UIContext.Provider value={ui}><Flow /></UIContext.Provider>)
    expect(await within(column('Done')).findByText('Nothing here')).toBeTruthy()
    expect(screen.queryByText('An agent can take these.')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Write a spec' })).toBeNull()
  })
})
