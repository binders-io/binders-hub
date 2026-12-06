// @vitest-environment jsdom
import { useState } from 'react'
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agent, card, entry, hear, hubState, mount, settle, standInHub, standInRoute } from './harness'
import type { Card, ChangeSet, Proposal } from '../src/data/model'
import { UIContext } from '../src/ui'
import { Flow } from '../src/screens/Flow'
import { Toast } from '../src/components/Toast'

// The menu sits inside every card, so it draws when its card does: that's what's counted here.
const drawn = vi.hoisted(() => ({ cards: {} as Record<string, number> }))
vi.mock('../src/components/CardMenu', () => ({
  CardMenu: ({ card: { id } }: { card: { id: string } }) => {
    drawn.cards[id] = (drawn.cards[id] ?? 0) + 1
    return null
  },
  cardMenuItems: () => [],
}))

const board = () => hubState({
  binders: [{ id: 'b1', name: 'Binder' }, { id: 'b2', name: 'Other' }],
  cards: [card('Ready one'), card('Blocked by a person', 'blocked'), card('Paused', 'blocked', { agentId: 'a1' }), card('Under review', 'review'), card('Elsewhere', 'ready', { binderId: 'b2' })],
})

const ui = (binder = 'all') => ({ openItem: () => {}, openPalette: () => {}, binder, setBinder: () => {} })
const column = (name: string) => screen.getByRole('region', { name })
const dataTransfer = { setData() {}, getData: () => '', types: [], effectAllowed: '' }
const cardNamed = (name: string) => screen.getByText(name).closest('.card-drag')!

let posted: ReturnType<typeof standInHub>['posted']

