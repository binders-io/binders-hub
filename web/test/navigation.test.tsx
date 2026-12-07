// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { card, hubState, me, mount, note, settle, standInHub, standInRoute } from './harness'
import { lightNote } from '../../shared/notes.ts'
import App from '../src/App'
import { phoneQuery } from '../src/components/bits'
import { Palette } from '../src/components/Palette'
import { UIContext } from '../src/ui'

// How a person finds their way: the sidebar and the phone's tab bar in the order the work runs, the number keys that
// follow it, the Brain having a place, the binder's name on a phone, Add to Claude Code where it's used, and ⌘K's lists.

const asPhone = () => vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === phoneQuery, media: query, addEventListener() {}, removeEventListener() {} }))
const spaces = { ...me, space: 'acme', spaces: [{ id: 'acme', name: 'Acme' }] }
const open = async (hash: string) => {
  window.location.hash = hash
  await mount(<App />)
  await settle(100)
}
const sidebar = () => within(screen.getAllByRole('navigation', { name: 'Screens' })[0])
/** A link's name with the count or the key beside it left off: the first of its spans. */
const nameOf = (link: HTMLElement) => link.querySelector('span')!.textContent

beforeEach(() => {
  standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }, { id: 'b2', name: 'Other' }], cards: [card('c1', 'ready', { title: 'Fix the login' })] }), spaces)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('the sidebar', () => {
  it('follows the work: the board is called Board, and the Brain has its place', async () => {
    await open('#/home')
    expect(sidebar().getAllByRole('link').map(nameOf)).toEqual(['Home', 'Brain', 'Specs', 'Board', 'Change sets', 'Timeline', 'Delivery', 'Network', 'Agents', 'Settings'])
    expect([...document.querySelectorAll('.nav-label')].map((p) => p.textContent)).toEqual(['Build', 'Ship', 'Agents'])
    expect(sidebar().getByRole('link', { name: /^Network/ }).getAttribute('href')).toBe('#/network')
    expect(sidebar().getByRole('link', { name: /^Board/ }).getAttribute('href')).toBe('#/flow')
    expect(sidebar().getByRole('link', { name: /^Brain/ }).getAttribute('href')).toBe('#/brain')
    expect(sidebar().queryByRole('link', { name: /^Work/ })).toBeNull()
  })

  it('has the number keys in that order', async () => {
    await open('#/home')
    const hashes: string[] = []
    for (const key of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) {
      fireEvent.keyDown(window, { key })
      hashes.push(window.location.hash)
    }
    expect(hashes).toEqual(['#/home', '#/brain', '#/notes', '#/flow', '#/changes', '#/delivery', '#/agents', '#/network', '#/settings'])
  })

  it('folds to a rail of icons and back, with ⌘\\ or its button, and remembers it', async () => {
    await open('#/home')
    expect(document.querySelector('.sidebar')!.classList.contains('rail')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Make the sidebar a rail' }))
    expect(document.querySelector('.sidebar')!.classList.contains('rail')).toBe(true)
    expect(sidebar().getByRole('link', { name: /^Board/ }).getAttribute('title')).toBe('Board')
    expect(window.localStorage.getItem('binders-hub-rail')).toBe('1')
    fireEvent.keyDown(window, { key: '\\', metaKey: true })
    expect(document.querySelector('.sidebar')!.classList.contains('rail')).toBe(false)
    window.localStorage.removeItem('binders-hub-rail')
  })

  it('starts a new spec from anywhere, its button beside search or S, in the binder’s Specs folder', async () => {
    const { posted } = standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], cards: [] }), spaces)
    await open('#/home')
    expect(within(document.querySelector('.side-actions') as HTMLElement).queryByRole('button', { name: 'New card' })).toBeNull()
    fireEvent.click(within(document.querySelector('.side-actions') as HTMLElement).getByRole('button', { name: 'New spec' }))
    const changes = () => posted.flatMap((p) => p.changes).map((c) => c.change)
    await waitFor(() => expect(changes().find((c) => c.type === 'folder.put' && c.folder.name === 'Specs')).toBeTruthy())
    await waitFor(() => expect(changes().find((c) => c.type === 'note.put')).toBeTruthy())
    const spec = changes().find((c) => c.type === 'note.put')
    expect(spec).toMatchObject({ note: { binderId: 'b1', title: 'New spec' } })
    expect(window.location.hash).toBe(`#/notes/${(spec as { note: { id: string } }).note.id}`)
    // Asked again before a word is written in it, it opens the same one: no second "New spec", and no second folder.
    const first = window.location.hash
    // Home in the same app: opening another on top of it would be two apps, each with its own store, both hearing S.
    await act(async () => { window.location.hash = '#/home' })
    await waitFor(() => expect(document.querySelector('.side-actions')).toBeTruthy())
    await settle(50)
    fireEvent.keyDown(window, { key: 's', code: 'KeyS' })
    await waitFor(() => expect(window.location.hash).toBe(first))
    expect(changes().filter((c) => c.type === 'note.put')).toHaveLength(1)
    expect(changes().filter((c) => c.type === 'folder.put' && c.folder.name === 'Specs')).toHaveLength(1)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('shows each screen’s key beside its name, and marks the one you’re on', async () => {
    await open('#/flow')
    const board = sidebar().getByRole('link', { name: /^Board/ })
    expect(board.getAttribute('aria-current')).toBe('page')
    expect(board.querySelector('kbd')?.textContent).toBe('4')
    expect(sidebar().getByRole('link', { name: /^Brain/ }).getAttribute('aria-current')).toBeNull()
    cleanup()
    await open('#/brain')
    expect(sidebar().getByRole('link', { name: /^Brain/ }).getAttribute('aria-current')).toBe('page')
  })
})

