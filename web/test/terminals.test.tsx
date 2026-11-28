// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agent, card, FakeSocket, hubState, mount, settle, standInHub, standInRoute } from './harness'
import { Terminals } from '../src/screens/Terminals'
import { OpenInTerminals } from '../src/components/OpenInTerminals'
import { mux, MuxConnection, type PaneMessage } from '../src/data/mux'
import { layouts, panesOf, type Layouts, type PaneTile } from '../src/data/layouts'
import { cockpitFor } from '../src/data/cockpit'
import type { MachineTerminals } from '../../shared/terminal.ts'

// Terminals: the multiplexer's screen, its one socket to the hub, the layout it keeps for you, and a card's cockpit.
// jsdom has no canvas for a real terminal, so xterm is stood in for by one that keeps what was written to it.

const xterms = vi.hoisted(() => ({ made: [] as { box?: HTMLElement; written: string[]; disposed: boolean }[] }))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 100
    rows = 30
    options: Record<string, unknown> = {}
    modes = { applicationCursorKeysMode: false }
    box?: HTMLElement
    written: string[] = []
    disposed = false
    constructor() { xterms.made.push(this) }
    loadAddon() {}
    open(box: HTMLElement) { this.box = box }
    write(data: string) { this.written.push(data) }
    reset() { this.written = [] }
    onData() { return { dispose() {} } }
    focus() {}
    paste() {}
    dispose() { this.disposed = true }
  },
}))
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} } }))
vi.mock('@xterm/addon-web-links', () => ({ WebLinksAddon: class {} }))

type Sent = { type: string; pane: string; space?: string; agent?: string; sid?: string; data?: string }

const muxSocket = () => FakeSocket.open.find((s) => s.url.includes('/api/me/terminals/mux'))!
const sent = (socket = muxSocket()) => socket.sent.map((s) => JSON.parse(s) as Sent)
const opens = () => sent().filter((m) => m.type === 'open')
const say = (message: unknown, socket = muxSocket()) => act(async () => { socket.onmessage?.({ data: JSON.stringify(message) }) })
/** The stand-in terminal drawn in a pane. */
const xtermIn = (pane: string) => xterms.made.find((x) => !x.disposed && x.box?.closest('[data-pane]')?.getAttribute('data-pane') === pane)
const prefix = (key: string) => {
  fireEvent.keyDown(window, { key: ' ', code: 'Space', ctrlKey: true })
  fireEvent.keyDown(window, { key })
}
const shownPanes = () => [...document.querySelectorAll<HTMLElement>('.mux-pane')].filter((p) => !p.hidden && !p.closest('[hidden]'))

const machine = (over: Partial<MachineTerminals> = {}): MachineTerminals => ({
  space: 'acme', spaceName: 'Acme', agentId: 'a1', agentName: 'Mac', runsOn: 'studio.local', online: true,
  sessions: [{ sid: 't1', tool: 'Claude Code', by: 'you', startedAt: new Date().toISOString(), dir: '/work/one', card: 'c1', run: true }],
  ...over,
})

/** A kept layout of one workspace with these terminal panes side by side. */
const keptWith = (...panes: { id: string; sid?: string }[]): Layouts => {
  const tiles: PaneTile[] = panes.map((p) => ({ id: p.id, view: { kind: 'terminal', space: 'acme', agent: 'a1', ...(p.sid ? { sid: p.sid } : {}) } }))
  const root = tiles.slice(1).reduce<Layouts['workspaces'][number]['root']>((tree, tile, i) => ({ id: `s${i}`, dir: 'row', ratio: 0.5, a: tree, b: tile }), tiles[0])
  return { workspaces: [{ id: 'w1', name: 'Main', root, focus: panes[0].id }], current: 'w1', at: 1 }
}