beforeEach(() => {
  drawn.cards = {}
  ;({ posted } = standInHub(board))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the board', () => {
  it('draws a long column a page at a time, newest first, and the rest when asked', async () => {
    const many = Array.from({ length: 20 }, (_, i) => card(`Queued ${i}`, 'ready', { updatedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }))
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], cards: many }))
    await mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
    const ready = within(column('Ready'))
    expect(ready.getAllByRole('heading', { level: 3 })).toHaveLength(16)
    expect(ready.getByText('Queued 19')).toBeTruthy()
    expect(ready.queryByText('Queued 0')).toBeNull()
    expect(ready.getByText('4 more')).toBeTruthy()
    fireEvent.click(ready.getByRole('button', { name: 'Show more' }))
    await waitFor(() => expect(ready.getAllByRole('heading', { level: 3 })).toHaveLength(20))
    expect(ready.queryByRole('button', { name: 'Show more' })).toBeNull()
  })

  it('keeps a card being built where it was when its agent took it, as its steps come in', async () => {
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()
    // First was taken first but moved last: newest first by its last step, it would jump to the top with each one.
    const taken = (title: string, claimed: number, stepped: number) => card(title, 'working', { agentId: 'a1', updatedAt: at(stepped), activity: [{ at: at(claimed), by: 'a1', kind: 'claimed', text: 'took it' }, { at: at(stepped), by: 'a1', kind: 'step', tool: 'Bash', text: 'npm test' }] })
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], cards: [taken('Taken first', 1, 59), taken('Taken later', 30, 31)] }))
    await mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
    expect(within(column('Agents working')).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(['Taken later', 'Taken first'])
  })

  it('puts each card in its stage, in the binder you’re in', async () => {
    await mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
    expect(within(column('Ready')).getByText('Ready one')).toBeTruthy()
    expect(within(column('In review')).getByText('Under review')).toBeTruthy()
    expect(screen.queryByText('Elsewhere')).toBeNull()
    expect(within(column('Agents working')).getByText('Nothing here')).toBeTruthy()
  })

  it('shows a card’s Jira key in place of its change set’s number', async () => {
    standInHub(() => hubState({
      changeSets: [{ id: 'cs1', number: 7, title: 'A set', state: 'open', binderId: 'b1', prIds: ['p1', 'p2'] }] as never,
      pulls: [{ id: 'p1', repo: 'o/r', number: 1, checks: [] }, { id: 'p2', repo: 'o/r', number: 2, checks: [] }] as never,
      cards: [card('In Jira', 'review', { prId: 'p1', jira: { key: 'PROJ-12', url: 'https://acme.atlassian.net/browse/PROJ-12' } }), card('Not in Jira', 'review', { prId: 'p2' })],
    }))
    await mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
    expect(screen.getByText('PROJ-12')).toBeTruthy()
    expect(screen.getAllByText('CS-7')).toHaveLength(1)
    expect(within(screen.getByText('In Jira').closest('.card')! as HTMLElement).queryByText('CS-7')).toBeNull()
  })

  it('moves a card dropped on another column, and takes it from its agent', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    fireEvent.dragStart(cardNamed('Paused'), { dataTransfer })
    fireEvent.dragOver(column('Ready'), { dataTransfer })
    expect(column('Ready').className).toContain('drop')
    fireEvent.drop(column('Ready'), { dataTransfer })
    expect(column('Ready').className).not.toContain('drop')
    await settle()
    expect(posted.flatMap((p) => p.changes)[0].change).toMatchObject({ type: 'card.update', id: 'Paused', fields: { stage: 'ready', agentId: null } })
  })

  it('says so when a drop takes a card from its agent, and when it doesn’t, says nothing', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /><Toast /></UIContext.Provider>)
    fireEvent.dragStart(cardNamed('Blocked by a person'), { dataTransfer })
    fireEvent.drop(column('Ready'), { dataTransfer })
    await settle()
    expect(screen.queryByText(/Took it from/)).toBeNull()
    fireEvent.dragStart(cardNamed('Paused'), { dataTransfer })
    fireEvent.drop(column('Ready'), { dataTransfer })
    await settle()
    expect((await screen.findAllByText('Took it from Agent and stopped its run.')).length).toBeGreaterThan(0)
    // The move itself isn't held back for the words.
    expect(posted.flatMap((p) => p.changes).map((c) => c.change)).toContainEqual(expect.objectContaining({ id: 'Paused', fields: expect.objectContaining({ stage: 'ready', agentId: null }) }))
  })

  it('doesn’t take a drop on Agents working: agents take cards themselves', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    fireEvent.dragStart(cardNamed('Ready one'), { dataTransfer })
    fireEvent.dragOver(column('Agents working'), { dataTransfer })
    expect(column('Agents working').className).not.toContain('drop')
  })

  it('takes a card back to Agents working only when an agent holds it, blocked', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    fireEvent.dragStart(cardNamed('Blocked by a person'), { dataTransfer })
    fireEvent.dragOver(column('Agents working'), { dataTransfer })
    expect(column('Agents working').className).not.toContain('drop')
    fireEvent.dragEnd(cardNamed('Blocked by a person'), { dataTransfer })
    fireEvent.dragStart(cardNamed('Paused'), { dataTransfer })
    fireEvent.dragOver(column('Agents working'), { dataTransfer })
    expect(column('Agents working').className).toContain('drop')
  })

  it('draws only the card that changed when an agent reports', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    await settle(50)
    const before = { ...drawn.cards }
    await hear({ type: 'entries', entries: [entry(2, { type: 'card.update', id: 'Ready one', fields: { doing: 'Reading' } })] })
    expect(drawn.cards['Ready one']).toBeGreaterThan(before['Ready one'])
    expect(drawn.cards['Under review']).toBe(before['Under review'])
    expect(drawn.cards.Paused).toBe(before.Paused)
  })

  it('draws the cards it opens with in place, and grows in only one that comes in while it’s open', async () => {
    // Opened the way a person does, from another screen once the hub has been heard from.
    function Later() {
      const [open, setOpen] = useState(false)
      return open ? <Flow /> : <button type="button" onClick={() => setOpen(true)}>Board</button>
    }
    await mount(<UIContext.Provider value={ui()}><Later /></UIContext.Provider>)
    fireEvent.click(screen.getByRole('button', { name: 'Board' }))
    const article = (title: string) => screen.getByText(title).closest('article') as HTMLElement
    expect(article('Ready one').style.opacity).not.toBe('0')
    await hear({ type: 'entries', entries: [entry(2, { type: 'card.put', card: card('Just in', 'ready') })] })
    expect(article('Just in').style.opacity).toBe('0')
    expect(article('Ready one').style.opacity).not.toBe('0')
  })

  it('draws no card while one is dragged over a column', async () => {
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    await settle(50)
    const before = { ...drawn.cards }
    fireEvent.dragStart(cardNamed('Paused'), { dataTransfer })
    fireEvent.dragOver(column('Ready'), { dataTransfer })
    fireEvent.dragOver(column('In review'), { dataTransfer })
    expect(drawn.cards).toEqual(before)
  })
})

