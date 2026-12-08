// @vitest-environment jsdom
import { act, cleanup, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agent, card, entry, hear, hubState, mount, standInHub } from './harness'
import { Work } from '../src/screens/Work'
import { UIContext } from '../src/ui'
import { clearTyping, setTyping } from '../src/data/typing'
import type { Activity } from '../src/data/model'

// A working card's page shows what its agent is writing as the hub passes it on: its words, or its reasoning marked as
// thinking, until the reply is on the card as what it said.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }
const said = (text: string, at: string): Activity => ({ at, by: 'a1', kind: 'said', text }) as Activity
const writing = () => document.querySelector('.stream-writing')

afterEach(() => {
  cleanup()
  clearTyping()
  vi.unstubAllGlobals()
})

describe('what the agent is writing, on its card', () => {
  it('shows its reasoning, then its words, as they come', async () => {
    standInHub(() => hubState({ agents: [agent], cards: [card('c1', 'working', { agentId: 'a1', activity: [said('Looking at the header.', '2026-12-07T10:00:00Z')] })] }))
    await mount(<UIContext.Provider value={ui}><Work id="c1" /></UIContext.Provider>)
    expect(writing()).toBeNull()

    act(() => setTyping('c1', 'reasoning', 'The colour is set in src/header.ts'))
    expect(writing()?.classList.contains('thinking')).toBe(true)
    expect(screen.getByText('Thinking')).toBeTruthy()
    expect(writing()?.textContent).toContain('The colour is set in src/header.ts')

    act(() => setTyping('c1', 'text', 'Making it green'))
    expect(writing()?.classList.contains('thinking')).toBe(false)
    expect(writing()?.textContent).toBe('Making it green')
    expect(writing()?.getAttribute('aria-hidden')).toBe('true')
  })

  it('keeps a whole reply until it’s on the card, then leaves it to the session', async () => {
    standInHub(() => hubState({ agents: [agent], cards: [card('c1', 'working', { agentId: 'a1', activity: [said('Looking at the header.', '2026-12-07T10:00:00Z')] })] }))
    await mount(<UIContext.Provider value={ui}><Work id="c1" /></UIContext.Provider>)
    // From the hub's socket, as the runner passes it on.
    await hear({ type: 'typing', card: 'c1', kind: 'text', text: 'Made it green.' })
    await hear({ type: 'typing', card: 'c1', kind: 'text', text: '' })
    // Still there while its words are on their way to the card.
    expect(writing()?.textContent).toBe('Made it green.')

    await hear({ type: 'entries', entries: [entry(2, { type: 'card.activity', id: 'c1', activity: said('Made it green.', '2026-12-07T10:01:00Z') })] })
    expect(writing()).toBeNull()
    expect(screen.getAllByText('Made it green.').length).toBeGreaterThan(0)
  })

  it('shows nothing on a card that isn’t being worked', async () => {
    standInHub(() => hubState({ agents: [agent], cards: [card('c1', 'review', { agentId: 'a1' })] }))
    await mount(<UIContext.Provider value={ui}><Work id="c1" /></UIContext.Provider>)
    act(() => setTyping('c1', 'text', 'Late words'))
    expect(writing()).toBeNull()
  })

  it('says an agent that hears reads a message at its next step, and another that it stops for it', async () => {
    const box = () => (screen.getByLabelText('Your comment') as HTMLInputElement).placeholder
    standInHub(() => hubState({ agents: [{ ...agent, runner: { tool: 'binders', access: 'full', timeoutMinutes: 45, worktrees: true } }], cards: [card('c1', 'working', { agentId: 'a1' })] }))
    await mount(<UIContext.Provider value={ui}><Work id="c1" /></UIContext.Provider>)
    expect(box()).toBe('Tell it something: it reads it at its next step…')
    cleanup()
    standInHub(() => hubState({ agents: [{ ...agent, runner: { tool: 'claude', access: 'full', timeoutMinutes: 45, worktrees: true } }], cards: [card('c1', 'working', { agentId: 'a1' })] }))
    await mount(<UIContext.Provider value={ui}><Work id="c1" /></UIContext.Provider>)
    expect(box()).toBe('Tell it something: it stops, reads it and carries on…')
  })
})
