// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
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
    await waitFor(() => expect(document.querySelector('.cloud-totals')?.textContent).toBe('2 runs · 1 h 30 m · about $0.16 · 1 didn’t finish'))
    expect(screen.getByText('Fix the login')).toBeTruthy()
    expect(screen.getByText(/its machine ended before it asked for its job/)).toBeTruthy()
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