beforeEach(() => {
  standInHub(() => hubState({ cards: [card('c1', 'working', { title: 'Fix the login', agentId: 'a1' }), card('c2', 'ready', { title: 'Write the docs' })] }))
  xterms.made = []
  mux.reset()
  layouts.reset()
})
afterEach(() => {
  cleanup()
  mux.reset()
  layouts.reset()
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('the Terminals screen', () => {
  it('shows a workspace with a pane to choose a terminal in, and the key hint', async () => {
    await mount(<Terminals />)
    const tabs = await screen.findByRole('group', { name: 'Workspaces' })
    expect(within(tabs).getByRole('button', { name: 'Workspace 1' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: 'Keys: Ctrl-Space, then ?' })).toBeTruthy()
    expect(screen.getByText(/Install the hub as an app/)).toBeTruthy()
    await say({ type: 'machines', machines: [machine()] })
    expect(screen.getByRole('button', { name: 'New terminal on Mac' })).toBeTruthy()
    expect(screen.getByText('agent’s live run')).toBeTruthy()
    expect(screen.getByText('Fix the login')).toBeTruthy()
  })

  it('splits the pane with Ctrl-Space then | or -, and closes one with x', async () => {
    await mount(<Terminals />)
    await screen.findByRole('group', { name: 'Workspaces' })
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(1)
    act(() => prefix('|'))
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(2)
    expect(layouts.get()!.workspaces[0].root).toMatchObject({ dir: 'row' })
    act(() => prefix('-'))
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(3)
    // The keys follow the new pane; x closes it.
    const focus = layouts.get()!.workspaces[0].focus
    expect(document.querySelector(`[data-pane="${focus}"]`)!.className).toContain('focused')
    act(() => prefix('x'))
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(2)
    // Without the prefix, a key does nothing to the panes.
    fireEvent.keyDown(window, { key: '|' })
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(2)
  })

  it('moves between panes with the arrows, zooms with z, and makes a workspace with c', async () => {
    await mount(<Terminals />)
    await screen.findByRole('group', { name: 'Workspaces' })
    act(() => prefix('|'))
    const [left, right] = panesOf(layouts.get()!.workspaces[0].root).map((p) => p.id)
    expect(layouts.get()!.workspaces[0].focus).toBe(right)
    act(() => prefix('ArrowLeft'))
    expect(layouts.get()!.workspaces[0].focus).toBe(left)
    act(() => prefix('z'))
    expect(shownPanes().map((p) => p.dataset.pane)).toEqual([left])
    act(() => prefix('z'))
    expect(shownPanes()).toHaveLength(2)
    act(() => prefix('c'))
    expect(document.querySelectorAll('.mux-tab')).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Workspace 2' }).getAttribute('aria-current')).toBe('true')
    act(() => prefix('1'))
    expect(screen.getByRole('button', { name: 'Workspace 1' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('button', { name: 'Workspace 2' }).getAttribute('aria-current')).toBeNull()
    act(() => prefix('?'))
    expect(await screen.findByRole('dialog', { name: 'Keys' })).toBeTruthy()
  })

  it('opens a new terminal on the machine picked, and one already open by its sid', async () => {
    await mount(<Terminals />)
    await say({ type: 'machines', machines: [machine()] })
    fireEvent.click(screen.getByRole('button', { name: 'New terminal on Mac' }))
    await waitFor(() => expect(opens()).toHaveLength(1))
    expect(opens()[0]).toMatchObject({ type: 'open', space: 'acme', agent: 'a1', cols: 100, rows: 30 })
    expect(opens()[0].sid).toBeUndefined()
    // Its terminal's sid, once the hub says, is kept in the layout.
    const pane = panesOf(layouts.get()!.workspaces[0].root)[0].id
    expect(opens()[0].pane.startsWith(pane)).toBe(true)
    await say({ type: 'ready', pane: opens()[0].pane, session: { sid: 't9', tool: 'Claude Code', by: 'you', startedAt: 'now', dir: '/w' } })
    expect(panesOf(layouts.get()!.workspaces[0].root)[0].view).toMatchObject({ kind: 'terminal', agent: 'a1', sid: 't9' })

    act(() => prefix('|'))
    fireEvent.click(within(document.querySelector<HTMLElement>('.mux-pane.focused')!).getByRole('button', { name: /Claude Code/ }))
    await waitFor(() => expect(opens()).toHaveLength(2))
    expect(opens()[1]).toMatchObject({ agent: 'a1', sid: 't1' })
  })

  it('writes what a terminal says in its own pane, and no other', async () => {
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: keptWith({ id: 'pa', sid: 't1' }, { id: 'pb', sid: 't2' }) }))
    await mount(<Terminals />)
    await waitFor(() => expect(opens()).toHaveLength(2))
    const wire = (sid: string) => opens().find((m) => m.sid === sid)!.pane
    await say({ type: 'output', pane: wire('t1'), data: 'hello from one' })
    await say({ type: 'output', pane: wire('t2'), data: 'and from two' })
    expect(xtermIn('pa')!.written).toEqual(['hello from one'])
    expect(xtermIn('pb')!.written).toEqual(['and from two'])
    // What it wrote so far starts the screen over.
    await say({ type: 'replay', pane: wire('t1'), data: 'all of it' })
    expect(xtermIn('pa')!.written).toEqual(['all of it'])
    // Typed in a pane, it goes to that pane's terminal.
    act(() => mux.input('pb', 'ls\r'))
    expect(sent().at(-1)).toEqual({ type: 'input', pane: wire('t2'), data: 'ls\r' })
  })

  it('opens a pane again with the same terminal when the hub let it go for falling behind', async () => {
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: keptWith({ id: 'pa', sid: 't1' }) }))
    await mount(<Terminals />)
    await waitFor(() => expect(opens()).toHaveLength(1))
    const first = opens()[0].pane
    await say({ type: 'closed', pane: first, why: 'It fell behind: opening it again.', again: true })
    await waitFor(() => expect(opens()).toHaveLength(2))
    expect(opens()[1]).toMatchObject({ agent: 'a1', sid: 't1' })
    expect(opens()[1].pane).not.toBe(first)
    // A late word for the pane as it was is not this one's.
    await say({ type: 'output', pane: first, data: 'stale' })
    expect(xtermIn('pa')!.written).not.toContain('stale')
  })

  it('says when a kept terminal has ended, and starts a new one there', async () => {
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: keptWith({ id: 'pa', sid: 'gone' }) }))
    await mount(<Terminals />)
    await waitFor(() => expect(opens()).toHaveLength(1))
    await say({ type: 'exit', pane: opens()[0].pane, code: null, why: 'That terminal has ended.' })
    await say({ type: 'closed', pane: opens()[0].pane })
    expect(screen.getByText('That terminal has ended.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New terminal here' }))
    await waitFor(() => expect(opens()).toHaveLength(2))
    expect(opens()[1]).toMatchObject({ agent: 'a1' })
    expect(opens()[1].sid).toBeUndefined()
    expect(panesOf(layouts.get()!.workspaces[0].root)[0].view).not.toHaveProperty('sid')
  })

  it('keeps the layout with the hub, a moment after it changes', async () => {
    const put = standInRoute('PUT', '/api/me/layouts')
    await mount(<Terminals />)
    await screen.findByRole('group', { name: 'Workspaces' })
    act(() => prefix('|'))
    act(() => prefix('-'))
    // Once for both: it waits for the changes to stop.
    await waitFor(() => expect(put).toHaveLength(1), { timeout: 3000 })
    const kept = (put[0] as { layouts: Layouts }).layouts
    expect(panesOf(kept.workspaces[0].root)).toHaveLength(3)
    expect(JSON.parse(window.localStorage.getItem('binders-terminal-layouts')!).workspaces[0].root.dir).toBe('row')
  })

  it('keeps it in this browser when the hub has nowhere to keep it', async () => {
    standInRoute('GET', '/api/me/layouts', () => new Response(JSON.stringify({ error: 'Not found' }), { status: 404 }))
    window.localStorage.setItem('binders-terminal-layouts', JSON.stringify(keptWith({ id: 'pa' }, { id: 'pb' })))
    const put = standInRoute('PUT', '/api/me/layouts')
    await mount(<Terminals />)
    await screen.findByRole('button', { name: 'Main' })
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(2)
    act(() => prefix('c'))
    await settle(1000)
    expect(put).toHaveLength(0)
    expect(JSON.parse(window.localStorage.getItem('binders-terminal-layouts')!).workspaces).toHaveLength(2)
  })
})

