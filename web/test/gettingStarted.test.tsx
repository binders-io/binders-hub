// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agent, card, hubState, me, mount, note, standInHub, standInRoute } from './harness'
import { Home } from '../src/screens/Home'
import { Agents } from '../src/screens/Agents'
import { parse } from '../src/route'
import { UIContext } from '../src/ui'

// A new Binder's Home: its owners and admins get the steps that make it work, ticked off by what the hub knows, until
// they're done or hidden. A Binder that's going already never shows them.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {}, askQuestion: () => {} }
const owner = { ...me, role: 'owner', space: 'acme' }
const fresh = () => hubState({ cards: [], agents: [], binders: [{ id: 'main', name: 'Acme' }], notes: [note('welcome', '# Welcome')] })
const members = (n: number) => standInRoute('GET', '/api/spaces', () => ({ spaces: [{ id: 'acme', name: 'Acme', role: 'owner', createdAt: 'then', managers: [{ login: 'you', role: 'owner' }], members: Array.from({ length: n }, (_, i) => ({ login: i ? `p${i}` : 'you', role: i ? 'member' : 'owner' })) }], mayCreate: false }))

const open = () => mount(<UIContext.Provider value={ui}><Home /></UIContext.Provider>)
const steps = () => screen.queryByRole('region', { name: 'Getting started' })
const stepNames = () => within(steps()!).getAllByRole('listitem').map((li) => li.querySelector('b')!.textContent)

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('getting started on Home', () => {
  it('shows a new Binder’s owner the four steps, the first to do with its button filled', async () => {
    standInHub(fresh, owner)
    members(1)
    await open()
    expect(stepNames()).toEqual(['Add an agent', 'Connect GitHub', 'Write a spec and Distill it', 'Invite your team'])
    expect(within(steps()!).getByText('0 of 4 done')).toBeTruthy()
    const add = within(steps()!).getByRole('link', { name: 'Add an agent' })
    expect(add.getAttribute('href')).toBe('#/agents/add')
    expect(add.className).toContain('primary')
    expect(within(steps()!).getByRole('link', { name: 'Open the welcome note' }).getAttribute('href')).toBe('#/notes/welcome')
  })

  it('ticks off what the hub already has: an agent, a repo, a team', async () => {
    standInHub(() => ({ ...fresh(), agents: [agent], binders: [{ id: 'main', name: 'Acme', repo: 'acme/web' }] }), owner)
    members(3)
    await open()
    expect(await within(steps()!).findByText('3 of 4 done')).toBeTruthy()
    expect(stepNames()).toEqual(['Add an agent (done)', 'Connect GitHub (done)', 'Write a spec and Distill it', 'Invite your team (done)'])
    expect(within(steps()!).getByRole('link', { name: 'Open the welcome note' }).className).toContain('primary')
  })

  it('isn’t on a Binder that has cards already, nor for a member or a reader', async () => {
    standInHub(() => ({ ...fresh(), cards: [card('c1')] }), owner)
    await open()
    expect(steps()).toBeNull()
    cleanup()
    for (const role of ['member', 'reader']) {
      standInHub(fresh, { ...owner, role })
      await open()
      expect(steps()).toBeNull()
      cleanup()
    }
  })

  it('stays hidden once hidden, and stays shown in this browser after the first card until it’s done', async () => {
    standInHub(fresh, owner)
    members(1)
    await open()
    expect(steps()).toBeTruthy()
    cleanup()

    // Its first card came: the steps carry on, here.
    const kept = Object.keys(window.localStorage).filter((k) => k.startsWith('binders-getting-started')).map((k) => [k, window.localStorage.getItem(k)!])
    expect(kept.length).toBe(1)
    standInHub(() => ({ ...fresh(), cards: [card('c1')] }), owner)
    kept.forEach(([k, v]) => window.localStorage.setItem(k, v))
    members(1)
    await open()
    expect(await within(steps()!).findByText('1 of 4 done')).toBeTruthy()
    expect(stepNames()).toContain('Write a spec and Distill it (done)')

    fireEvent.click(screen.getByRole('button', { name: 'Hide getting started' }))
    expect(steps()).toBeNull()
    cleanup()
    await open()
    expect(steps()).toBeNull()
  })
})

describe('the address of adding an agent', () => {
  it('opens adding one on the agents page, and closing it takes the address back to the agents', async () => {
    standInHub(fresh, owner)
    window.location.hash = '#/agents/add'
    await mount(<UIContext.Provider value={ui}><Agents add /></UIContext.Provider>)
    const dialog = await screen.findByRole('dialog', { name: 'Add an agent' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add an agent' })).toBeNull())
    expect(window.location.hash).toBe('#/agents')
  })

  it('doesn’t open adding one for a reader', async () => {
    standInHub(fresh, { ...owner, role: 'reader' })
    await mount(<UIContext.Provider value={ui}><Agents add /></UIContext.Provider>)
    expect(screen.queryByRole('dialog', { name: 'Add an agent' })).toBeNull()
  })

  it('is the agents with add, and nothing else after agents', () => {
    expect(parse('#/agents/add')).toEqual({ screen: 'agents', id: 'add' })
    expect(parse('#/agents/other')).toEqual({ screen: 'agents' })
    expect(parse('#/agents')).toEqual({ screen: 'agents' })
  })
})
