// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../src/data/model'
import { Agents } from '../src/screens/Agents'
import { agent, hubState, me, mount, standInHub } from './harness'

// Cloud runners' telemetry: what's running now, the month's time and cost by cloud, agent and Binder, each run with how
// it ended, a cloud's own prices, and each agent's month on its card.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const owner = { ...me, role: 'owner' }
const cloudy: Agent = { ...agent, id: 'c1', name: 'Cloudy', owner: me.user.login, runner: { tool: 'claude', access: 'full', timeoutMinutes: 60, worktrees: true }, cloud: { on: true, size: 'medium', most: 2 } }
const usage = {
  month: '2026-11',
  totals: { runs: 2, minutes: 90, cost: 0.16, failed: 1, idle: 0 },
  byBackend: [{ id: 'aws:aws-us-east-1', name: 'AWS Lambda MicroVMs (AWS us-east-1)', runs: 2, minutes: 90, cost: 0.16, failed: 1 }],
  byAgent: [{ id: 'test/c1', name: 'Cloudy', runs: 2, minutes: 90, cost: 0.16, failed: 1 }],
  byBinder: [{ id: 'test', name: 'Test', runs: 2, minutes: 90, cost: 0.16, failed: 1 }],
  idle: [],
  recent: [
    { id: 'run-2', binderName: 'Test', agentName: 'Cloudy', title: 'Fix the login', backendLabel: 'AWS Lambda MicroVMs (AWS us-east-1)', endedAt: '2026-11-29T10:00:00Z', minutes: 60, outcome: 'failed', why: 'its machine ended before it asked for its job', cost: 0.11 },
    { id: 'run-1', binderName: 'Test', agentName: 'Cloudy', title: 'Write the docs', backendLabel: 'AWS Lambda MicroVMs (AWS us-east-1)', endedAt: '2026-11-29T09:00:00Z', minutes: 30, outcome: 'done', cost: 0.05 },
  ],
}

function standIn(posted: unknown[] = []) {
  standInHub(() => hubState({ agents: [cloudy] }), owner)
  const hub = globalThis.fetch
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    if (url === '/api/cloud/clouds') return json({ clouds: [{ id: 'aws:aws-us-east-1', kind: 'aws', name: 'AWS us-east-1', addedBy: 'you', ready: true, rates: { perCpuHour: 0.1 } }], backends: [{ id: 'aws:aws-us-east-1', kind: 'aws', label: 'AWS Lambda MicroVMs (AWS us-east-1)', ready: true }] })
    if (url === '/api/cloud/now') return json({ runs: [{ id: 'run-3', binderName: 'Test', agentName: 'Cloudy', title: 'Add the tests', backendLabel: 'AWS Lambda MicroVMs (AWS us-east-1)', size: 'medium', cpus: 2, memoryGb: 4, state: 'running', since: new Date().toISOString(), minutes: 12, cost: 0.03 }] })
    if (url.startsWith('/api/cloud/usage')) return json(usage)
    if (url.startsWith('/api/cloud/clouds/') && init?.method === 'PATCH') {
      posted.push(JSON.parse(String(init.body)))
      return json({ cloud: {} })
    }
    return hub(url, init)
  }))
}

describe('Settings → Cloud runners', () => {
  it('shows what’s running now, the month’s time and cost, and each run with how it ended', async () => {
    standIn()
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    expect(await screen.findByText('Add the tests')).toBeTruthy()
    expect(screen.getByText('about $0.03')).toBeTruthy()
    await waitFor(() => expect(document.querySelector('.cloud-totals')?.textContent).toBe('2 runs, 1 didn’t finish · 1 h 30 m · about $0.16'))
    expect(screen.getByText('Fix the login')).toBeTruthy()
    expect(screen.getByText(/its machine ended before it asked for its job/)).toBeTruthy()
    // By cloud, agent and Binder: each name whole, its runs, time and cost beside it.
    const byCloud = screen.getByRole('list', { name: 'By cloud' })
    expect(byCloud.textContent).toBe('AWS Lambda MicroVMs (AWS us-east-1)2 runs, 1 didn’t finish · 1 h 30 m · $0.16')
  })

  it('folds runs in a row that failed the same way into one line, and says a cloud refusing every start is left alone', async () => {
    standIn()
    const refused = (i: number) => ({ id: `run-f${i}`, binderName: 'Test', agentName: 'Cloudy', title: `Card ${i}`, backendLabel: 'AWS Lambda MicroVMs (AWS us-east-1)', endedAt: `2026-11-30T04:2${9 - i}:00Z`, minutes: 0, outcome: 'failed', why: 'AWS Lambda MicroVMs (AWS us-east-1) didn’t start its machine: 1 validation error', cost: 0 })
    usage.recent = [refused(0), refused(1), refused(2), ...usage.recent]
    const hub = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/cloud/now') return new Response(JSON.stringify({ runs: [], paused: [{ backend: 'aws:aws-us-east-1', label: 'AWS Lambda MicroVMs (AWS us-east-1)', until: '2026-11-30T04:45:00Z', why: 'AWS Lambda MicroVMs (AWS us-east-1) didn’t start its machine: 1 validation error' }] }), { headers: { 'content-type': 'application/json' } })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    const table = await screen.findByRole('table', { name: 'Recent runs' })
    await waitFor(() => expect(within(table).getAllByRole('row').length).toBe(1 + 3))
    expect(within(table).getByText('3 runs')).toBeTruthy()
    expect(within(table).getByText('Cloudy · the last for “Card 0”')).toBeTruthy()
    expect(await screen.findByText(/AWS Lambda MicroVMs didn’t start a machine three times in a row, so no job goes to it until/)).toBeTruthy()
    usage.recent = usage.recent.slice(3)
  })

  it('takes a cloud’s own prices, left empty for its list prices', async () => {
    const posted: unknown[] = []
    standIn(posted)
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('button', { name: 'Prices' }))
    const core = await screen.findByLabelText(/A core, an hour/)
    expect((core as HTMLInputElement).value).toBe('0.1')
    fireEvent.change(core, { target: { value: '0.08' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(posted).toEqual([{ perCpuHour: '0.08', perGiBHour: '', perRunStart: '', idlePerHour: '' }]))
  })
})

describe('an agent’s card', () => {
  it('says its time and cost in the cloud this month', async () => {
    standIn()
    await mount(<Agents />)
    expect(await screen.findByText('This month in the cloud: 1 h 30 m · about $0.16 · 2 runs')).toBeTruthy()
  })
})