describe('leaving the board', () => {
  it('has its cards skip measuring themselves on the way out, and leaves layout animations on for the next screen', async () => {
    const { rootProjectionNode } = await import('motion/react')
    await mount(<UIContext.Provider value={ui()}><Flow /></UIContext.Provider>)
    const root = rootProjectionNode.current
    expect(root).toBeTruthy()
    const blocked: boolean[] = []
    const block = root!.blockUpdate.bind(root)
    root!.blockUpdate = () => { block(); blocked.push(root!.isUpdateBlocked()) }
    cleanup()
    expect(blocked).toEqual([true])
    await new Promise((done) => requestAnimationFrame(() => done(undefined)))
    expect(root!.isUpdateBlocked()).toBe(false)
  })
})

describe('a card with parts', () => {
  it('holds its parts in it, not in the columns, and stands where they are', async () => {
    standInHub(() => hubState({ cards: [
      card('Flags', 'ready', { id: 'c1', sharedTree: true, waitsFor: ['p1', 'p2'] }),
      card('The catalog', 'working', { id: 'p1', parent: 'c1', agentId: 'a1', doing: 'Writing it' }),
      card('The admin page', 'ready', { id: 'p2', parent: 'c1' }),
    ], agents: [agent] }))
    await mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
    const working = within(column('Agents working'))
    // In Agents working, as one of its parts is; the parts are rows in it, not cards of their own.
    expect(working.getByText('Flags')).toBeTruthy()
    expect(within(working.getByRole('list', { name: 'Its parts' })).getByText('The catalog')).toBeTruthy()
    expect(working.getByText('0 of 2 parts done, one tree')).toBeTruthy()
    expect(within(column('Ready')).queryByText('The admin page')).toBeNull()
    expect(column('Agents working').querySelector('header .num')?.textContent).toBe('1')
  })
})