describe('Specs in the sidebar', () => {
  it('starts loading the note it opens once the mouse rests on it: the one you were last on in the binder', async () => {
    cleanup()
    const notes = [lightNote({ ...note('first', '# First'), binderId: 'b1' }), lightNote({ ...note('plans', '# Plans'), binderId: 'b1' })]
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], notes, cards: [] }), spaces)
    window.localStorage.setItem('binders-last-note:b1', 'plans')
    const plans = standInRoute('GET', '/api/notes/plans/text', () => ({ text: '# Plans', editedAt: 'then' }))
    const first = standInRoute('GET', '/api/notes/first/text', () => ({ text: '# First', editedAt: 'then' }))
    await open('#/home')
    const specs = sidebar().getByRole('link', { name: /^Specs/ })
    // Passed over on the way somewhere else: nothing.
    fireEvent.pointerEnter(specs, { pointerType: 'mouse' })
    fireEvent.pointerLeave(specs, { pointerType: 'mouse' })
    await settle(120)
    expect([plans.length, first.length]).toEqual([0, 0])
    fireEvent.pointerEnter(specs, { pointerType: 'mouse' })
    await settle(120)
    expect([plans.length, first.length]).toEqual([1, 0])
    window.localStorage.removeItem('binders-last-note:b1')
  })
})

describe('Brain in the sidebar', () => {
  it('asks for who answers, the models, the conversation and what came in once the mouse rests on it, so the Brain is drawn with them', async () => {
    const mine = standInRoute('GET', '/api/brain/mine', () => ({ choice: 'auto', agents: [{ id: 'a1', name: 'Agent', able: true }], hub: { label: 'hub-model' }, using: { kind: 'agent', id: 'a1', name: 'Agent', able: true } }))
    const models = standInRoute('GET', '/api/inference', () => ({ models: [] }))
    const conversation = standInRoute('GET', '/api/brain/conversation', () => ({ turns: [] }))
    const feed = standInRoute('GET', '/api/listen/feed', () => ({ rows: [] }))
    await open('#/home')
    const brain = sidebar().getByRole('link', { name: /^Brain/ })
    fireEvent.pointerEnter(brain, { pointerType: 'mouse' })
    fireEvent.pointerLeave(brain, { pointerType: 'mouse' })
    await settle(120)
    expect([mine.length, models.length, conversation.length, feed.length]).toEqual([0, 0, 0, 0])
    fireEvent.pointerEnter(brain, { pointerType: 'mouse' })
    await settle(120)
    expect([mine.length, models.length, conversation.length, feed.length]).toEqual([1, 1, 1, 1])
    // Opened a moment later, it asks for none of them again, and the menu of who answers is there as it's drawn.
    fireEvent.pointerDown(brain)
    act(() => { window.location.hash = '#/brain' })
    await screen.findByRole('textbox', { name: 'Ask or tell the Brain' })
    expect(screen.getByRole('combobox', { name: 'Who answers' })).toBeTruthy()
    await settle(50)
    expect([mine.length, models.length, conversation.length, feed.length]).toEqual([1, 1, 1, 1])
  })
})

