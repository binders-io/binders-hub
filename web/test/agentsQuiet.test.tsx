// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { Agents } from '../src/screens/Agents'
import { agent, hubState, mount, standInHub, standInRoute } from './harness'

// An agent whose machine hasn't connected in two weeks is folded under the rest, where it can be revoked, alone or with
// the others like it: a hub that's had machines come and go kept a card up top for each, for good.

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 3600_000).toISOString()
const old = { ...agent, id: 'old', name: 'Old laptop', createdAt: daysAgo(90), lastSeen: daysAgo(30) }
const never = { ...agent, id: 'never', name: 'Never started', createdAt: daysAgo(40) }
const lately = { ...agent, id: 'lately', name: 'Seen lately', createdAt: daysAgo(90), lastSeen: daysAgo(3) }
const fresh = { ...agent, id: 'fresh', name: 'Just added', createdAt: daysAgo(1) }
const model = { ...agent, id: 'model', name: 'Hub model', createdAt: daysAgo(60), endpoint: { kind: 'openai', baseUrl: 'http://model.test/v1', model: 'm', takes: { cards: true, chats: true }, ready: { ok: true, at: daysAgo(60) } } } as never

const quietGroup = () => screen.getByText('Not heard from in two weeks').closest('details') as HTMLElement
const topCards = () => [...document.querySelectorAll('.page-column > .agent-grid h3')].map((h) => h.textContent)

describe('agents not heard from in two weeks', () => {
  it('fold under the rest; one seen lately, one just added and one the hub runs stay up top', async () => {
    standInHub(() => hubState({ agents: [old, never, lately, fresh, model] }))
    await mount(<Agents />)
    await screen.findByText('Not heard from in two weeks')
    expect(within(quietGroup()).getByText('2')).toBeTruthy()
    expect(topCards().sort()).toEqual(['Hub model', 'Just added', 'Seen lately'])
    const folded = [...quietGroup().querySelectorAll('.agent-grid h3')].map((h) => h.textContent).sort()
    expect(folded).toEqual(['Never started', 'Old laptop'])
    // Seen weeks ago is said as a date: "Seen on Nov 6", where it used to read "Seen Nov 6 ago".
    expect(within(quietGroup()).getByText(/^Seen on [A-Z][a-z]{2} \d+$/)).toBeTruthy()
    expect(within(quietGroup()).queryByText(/[A-Z][a-z]{2} \d+ ago/)).toBeNull()
  })

  it('are revoked all at once, after a second press', async () => {
    standInHub(() => hubState({ agents: [old, never, lately] }))
    const gone: string[] = []
    for (const id of ['old', 'never', 'lately']) standInRoute('DELETE', `/api/agents/${id}`, () => { gone.push(id); return { ok: true } })
    await mount(<Agents />)
    fireEvent.click(await screen.findByText('Not heard from in two weeks'))
    fireEvent.click(within(quietGroup()).getByRole('button', { name: /Revoke all 2/ }))
    expect(gone).toEqual([])
    fireEvent.click(within(quietGroup()).getByRole('button', { name: /Revoke all 2\? Press again/ }))
    await waitFor(() => expect(gone.sort()).toEqual(['never', 'old']))
  })

  it('leave the top saying none has connected lately, not that there are none', async () => {
    standInHub(() => hubState({ agents: [old] }))
    await mount(<Agents />)
    expect(await screen.findByText('No agent has connected lately')).toBeTruthy()
    expect(screen.queryByText('No agents yet')).toBeNull()
  })

  it('aren’t a group at all when every agent has been heard from', async () => {
    standInHub(() => hubState({ agents: [lately, fresh] }))
    await mount(<Agents />)
    await screen.findByText('Seen lately')
    expect(screen.queryByText('Not heard from in two weeks')).toBeNull()
  })
})
