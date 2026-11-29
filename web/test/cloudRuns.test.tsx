// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../src/data/model'
import { Agents } from '../src/screens/Agents'
import { ContextMenuHost } from '../src/components/ContextMenu'
import { agent, hubState, me, mount, standInHub } from './harness'

// Cloud runs on the Agents page: an agent set to work in the cloud shows where, and its runs as they go; its owner sets
// where its machines run.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const owner = { ...me, role: 'owner' }
const cloudy: Agent = { ...agent, id: 'c1', name: 'Cloudy', owner: me.user.login, runner: { tool: 'claude', access: 'full', timeoutMinutes: 60, worktrees: true }, cloud: { on: true, size: 'large', most: 2 } }

/** The stand-in hub, with an agent's runs in its presence and the hub's backends, keeping what's posted to cloud settings. */
function standIn(agents: Agent[], runs: unknown[] = []) {
  standInHub(() => hubState({ agents }), owner)
  const hub = globalThis.fetch
  const saved: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    if (url.split('?')[0] === '/api/state') return json({ version: 1, state: hubState({ agents }), presence: { c1: { at: new Date().toISOString(), listening: false, runs } } })
    if (url === '/api/cloud') return json({ backends: [{ id: 'host:m1', kind: 'host', label: 'Studio (your machine)', ready: true }, { id: 'local', kind: 'local', label: 'This hub’s own machine', ready: true }], runs: [] })
    if (url === '/api/agents/c1/cloud') {
      saved.push(JSON.parse(String(init?.body)))
      return json({ agent: cloudy })
    }
    return hub(url, init)
  }))
  return { saved }
}

describe('an agent in the cloud', () => {
  it('shows where it works and its runs as they go, with no runner of its own to start', async () => {
    standIn([cloudy], [{ id: 'run-1', job: 'card-9', title: 'Add a health check', state: 'running', backend: 'host:m1', size: 'large', since: new Date().toISOString() }])
    await mount(<Agents />)
    const card = (await screen.findByRole('heading', { name: 'Cloudy' })).closest('article') as HTMLElement
    await waitFor(() => expect(within(card).getByText('Add a health check')).toBeTruthy())
    expect(within(card).getByText(/Working on a machine of yours m1/)).toBeTruthy()
    expect(within(card).getByText('In the cloud, large')).toBeTruthy()
    expect(within(card).queryByText('Its runner isn’t running.')).toBeNull()
  })

  it('says nothing runs between jobs when it has none', async () => {
    standIn([cloudy])
    await mount(<Agents />)
    const card = (await screen.findByRole('heading', { name: 'Cloudy' })).closest('article') as HTMLElement
    expect(within(card).getByText(/Nothing running: a machine starts when there’s work/)).toBeTruthy()
  })

  it('has its owner choose where its machines run, how big and how many at once', async () => {
    const plain: Agent = { ...cloudy, cloud: undefined }
    const { saved } = standIn([plain])
    await mount(<><Agents /><ContextMenuHost /></>)
    fireEvent.click(await screen.findByRole('button', { name: 'More for Cloudy' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: /Run it in the cloud/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Cloudy in the cloud' })
    await within(dialog).findByRole('option', { name: 'Studio (your machine)' })
    fireEvent.change(within(dialog).getByLabelText(/Runs on/), { target: { value: 'host:m1' } })
    fireEvent.change(within(dialog).getByLabelText(/Machine size/), { target: { value: 'small' } })
    fireEvent.change(within(dialog).getByLabelText(/At once/), { target: { value: '3' } })
    fireEvent.change(within(dialog).getByLabelText(/Before each job/), { target: { value: 'mise install && npm ci' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved.at(-1)).toEqual({ on: true, backend: 'host:m1', size: 'small', most: 3, minutes: null, setup: 'mise install && npm ci' }))
  })
})

describe('Settings → Cloud runs', () => {
  it('lists where machines run, makes a host line, and adds a cloud', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const posted: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds' && (init?.method ?? 'GET') === 'GET') return json({ clouds: [], backends: [{ id: 'host:m1', kind: 'host', label: 'Studio (your machine)', ready: true }] })
      if (url === '/api/cloud/clouds') {
        posted.push(JSON.parse(String(init?.body)))
        return json({ cloud: { id: 'cloudflare:edge' } })
      }
      if (url === '/api/brain/machines/command') return json({ install: 'curl -fsSL https://hub.example/install | sh -s -- add --token bnj_abc' })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    expect(await screen.findByText('Studio (your machine)')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Make a line for a machine' }))
    expect(await screen.findByText('curl -fsSL https://hub.example/install | sh -s -- host --token bnj_abc')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add a cloud' }))
    fireEvent.click(screen.getByRole('radio', { name: 'Cloudflare' }))
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Edge' } })
    fireEvent.change(screen.getByLabelText(/Your Worker’s address/), { target: { value: 'https://binders.example.workers.dev' } })
    fireEvent.change(screen.getByLabelText(/Its secret/), { target: { value: 'the-right-secret-123' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add it' }))
    await waitFor(() => expect(posted).toEqual([{ kind: 'cloudflare', identity: 'managed', name: 'Edge', endpoint: 'https://binders.example.workers.dev', secret: 'the-right-secret-123' }]))
  })
})