describe('the board’s name', () => {
  it('is Board in the page’s title and the tab’s, and a card’s own page stays Card', async () => {
    await open('#/flow')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Board')
    expect(document.title).toBe('Board · Binders Hub')
    cleanup()
    await open('#/work/c1')
    expect(document.querySelector('.topbar-title')?.textContent).toBe('Card')
    expect(document.title).toBe('Fix the login · Binders Hub')
  })
})

describe('on a phone', () => {
  beforeEach(asPhone)

  it('has Home, the Brain, Board, Specs and Agents in the tab bar, Change sets and the rest in the menu', async () => {
    await open('#/flow')
    const bar = within(screen.getByRole('navigation', { name: 'Main screens' }))
    expect(bar.getAllByRole('link').map(nameOf)).toEqual(['Home', 'Brain', 'Board', 'Specs', 'Agents'])
    expect(bar.getByRole('link', { name: /^Board/ }).getAttribute('aria-current')).toBe('page')
    expect(bar.getByRole('link', { name: /^Brain/ }).getAttribute('href')).toBe('#/brain')
    expect(bar.queryByRole('link', { name: /^Change/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }))
    const menu = within(await screen.findByRole('dialog', { name: 'Menu' }))
    expect(menu.getByRole('link', { name: /^Change sets/ }).getAttribute('href')).toBe('#/changes')
  })

  it('closes the menu when the screen changes from outside it, as the browser’s Back does', async () => {
    await open('#/flow')
    fireEvent.click(screen.getByRole('button', { name: 'Menu' }))
    expect(await screen.findByRole('dialog', { name: 'Menu' })).toBeTruthy()
    act(() => { window.location.hash = '#/notes'; window.dispatchEvent(new HashChangeEvent('hashchange')) })
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Menu' })).toBeNull())
  })

  it('puts a dot on the menu’s button when something waits in a screen only the menu has', async () => {
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], changeSets: [{ id: 'cs1', binderId: 'b1', number: 4, title: 'Login work', summary: '', state: 'review', prIds: ['o/r#1'], noteIds: [] }] }), spaces)
    asPhone()
    await open('#/home')
    const button = screen.getByRole('button', { name: 'Menu' })
    expect(button.querySelector('.menu-dot')).toBeTruthy()
    expect(document.getElementById(button.getAttribute('aria-describedby')!)!.textContent).toBe('1 thing waits on you in the menu')
    cleanup()
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }] }), spaces)
    asPhone()
    await open('#/home')
    expect(screen.getByRole('button', { name: 'Menu' }).querySelector('.menu-dot')).toBeNull()
  })

  it('says which binder you’re in beside the screen’s name, and opens the menu when it’s pressed', async () => {
    await open('#/notes')
    const topbar = within(document.querySelector('.topbar') as HTMLElement)
    const where = topbar.getByRole('button', { name: 'Acme: open the menu' })
    expect(where.textContent).toBe('Acme')
    expect(topbar.getByRole('heading', { level: 1 }).textContent).toBe('Specs')
    expect(screen.queryByRole('dialog', { name: 'Menu' })).toBeNull()
    fireEvent.click(where)
    expect(await screen.findByRole('dialog', { name: 'Menu' })).toBeTruthy()
  })
})