describe('what Distill proposed', () => {
  const proposal = (id: string, over: Partial<Proposal> = {}): Proposal => ({ id, binderId: 'b1', noteId: 'n1', title: id, quote: '', brief: '', doneWhen: '', size: 'S', by: 'a1', state: 'new', ...over })
  // From two notes: one note's proposals together are the parts of its card (below), and these are one each.
  const waiting = [proposal('First idea'), proposal('Second idea', { noteId: 'n2' }), proposal('In the other binder', { binderId: 'b2' }), proposal('Already dismissed', { state: 'dismissed' })]
  const withBoard = (cards: Card[]) => () => hubState({ binders: [{ id: 'b1', name: 'Binder' }, { id: 'b2', name: 'Other' }], cards, proposals: waiting })
  const open = () => mount(<UIContext.Provider value={ui('b1')}><Flow /></UIContext.Provider>)
  const headerCount = () => column('Proposed').querySelector('header .num')?.textContent
  const chipCount = () => document.querySelector('.stage-chips .num')?.textContent
  const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }))

  it('sets them aside and brings them back, and leaves an agent’s card where it is', async () => {
    standInHub(withBoard([card('An agent’s suggestion', 'proposed')]))
    await open()
    expect(headerCount()).toBe('3')
    press('Hide proposed')
    await waitFor(() => expect(screen.queryByText('First idea')).toBeNull()) // It animates out.
    expect(within(column('Proposed')).getByText('An agent’s suggestion')).toBeTruthy()
    expect(headerCount()).toBe('1')
    expect(chipCount()).toBe('1')
    press('Show 2 proposed')
    expect(within(column('Proposed')).getByText('First idea')).toBeTruthy()
    // What came from a note says so; the old word for it is gone.
    expect(within(column('Proposed')).getAllByText('From a note')).toHaveLength(2)
    expect(screen.queryByText('Distilled')).toBeNull()
    expect(headerCount()).toBe('3')
    expect(chipCount()).toBe('3')
  })

  it('says what’s hidden when that leaves the column empty', async () => {
    standInHub(withBoard([]))
    await open()
    press('Hide proposed')
    expect(within(column('Proposed')).getByText('2 proposed hidden')).toBeTruthy()
    expect(within(column('Ready')).getByText('Nothing here')).toBeTruthy()
  })

  it('remembers in this browser, and shows them to anyone who hasn’t chosen', async () => {
    standInHub(withBoard([]))
    await open()
    expect(within(column('Proposed')).getByText('First idea')).toBeTruthy()
    press('Hide proposed')
    cleanup()
    await open()
    expect(screen.queryByText('First idea')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show 2 proposed' })).toBeTruthy()
  })

  it('draws no card when they’re hidden', async () => {
    standInHub(withBoard([card('An agent’s suggestion', 'proposed'), card('Ready one')]))
    await open()
    await settle(50)
    const before = { ...drawn.cards }
    press('Hide proposed')
    expect(drawn.cards['Ready one']).toBe(before['Ready one'])
  })

  it('shows a note’s proposals together, as the parts of its one card, and accepts them as that card', async () => {
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], notes: [{ id: 'n1', title: 'Flags', binderId: 'b1', editedAt: '2026-11-20T00:00:00.000Z', editors: ['you'], text: '# Flags\n' }], cards: [], proposals: [proposal('First idea'), proposal('Second idea')] }))
    const accepted = standInRoute('POST', '/api/notes/n1/accept', () => [card('Flags'), card('First idea'), card('Second idea')])
    await open()
    expect(headerCount()).toBe('1')
    const item = within(column('Proposed'))
    expect(item.getByText('2 parts')).toBeTruthy()
    fireEvent.click(item.getByRole('button', { name: 'Flags' }))
    expect(item.getByText('First idea')).toBeTruthy()
    fireEvent.click(item.getByRole('button', { name: 'Accept as one card' }))
    await waitFor(() => expect(accepted).toHaveLength(1))
    expect(accepted[0]).toEqual({ ids: ['First idea', 'Second idea'] })
  })

  it('offers nothing to hide when nothing is waiting in this binder', async () => {
    standInHub(() => hubState({ proposals: [proposal('Dismissed', { state: 'dismissed' }), proposal('Elsewhere', { binderId: 'b2' })] }))
    await open()
    expect(screen.queryByRole('button', { name: /proposed/ })).toBeNull()
  })
})

