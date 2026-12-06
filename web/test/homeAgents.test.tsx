// @vitest-environment jsdom
import { cleanup, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agent, card, hubState, me, mount, standInHub } from './harness'
import { Home } from '../src/screens/Home'
import { Agents } from '../src/screens/Agents'
import { UIContext } from '../src/ui'
import type { Activity } from '../src/data/model'

// Home's agents: one at work is a calm panel with its card and its last few steps, not its whole session; one holding
// nothing is a row that opens the Agents page. Over them, a greeting with the day, and the counts, each a line long.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {}, askQuestion: () => {} }
const step = (tool: string, text: string, result?: string): Activity => ({ at: 'then', by: 'a1', kind: 'step', tool, text, result })
const steps = [step('Read', 'one.ts'), step('Read', 'two.ts'), step('Edit', 'three.ts', '+3 −1'), step('Bash', 'npm test', '18 passed'), { at: 'then', by: 'a1', kind: 'said', text: 'Running the tests again.' } as Activity]
const world = () => hubState({
  agents: [{ ...agent, lastSeen: new Date().toISOString() }, { ...agent, id: 'a2', name: 'Idle one' }],
  cards: [card('c1', 'working', { title: 'Build the page', agentId: 'a1', doing: 'Testing it', activity: steps })],
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('Home’s agents', () => {
  it('shows one at work as a panel: who, its card, and its last four steps', async () => {
    standInHub(world, me)
    await mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
    const panel = screen.getByRole('heading', { name: 'Agent' }).closest('article')!
    expect(within(panel).getByText('Working')).toBeTruthy()
    expect(within(panel).getByRole('button', { name: /Build the page/ }).textContent).toContain('Testing it')
    const last = within(panel).getByRole('list', { name: 'Last steps on Build the page' })
    expect(within(last).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['Read two.ts', 'Edit three.ts · +3 −1', 'Bash npm test · 18 passed', 'Running the tests again.'])
    expect(panel.querySelector('.terminal')).toBeNull()
  })

  it('shows one holding nothing as a row that opens the Agents page', async () => {
    standInHub(world, me)
    await mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
    expect(screen.queryByRole('heading', { name: 'Idle one' })).toBeNull()
    const row = screen.getByRole('link', { name: /^Idle one/ })
    expect(row.getAttribute('href')).toBe('#/agents')
    expect(row.textContent).toContain('Its runner isn’t running.')
    expect(row.textContent).toContain('Not running')
  })

  it('greets you by your first name, with the day under it', async () => {
    standInHub(world, { ...me, user: { ...me.user, name: 'ada lovelace' } })
    await mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
    expect(screen.getByRole('heading', { level: 2, name: /^Good (morning|afternoon|evening), Ada$/ })).toBeTruthy()
    expect(screen.getByText(new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' }))).toBeTruthy()
  })

  it('keeps each count’s line to two lines at most, whole on hover', async () => {
    standInHub(world, me)
    await mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
    const tile = screen.getByRole('button', { name: /Working now/ })
    const line = tile.querySelector('.stat-detail')!
    expect(line.getAttribute('title')).toBe(line.textContent)
  })

  it('counts who builds and what was done today as the Agents page does, a person’s own MCP client too', async () => {
    const now = new Date().toISOString()
    const yesterday = new Date(Date.now() - 36 * 3600_000).toISOString()
    const busy = () => hubState({
      agents: [{ ...agent, lastSeen: now }, { ...agent, id: 'a2', name: 'Idle one' }],
      cards: [
        card('c1', 'working', { title: 'Build the page', agentId: 'a1' }),
        card('c2', 'working', { title: 'Add the column', heldBy: { login: 'jonas', as: 'Claude Code' } }),
        card('c3', 'review', { title: 'Done this morning', agentId: 'a1', updatedAt: now }),
        card('c4', 'live', { title: 'Done yesterday', agentId: 'a1', updatedAt: yesterday }),
      ],
    })
    standInHub(busy, me)
    await mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
    expect(screen.getByRole('button', { name: /Working now/ }).textContent).toContain('2 agents')
    expect(screen.getByText('Done today').closest('.stat')!.textContent).toContain('1')
    cleanup()
    standInHub(busy, me)
    await mount(<UIContext.Provider value={ui}><Agents /></UIContext.Provider>)
    const fleet = within(screen.getByRole('region', { name: 'Your agents today' }))
    const building = fleet.getByText('Building').closest('.delivery-stat')!
    expect(building.textContent!.trim()).toBe('Building21 agent and 1 MCP client')
    expect(building.querySelector('em')!.getAttribute('title')).toBe('1 agent and @jonas’s MCP client')
    expect(fleet.getByText('Handed back').closest('.delivery-stat')!.textContent!.trim()).toBe('Handed back1In review or done today')
  })
})