describe('the style guide', () => {
  it('is at #/kit, with the kit’s pieces, and linked from nowhere', async () => {
    await open('#/kit')
    expect(await screen.findByRole('heading', { level: 2, name: 'The kit' }, { timeout: 10_000 })).toBeTruthy()
    expect(document.querySelector('.topbar-title')?.textContent).toBe('Style guide')
    expect(document.querySelector('a[href="#/kit"]')).toBeNull()
  })
})

describe('on a bigger screen', () => {
  it('has no binder name in the top bar: the switcher is in the sidebar', async () => {
    await open('#/notes')
    expect(document.querySelector('.topbar-binder')).toBeNull()
  })
})

describe('Add to Claude Code', () => {
  it('has left the top bar', async () => {
    await open('#/home')
    expect(within(document.querySelector('.topbar') as HTMLElement).queryByRole('button', { name: 'Add to Claude Code' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add to Claude Code' })).toBeNull()
  })

  it('is on the Agents page, one of the ways in Add an agent, said not to be an agent', async () => {
    await open('#/agents')
    fireEvent.click(await screen.findByRole('button', { name: 'Add an agent' }))
    const way = await screen.findByRole('button', { name: /Use this hub from Claude Code/ })
    expect(way.textContent).toContain('It isn’t an agent: it takes no cards.')
    fireEvent.click(way)
    const dialog = await screen.findByRole('dialog', { name: 'Add an agent' })
    expect(await within(dialog).findByRole('heading', { name: 'Paste one command' })).toBeTruthy()
    expect(dialog.querySelector('pre')?.textContent).toBe(`claude mcp add --transport http --scope user binders-hub ${window.location.origin}/mcp`)
  })

  it('is on Your account, the first way to connect a client, with the same command', async () => {
    standInRoute('GET', '/api/tokens', () => ({ tokens: [] }))
    await open('#/account')
    fireEvent.click(await screen.findByRole('button', { name: 'Connect a client' }))
    const dialog = await screen.findByRole('dialog', { name: 'Connect a client' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Claude Code Recommended' }))
    expect(dialog.querySelector('pre')?.textContent).toBe(`claude mcp add --transport http --scope user binders-hub ${window.location.origin}/mcp`)
  })
})

describe('⌘K', () => {
  const ui = (binder: string) => ({ openItem: () => {}, openPalette: () => {}, binder, setBinder: () => {} })
  const sent = () => vi.mocked(fetch).mock.calls.filter(([url]) => url === '/api/changes').flatMap(([, init]) => (JSON.parse(String(init?.body)) as { changes: { change: { type: string; note?: { binderId: string; id: string } } }[] }).changes.map((c) => c.change))

  it('goes to the screens in the sidebar’s order, Board and the Brain among them', async () => {
    await mount(<UIContext.Provider value={ui('b1')}><Palette onClose={() => {}} /></UIContext.Provider>)
    const go = within(screen.getByRole('group', { name: 'Go to' }))
    expect(go.getAllByRole('option').map((o) => o.querySelector('span')!.textContent)).toEqual(['Home', 'Brain', 'Specs', 'Board', 'Change sets', 'Timeline', 'Delivery', 'Network', 'Agents', 'Settings', 'Your account'])
    fireEvent.click(go.getByRole('option', { name: /^Board/ }))
    expect(window.location.hash).toBe('#/flow')
  })

  it('makes New note in the binder you’re in, as N does', async () => {
    await mount(<UIContext.Provider value={ui('b2')}><Palette onClose={() => {}} /></UIContext.Provider>)
    fireEvent.click(screen.getByRole('option', { name: /^New note/ }))
    await waitFor(() => expect(sent().find((c) => c.type === 'note.put')?.note?.binderId).toBe('b2'))
    expect(window.location.hash).toBe(`#/notes/${sent().find((c) => c.type === 'note.put')!.note!.id}`)
  })

  it('makes it in the first binder when all of them are showing', async () => {
    await mount(<UIContext.Provider value={ui('all')}><Palette onClose={() => {}} /></UIContext.Provider>)
    fireEvent.click(screen.getByRole('option', { name: /^New note/ }))
    await waitFor(() => expect(sent().find((c) => c.type === 'note.put')?.note?.binderId).toBe('b1'))
  })
})