describe('for a keyboard and a screen reader', () => {
  it('has nothing axe finds wrong, with a pane of each kind', async () => {
    const pane = (id: string, view: object) => ({ id, view })
    const root = { id: 's1', dir: 'row', ratio: 0.5, a: { id: 's2', dir: 'column', ratio: 0.5, a: pane('pt', { kind: 'terminal', space: 'acme', agent: 'a1', sid: 't1' }), b: pane('pp', { kind: 'terminal' }) }, b: { id: 's3', dir: 'column', ratio: 0.5, a: pane('pc', { kind: 'card', card: 'c1' }), b: pane('pb', { kind: 'board' }) } }
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: { workspaces: [{ id: 'w1', name: 'All', root, focus: 'pt' }, { id: 'w2', name: 'Other', root: pane('px', { kind: 'card' }), focus: 'px' }], current: 'w1', at: 1 } }))
    // In the app's main landmark, as App puts it.
    await mount(<main><Terminals /></main>)
    await say({ type: 'machines', machines: [machine(), machine({ agentId: 'a2', agentName: 'Laptop', online: false, sessions: [] })] })
    expect(document.querySelectorAll('.mux-pane')).toHaveLength(5)
    expect(screen.getAllByRole('separator', { name: 'Pane size' })).toHaveLength(3)
    const { violations } = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
    expect(violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`))).toEqual([])
  })

  it('sizes two panes with the arrow keys on the line between them', async () => {
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: keptWith({ id: 'pa' }, { id: 'pb' }) }))
    await mount(<Terminals />)
    const line = await screen.findByRole('separator', { name: 'Pane size' })
    expect(line.getAttribute('aria-valuenow')).toBe('50')
    fireEvent.keyDown(line, { key: 'ArrowRight' })
    expect(screen.getByRole('separator', { name: 'Pane size' }).getAttribute('aria-valuenow')).toBe('55')
  })
})

describe('on a phone', () => {
  it('shows one pane at a time, with a switcher for the others', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: query.includes('max-width: 700px'), media: query, addEventListener() {}, removeEventListener() {} }))
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: keptWith({ id: 'pa', sid: 't1' }, { id: 'pb', sid: 't2' }) }))
    await mount(<Terminals />)
    const switcher = await screen.findByRole('combobox', { name: 'Pane' })
    expect(shownPanes().map((p) => p.dataset.pane)).toEqual(['pa'])
    // The keys a phone's keyboard lacks, under its terminal.
    expect(within(shownPanes()[0]).getByRole('toolbar', { name: 'Keys' })).toBeTruthy()
    fireEvent.change(switcher, { target: { value: 'pb' } })
    expect(shownPanes().map((p) => p.dataset.pane)).toEqual(['pb'])
    expect(screen.queryByText(/Install the hub as an app/)).toBeNull()
  })
})

describe('the mux connection', () => {
  it('sends each pane its own messages, and opens every pane again after the socket drops', async () => {
    const connection = new MuxConnection(() => 'ws://hub.test/api/me/terminals/mux')
    const heard: Record<string, PaneMessage[]> = { a: [], b: [] }
    connection.open('a', { space: 's', agent: 'x', sid: 't1', cols: 80, rows: 24 }, (m) => heard.a.push(m))
    connection.open('b', { space: 's', agent: 'y', cols: 80, rows: 24 }, (m) => heard.b.push(m))
    const first = FakeSocket.open.at(-1)!
    await settle(0)
    const [toA, toB] = sent(first).map((m) => m.pane)
    await say({ type: 'output', pane: toA, data: 'for a' }, first)
    await say({ type: 'ready', pane: toB, session: { sid: 't2', tool: 'Codex', by: 'you', startedAt: 'now', dir: '/w' } }, first)
    expect(heard.a.map((m) => m.type)).toEqual(['output'])
    expect(heard.b.map((m) => m.type)).toEqual(['ready'])
    expect(connection.sidOf('b')).toBe('t2')

    act(() => first.onclose?.())
    expect(heard.a.at(-1)).toEqual({ type: 'status', text: 'Reconnecting…' })
    await settle(1100)
    const second = FakeSocket.open.at(-1)!
    expect(second).not.toBe(first)
    expect(sent(second).filter((m) => m.type === 'open').map((m) => [m.agent, m.sid])).toEqual([['x', 't1'], ['y', 't2']])
    connection.reset()
  })
})

describe('a card’s cockpit', () => {
  const session = (sid: string, cardId: string, run = true) => ({ sid, tool: 'Claude Code', by: 'you', startedAt: 'now', dir: '/w', card: cardId, run })
  const parts = [
    card('p1', 'working', { parent: 'c1', agentId: 'a1' }),
    card('p2', 'working', { parent: 'c1', agentId: 'a2' }),
    card('p3', 'working', { parent: 'c1', agentId: 'a3' }),
    card('p4', 'ready', { parent: 'c1' }),
  ]
  const terminals = {
    a1: { online: true, sessions: [session('t1', 'p1')] },
    // Its terminal for the card, but not the agent's run.
    a2: { online: true, sessions: [session('t2', 'p2', false)] },
    a3: { online: true, sessions: [session('t3', 'p3'), session('t4', 'other')] },
  }

  it('has a terminal for each part with a live run, beside the card', () => {
    const cockpit = cockpitFor({ cards: [card('c1', 'working', { title: 'Big job' }), ...parts], terminals, me: { space: 'acme' } }, 'c1')!
    const panes = panesOf(cockpit.root)
    expect(cockpit.card).toBe('c1')
    expect(cockpit.name).toBe('Big job')
    expect(panes.map((p) => p.view)).toEqual([
      { kind: 'card', card: 'c1' },
      { kind: 'terminal', space: 'acme', agent: 'a1', sid: 't1' },
      { kind: 'terminal', space: 'acme', agent: 'a3', sid: 't3' },
    ])
    // The keys start in the first terminal.
    expect(cockpit.focus).toBe(panes[1].id)
  })

  it('uses the card’s own run when it has no parts, and is only the card with none', () => {
    const one = cockpitFor({ cards: [card('c9', 'working', { agentId: 'a1' })], terminals: { a1: { online: true, sessions: [session('t5', 'c9')] } } }, 'c9')!
    expect(panesOf(one.root).map((p) => p.view.kind)).toEqual(['card', 'terminal'])
    const none = cockpitFor({ cards: [card('c9', 'ready')], terminals: {} }, 'c9')!
    expect(panesOf(none.root).map((p) => p.view.kind)).toEqual(['card'])
    expect(cockpitFor({ cards: [], terminals: {} }, 'c9')).toBeUndefined()
  })

  it('opens from a card into Terminals, and comes back to the same workspace the next time', async () => {
    await mount(<OpenInTerminals cardId="c1" />)
    fireEvent.click(screen.getByRole('button', { name: /Open in Terminals/ }))
    await waitFor(() => expect(window.location.hash).toBe('#/terminals'))
    const first = layouts.get()!
    expect(first.workspaces).toHaveLength(2)
    expect(first.workspaces[1]).toMatchObject({ name: 'Fix the login', card: 'c1' })
    expect(first.current).toBe(first.workspaces[1].id)
    act(() => layouts.update((l) => ({ ...l, current: l.workspaces[0].id })))
    fireEvent.click(screen.getByRole('button', { name: /Open in Terminals/ }))
    await waitFor(() => expect(layouts.get()!.current).toBe(first.workspaces[1].id))
    expect(layouts.get()!.workspaces).toHaveLength(2)
  })
})

describe('a card pane', () => {
  it('shows the card, its stage and its parts, each with its agent and what it’s doing', async () => {
    standInHub(() => hubState({ cards: [card('c1', 'working', { title: 'Big job' }), card('p1', 'working', { title: 'The API', parent: 'c1', agentId: 'a1', doing: 'Writing tests' }), card('p2', 'blocked', { title: 'The page', parent: 'c1', needsYou: 'Which colour?' })], agents: [agent] }))
    standInRoute('GET', '/api/me/layouts', () => ({ layouts: { workspaces: [{ id: 'w1', name: 'Big job', root: { id: 'pc', view: { kind: 'card', card: 'c1' } }, focus: 'pc' }], current: 'w1', at: 1 } }))
    await mount(<Terminals />)
    const pane = await screen.findByRole('region', { name: /Big job/ })
    expect(within(pane).getByRole('link', { name: 'Big job' }).getAttribute('href')).toBe('#/work/c1')
    expect(within(pane).getByText('0 of 2 parts done')).toBeTruthy()
    expect(within(pane).getByText('Writing tests')).toBeTruthy()
    expect(within(pane).getByText('Asks: Which colour?')).toBeTruthy()
    expect(within(pane).getByText('Agent')).toBeTruthy()
  })
})
