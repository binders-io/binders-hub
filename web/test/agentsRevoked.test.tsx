import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { Agents } from '../src/screens/Agents'
import { agent, hubState, mount, standInHub } from './harness'

// Revoking an agent is for good: the page says they were, lists them apart, and a schedule left with one says so.

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const schedule = { id: 's1', noteId: 'n1', binderId: 'b1', agentId: 'a1', cron: '0 9 * * 1', tz: 'UTC', enabled: true, createdAt: '2026-01-01T00:00:00Z', createdBy: 'you' } as never

describe('agents that were revoked', () => {
  it('says they were, rather than that there have never been any, and lists them apart', async () => {
    standInHub(() => hubState({ agents: [{ ...agent, revoked: true }, { ...agent, id: 'a2', name: 'Second', revoked: true }] }))
    await mount(<Agents />)
    expect(await screen.findByText('No agents working here now')).toBeTruthy()
    expect(screen.getByText(/All 2 here were revoked/)).toBeTruthy()
    fireEvent.click(screen.getByText('Revoked'))
    expect(screen.getByText('Second')).toBeTruthy()
  })

  it('says so on a schedule left with one', async () => {
    standInHub(() => hubState({ agents: [{ ...agent, revoked: true }], schedules: [schedule] }))
    await mount(<Agents />)
    expect(await screen.findByText(/was revoked: this runs for no one until it’s given another agent/)).toBeTruthy()
  })

  it('says nothing of the kind when there never were any', async () => {
    standInHub(() => hubState({ agents: [] }))
    await mount(<Agents />)
    expect(await screen.findByText('No agents yet')).toBeTruthy()
    expect(screen.queryByText('Revoked')).toBeNull()
  })
})
