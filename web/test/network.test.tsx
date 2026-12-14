// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { card, hubState, mount, settle, standInHub } from './harness'
import { Network, NetworkMap } from '../src/screens/Network'
import type { Agent } from '../src/data/model'

// The agent network: the agents with the cards they hold, the queue, the people the work waits on, the pipeline's counts,
// and what a node holds when it's pressed.

const agent = (id: string, name: string, over: Partial<Agent> = {}): Agent => ({ id, name, provider: 'claude', owner: 'maya', repos: ['acme/web'], binders: [], skills: [], createdAt: 'then', ...over })

beforeEach(() => {
  standInHub(() => hubState({
    agents: [agent('a1', 'Claude Code · web'), agent('a2', 'Codex', { provider: 'openai' })],
    cards: [
      card('c1', 'working', { title: 'Build the toggle', agentId: 'a1', progress: 0.4, doing: 'Writing the toggle', issue: { repo: 'acme/web', number: 12, url: '' } }),
      card('c2', 'blocked', { title: 'Which price?', agentId: 'a2', needsYou: 'Monthly or yearly first?' }),
      card('c3', 'ready', { title: 'Write the docs' }),
      card('c4', 'proposed', { title: 'Maybe later' }),
    ],
  }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the network', () => {
  it('draws what an agent holds as far as there’s room, and the rest as a count that opens the agent', async () => {
    const held = Array.from({ length: 9 }, (_, i) => card(`h${i}`, i === 8 ? 'blocked' : 'working', { title: `Held ${i}`, agentId: 'a1', createdAt: `2026-01-0${i + 1}`, ...(i === 8 ? { needsYou: 'Which one?' } : {}) }))
    const queue = Array.from({ length: 12 }, (_, i) => card(`q${i}`, 'ready', { title: `Queued ${i}`, createdAt: `2026-02-${String(i + 10)}` }))
    standInHub(() => hubState({ agents: [agent('a1', 'Claude Code · web'), agent('a2', 'Codex')], cards: [...held, ...queue] }))
    await mount(<Network />)
    await settle(50)
    // The one asking comes first; the rest that fit are the first taken.
    expect(screen.getByRole('button', { name: 'Held 8: asks you' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /^Held \d: Being built$/ })).toHaveLength(4)
    expect(screen.queryByRole('button', { name: /^Held 7/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '4 more cards: open the agent' }))
    const side = within(screen.getByRole('complementary', { name: 'The network' }))
    expect(side.getByRole('heading', { name: 'Claude Code · web' })).toBeTruthy()
    expect(side.getByRole('link', { name: /Held 7/ })).toBeTruthy()
    // The queue: its first few, and how many after them.
    expect(screen.getAllByRole('button', { name: /^Queued \d+: Ready$/ })).toHaveLength(7)
    expect(screen.getByRole('button', { name: '5 more in the queue: open the board' })).toBeTruthy()
  })

  it('shows each agent, the cards it holds and the queue, each a button named for what it is', async () => {
    await mount(<Network />)
    await settle(50)
    expect(screen.getByRole('button', { name: /^Claude Code · web: Writing the toggle/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: /^Codex: Asks you/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: '#12 Build the toggle: Being built' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Which price?: asks you' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Write the docs: Ready' })).toBeTruthy()
    // A proposed card isn't in the network: nobody has said yes to it.
    expect(screen.queryByRole('button', { name: /Maybe later/ })).toBeNull()
  })

  it('counts the work from a note to production', async () => {
    await mount(<Network />)
    await settle(50)
    const pipeline = within(screen.getByRole('list', { name: 'The work, from a note to production' }))
    expect(pipeline.getByRole('link', { name: /1\s*Proposed/ })).toBeTruthy()
    expect(pipeline.getByRole('link', { name: /1\s*Ready/ })).toBeTruthy()
    expect(pipeline.getByRole('link', { name: /1\s*Building/ })).toBeTruthy()
    expect(pipeline.getByRole('link', { name: /1\s*Blocked/ })).toBeTruthy()
  })

  it('shows what an agent holds when it’s pressed, and puts it down with Escape', async () => {
    await mount(<Network />)
    await settle(50)
    fireEvent.click(screen.getByRole('button', { name: /^Codex: Asks you/ }))
    const side = within(screen.getByRole('complementary', { name: 'The network' }))
    expect(side.getByRole('heading', { name: 'Codex' })).toBeTruthy()
    expect(side.getByRole('link', { name: /Which price\?/ })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await settle(20)
    expect(side.queryByRole('heading', { name: 'Codex' })).toBeNull()
  })

  it('shows the question on a card that asks, with a way to answer it', async () => {
    await mount(<Network />)
    await settle(50)
    fireEvent.click(screen.getByRole('button', { name: 'Which price?: asks you' }))
    const side = within(screen.getByRole('complementary', { name: 'The network' }))
    expect(side.getByText('Monthly or yearly first?')).toBeTruthy()
    expect(side.getByRole('button', { name: 'Answer it' })).toBeTruthy()
  })

  it('says how to start when there are no agents', async () => {
    standInHub(() => hubState({ agents: [], cards: [] }))
    await mount(<Network />)
    await settle(50)
    expect(screen.getByText('No agents in the network yet')).toBeTruthy()
    expect(screen.getByRole('link', { name: /Add an agent/ }).getAttribute('href')).toBe('#/agents')
  })
})

describe('work through an MCP client', () => {
  it('shows the client beside the agents, by the name it goes by, with the card it took', async () => {
    standInHub(() => hubState({
      agents: [agent('a1', 'Claude Code · web')],
      cards: [
        card('c1', 'working', { title: 'Build the toggle', agentId: 'a1' }),
        // Taken by maya's own Claude Code, connected to the hub as her: no agent of the hub's holds it.
        card('c5', 'working', { title: 'Tidy the docs', heldBy: { login: 'maya', as: 'Claude Code' }, doing: 'Reading the docs' }),
        // One it finished is no longer in flight: it isn't what keeps the client on the map.
        card('c6', 'live', { title: 'Old work', heldBy: { login: 'maya', as: 'Claude Code' } }),
      ],
    }))
    await mount(<Network />)
    await settle(50)
    const client = screen.getByRole('button', { name: 'Claude Code, @maya’s MCP client: Reading the docs' })
    expect(screen.getByRole('button', { name: 'Tidy the docs: Being built' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Old work/ })).toBeNull()
    // Pressed, it says whose it is and what it holds, and offers no agent's settings: it isn't one.
    fireEvent.click(client)
    const side = within(screen.getByRole('complementary', { name: 'The network' }))
    expect(side.getByText('@maya’s MCP client')).toBeTruthy()
    expect(side.getByRole('link', { name: /Tidy the docs/ })).toBeTruthy()
    expect(side.queryByRole('link', { name: /Agent settings/ })).toBeNull()
  })

  it('springs its nodes into place the first time it opens, and draws them in place when it opens again', async () => {
    // Home's map, opened from another screen and back, the way a person comes back to Home.
    function Toggle() {
      const [open, setOpen] = useState(false)
      return <>{open && <NetworkMap compact onPick={() => {}} />}<button type="button" onClick={() => setOpen(!open)}>Home</button></>
    }
    await mount(<Toggle />)
    const agentNode = () => document.querySelector<HTMLElement>('.network-node.node-agent')!
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(agentNode().style.opacity).toBe('0')
    await settle(50)
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(document.querySelector('.network-node')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Home' }))
    expect(agentNode().style.opacity).not.toBe('0')
  })

  it('isn’t drawn once it holds nothing in flight', async () => {
    standInHub(() => hubState({ agents: [agent('a1', 'Claude Code · web')], cards: [card('c6', 'live', { title: 'Old work', heldBy: { login: 'maya', as: 'Claude Code' } })] }))
    await mount(<Network />)
    await settle(50)
    expect(screen.queryByRole('button', { name: /MCP client/ })).toBeNull()
  })

  it('draws a connected client as available before it holds a card', async () => {
    const now = new Date().toISOString()
    standInHub(() => hubState({ agents: [agent('a1', 'Claude Code · web')], cards: [] }), undefined, { 'client:maya:claude code': { at: now, listening: false, client: { login: 'maya', as: 'Claude Code' } } })
    await mount(<Network />)
    await settle(50)
    const client = screen.getByRole('button', { name: 'Claude Code, @maya’s MCP client: Connected, available' })
    fireEvent.click(client)
    const side = within(screen.getByRole('complementary', { name: 'The network' }))
    expect(side.getByText(/claim_task/)).toBeTruthy()
  })
})