describe('what waits on you, at the top of the board', () => {
  const mine = { ...agent, name: 'Mine' }
  const sams = { ...agent, id: 'a2', name: 'Sam’s', owner: 'sam' }
  // One slim line over the board says how many and what; pressing it opens the list, the rows Home has.
  const strip = () => document.querySelector('.waiting-strip') as HTMLElement | null
  const list = () => {
    fireEvent.click(strip()!)
    return within(screen.getByRole('dialog', { name: 'Waiting on you' }))
  }
  const open = (binder = 'all') => mount(<UIContext.Provider value={ui(binder)}><Flow /></UIContext.Provider>)
  const set: ChangeSet = { id: 'cs1', binderId: 'b1', number: 4, title: 'Login work', summary: '', state: 'review', prIds: ['o/r#1'], noteIds: [] }
  const env = (name: string, order: number, over: object = {}) => ({ id: `o/r#${name}`, repo: 'o/r', name, url: '', version: '1.0', changeSetIds: [], state: 'healthy', deployedAt: '', needsApproval: false, order, ...over })

  it('says an agent of yours asks, and goes to the card, as Home does', async () => {
    window.location.hash = ''
    standInHub(() => hubState({ agents: [mine], cards: [card('q1', 'blocked', { agentId: 'a1', needsYou: 'Left or right?', title: 'Which one' })] }))
    await open()
    expect(strip()!.textContent).toContain('1 waiting on you')
    expect(strip()!.textContent).toContain('1 question · Which one')
    fireEvent.click(list().getByRole('button', { name: /Mine asks: Left or right\?/ }))
    expect(window.location.hash).toBe('#/work/q1')
  })

  it('leaves out a question that’s on someone else, which Home folds away', async () => {
    standInHub(() => hubState({ agents: [mine, sams], cards: [card('Sam’s question', 'blocked', { agentId: 'a2', needsYou: 'Up or down?', createdBy: 'sam' })] }))
    await open()
    expect(strip()).toBeNull()
  })

  it('counts two questions in one line, and lists them oldest first', async () => {
    window.location.hash = ''
    standInHub(() => hubState({ agents: [mine], cards: [card('first', 'blocked', { agentId: 'a1', needsYou: 'A?', updatedAt: '2026-11-01T00:00:00.000Z' }), card('second', 'blocked', { agentId: 'a1', needsYou: 'B?', updatedAt: '2026-11-02T00:00:00.000Z' })] }))
    await open()
    expect(strip()!.textContent).toContain('2 waiting on you')
    expect(strip()!.textContent).toContain('2 questions')
    const rows = list().getAllByRole('button').filter((b) => /asks:/.test(b.textContent ?? ''))
    expect(rows.map((b) => b.textContent)).toEqual([expect.stringContaining('A?'), expect.stringContaining('B?')])
    fireEvent.click(rows[0])
    expect(window.location.hash).toBe('#/work/first')
  })

  it('has a change set that’s ready to approve, and opens it', async () => {
    window.location.hash = ''
    standInHub(() => hubState({ changeSets: [set] }))
    await open()
    expect(strip()!.textContent).toContain('1 to approve')
    fireEvent.click(list().getByRole('button', { name: /Change set #4: Login work/ }))
    expect(window.location.hash).toBe('#/changes/cs1')
  })

  it('has no change set that’s still assembling with work left on it', async () => {
    standInHub(() => hubState({ changeSets: [{ ...set, state: 'assembling' }], pulls: [{ id: 'o/r#1', repo: 'o/r', number: 1, checks: [] }] as never, cards: [card('Still going', 'working', { prId: 'o/r#1' })] }))
    await open()
    expect(strip()).toBeNull()
  })

  it('has a promotion Promote can make, and goes to Delivery', async () => {
    window.location.hash = ''
    standInHub(() => hubState({ environments: [env('staging', 0, { version: '1.1' }), env('production', 1, { needsApproval: true, deploy: { repo: 'o/r', workflow: 'deploy.yml', ref: 'main' } })] as never }))
    await open()
    fireEvent.click(list().getByRole('button', { name: /Promote 1\.1 to production/i }))
    expect(window.location.hash).toBe('#/delivery')
  })

  it('has nothing for an environment that only differs, with no workflow to promote with', async () => {
    standInHub(() => hubState({ environments: [env('staging', 0, { version: '1.1' }), env('production', 1, { needsApproval: true })] as never }))
    await open()
    expect(strip()).toBeNull()
  })

  it('closes its list on Escape, back to the board', async () => {
    standInHub(() => hubState({ changeSets: [set] }))
    await open()
    list()
    fireEvent.keyDown(window, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('region', { name: 'Ready' })).toBeTruthy()
  })
})
