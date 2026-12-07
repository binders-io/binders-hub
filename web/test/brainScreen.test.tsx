// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agent, card, hubState, me, settle } from './harness'
import { phoneQuery } from '../src/components/bits'
import { parse, href } from '../src/route'
import type { UI } from '../src/ui'

// The Brain's own page: its name and address, the rail beside the conversation, the switch on a narrow screen, how the
// box sends, the starters, and the view an answer can carry. What an answer holds and how the conversation is kept are
// in askPage.test.tsx. The page keeps its conversation in the module, so each test loads a fresh one.

// The view is another piece's: stood in for here, with a button that asks something from it.
vi.mock('../src/brain/view/BrainView', async () => {
  const { createElement } = await import('react')
  const BrainView = ({ view, onAsk }: { view: unknown; onAsk?: (question: string) => void }) => createElement('button', { type: 'button', onClick: () => onAsk?.('And the rest?') }, `View ${JSON.stringify(view)}`)
  return { BrainView, default: BrainView }
})

const ui = (over: Partial<UI> = {}): UI => ({ openItem: () => {}, openPalette: () => {}, binder: 'b1', setBinder: () => {}, ...over })
const asNarrow = (query: string) => vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === query, media: q, addEventListener() {}, removeEventListener() {} }))
const now = () => new Date().toISOString()

/** A hub with a question waiting on you, one agent asking it, one working, one idle and one not running. */
const busy = () => hubState({
  cards: [
    card('c1', 'blocked', { title: 'Which way?', agentId: 'a1', needsYou: 'Left or right?', updatedAt: now() }),
    card('c2', 'working', { title: 'Being built', agentId: 'a2', updatedAt: now() }),
  ],
  agents: [
    { ...agent, id: 'a1', name: 'Asker', lastSeen: now() },
    { ...agent, id: 'a2', name: 'Builder', lastSeen: now() },
    { ...agent, id: 'a3', name: 'Resting', lastSeen: now() },
    { ...agent, id: 'a4', name: 'Away', lastSeen: '2020-01-01T00:00:00Z' },
  ],
})

/**
 * The Brain, loaded fresh against a hub whose state is `state`. `asked` has each question the hub was sent, and a
 * question is held until `release()` when `hold` is set.
 */
async function load(state = busy, over: { hold?: boolean; answer?: (question: string) => unknown } = {}) {
  vi.resetModules()
  const harness = await import('./harness')
  const { BrainScreen } = await import('../src/screens/Brain')
  const { UIContext } = await import('../src/ui')
  harness.standInHub(state, me)
  harness.standInRoute('GET', '/api/brain/conversation', () => ({ turns: [] }))
  let release = () => {}
  const held = new Promise<void>((done) => { release = done })
  const asked = harness.standInRoute('POST', '/api/brain/ask', async (body) => {
    if (over.hold) await held
    return (over.answer ?? ((question: string) => ({ answer: { text: '', parts: [{ text: `The answer to ${question}`, sources: [] }] }, sources: [], searchedBy: 'words' })))((body as { question: string }).question)
  }) as { question: string; everywhere: boolean }[]
  const show = (provide: UI = ui()) => harness.mount(<UIContext.Provider value={provide}><BrainScreen /></UIContext.Provider>)
  return { ...harness, show, asked, release, BrainScreen, UIContext }
}
const box = () => screen.getByRole('textbox', { name: 'Ask or tell the Brain' }) as HTMLTextAreaElement
const rail = () => within(screen.getByRole('complementary', { name: 'Now' }))

beforeEach(() => {
  window.location.hash = ''
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('the Brain’s name and address', () => {
  it('is Brain in the sidebar, the page’s title and the tab’s, at an address ending in /brain', async () => {
    const { mount, standInHub } = await import('./harness')
    standInHub(() => hubState(), me)
    const App = (await import('../src/App')).default
    window.location.hash = '#/brain'
    await mount(<App />)
    await settle(100)
    const link = within(screen.getAllByRole('navigation', { name: 'Screens' })[0]).getByRole('link', { name: /^Brain/ })
    expect(link.getAttribute('href')).toBe('#/brain')
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Brain')
    expect(document.title).toBe('Brain · Binders Hub')
  })

  it('still opens from the old address ending in /ask', async () => {
    expect(parse('#/ask')).toEqual({ screen: 'brain' })
    expect(parse('#/brain')).toEqual({ screen: 'brain' })
    expect(href({ screen: 'brain' })).toBe('#/brain')
    const { mount, standInHub } = await import('./harness')
    standInHub(() => hubState(), me)
    const App = (await import('../src/App')).default
    window.location.hash = '#/ask'
    await mount(<App />)
    // The Brain's screen, and all it draws with, is fetched when it's first shown, which takes as long as the machine takes.
    expect(await screen.findByRole('log', { name: 'Conversation with the Brain' }, { timeout: 25_000 })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Brain')
  }, 40_000)
})

describe('the rail', () => {
  it('lists what needs you, and each agent with whether it is online and what it is doing', async () => {
    const { show } = await load()
    await show()
    const needs = rail().getByRole('region', { name: /^Needs you/ })
    expect(within(needs).getByRole('button', { name: /Which way\?/ }).textContent).toContain('Asker asks: Left or right?')
    const agents = rail().getByRole('region', { name: /^Agents/ })
    const line = (name: string) => within(agents).getByRole('link', { name: new RegExp(`^${name}`) }).textContent
    expect(line('Asker')).toContain('Online')
    expect(line('Asker')).toContain('Waiting on you: Which way?')
    expect(line('Builder')).toContain('Working on Being built')
    expect(line('Resting')).toContain('Idle')
    expect(line('Away')).toContain('Offline')
    expect(line('Away')).toContain('Idle')
    expect(within(agents).getAllByRole('link')[0].getAttribute('href')).toBe('#/agents')
  })

  it('has real headings, each with its count', async () => {
    const { show } = await load()
    await show()
    const headings = rail().getAllByRole('heading')
    expect(headings.map((h) => h.tagName)).toEqual(['H2', 'H2', 'H2'])
    expect(headings.map((h) => h.textContent)).toEqual(['Needs you 1', 'Agents 4', 'Came in 0'])
  })

  it('opens what needs you when its row is pressed', async () => {
    const { show } = await load()
    await show()
    fireEvent.click(rail().getByRole('button', { name: /Which way\?/ }))
    expect(window.location.hash).toBe('#/work/c1')
  })

  it('says so when nothing needs you and there are no agents', async () => {
    const { show } = await load(() => hubState({ cards: [], agents: [] }))
    await show()
    expect(rail().getByText('Nothing needs you.')).toBeTruthy()
    expect(rail().getByText('No agents yet.')).toBeTruthy()
    expect(rail().getAllByRole('heading').map((h) => h.textContent)).toEqual(['Needs you 0', 'Agents 0', 'Came in 0'])
  })
})

describe('on a narrow screen', () => {
  const narrow = () => asNarrow('(max-width: 1099px)')

  it('has no switch where the two fit side by side', async () => {
    const { show } = await load()
    await show()
    expect(screen.queryByRole('group', { name: 'Show' })).toBeNull()
    expect(screen.getByRole('log')).toBeTruthy()
    expect(screen.getByRole('complementary', { name: 'Now' })).toBeTruthy()
  })

  it('shows Talk or Now, one at a time, with how many need you beside Now', async () => {
    const { show } = await load()
    narrow()
    await show()
    const pick = within(screen.getByRole('group', { name: 'Show' }))
    expect(pick.getByRole('button', { name: 'Talk' }).getAttribute('aria-pressed')).toBe('true')
    expect(pick.getByRole('button', { name: 'Now 1' }).getAttribute('aria-pressed')).toBe('false')
    expect(screen.getByRole('log')).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: 'Now' })).toBeNull()
    fireEvent.click(pick.getByRole('button', { name: 'Now 1' }))
    expect(screen.getByRole('complementary', { name: 'Now' })).toBeTruthy()
    expect(screen.queryByRole('log')).toBeNull()
    fireEvent.click(pick.getByRole('button', { name: 'Talk' }))
    expect(screen.getByRole('log')).toBeTruthy()
    expect(screen.queryByRole('complementary', { name: 'Now' })).toBeNull()
  })

  it('does the same on a phone, and keeps what was typed while Now shows', async () => {
    const { show } = await load()
    asNarrow(phoneQuery)
    await show()
    fireEvent.change(box(), { target: { value: 'half a thought' } })
    fireEvent.click(screen.getByRole('button', { name: 'Now 1' }))
    expect(screen.queryByRole('textbox', { name: 'Ask or tell the Brain' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Talk' }))
    expect(box().value).toBe('half a thought')
  })
})

describe('the box', () => {
  it('sends on Enter, and takes the words as a question', async () => {
    const { show, asked } = await load()
    await show()
    fireEvent.change(box(), { target: { value: 'Why Redis?' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('The answer to Why Redis?')
    expect(asked.map((a) => a.question)).toEqual(['Why Redis?'])
    expect(box().value).toBe('')
  })

  it('makes a new line on Shift+Enter and sends nothing', async () => {
    const { show, asked } = await load()
    await show()
    fireEvent.change(box(), { target: { value: 'One' } })
    const pressed = fireEvent.keyDown(box(), { key: 'Enter', shiftKey: true })
    // Not stopped, so the browser makes the new line.
    expect(pressed).toBe(true)
    await settle(50)
    expect(asked).toEqual([])
  })

  it('doesn’t send on the Enter that picks a word with an input method', async () => {
    const { show, asked } = await load()
    await show()
    fireEvent.change(box(), { target: { value: 'にほん' } })
    fireEvent.keyDown(box(), { key: 'Enter', isComposing: true })
    fireEvent.keyDown(box(), { key: 'Enter', keyCode: 229 })
    await settle(50)
    expect(asked).toEqual([])
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(asked).toHaveLength(1))
  })

  it('sends nothing for an empty box, and nothing while a question is on its way', async () => {
    const { show, asked, release } = await load(busy, { hold: true })
    await show()
    fireEvent.keyDown(box(), { key: 'Enter' })
    expect(asked).toEqual([])
    fireEvent.change(box(), { target: { value: 'First' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await waitFor(() => expect(asked).toHaveLength(1))
    fireEvent.keyDown(box(), { key: 'Enter' })
    await settle(50)
    expect(asked).toHaveLength(1)
    release()
  })
})

describe('before anything is asked', () => {
  it('says what it is, in a heading and a line', async () => {
    const { show } = await load()
    await show()
    expect(screen.getByRole('heading', { name: 'Brain' })).toBeTruthy()
    expect(screen.getByText(/It answers from your specs and notes/).textContent).toContain('it asks you first')
    expect(box().placeholder).toBe('Ask or tell the Brain…')
  })

  it('sends a starter’s words as the question, with the scope that is set', async () => {
    const { show, asked } = await load()
    await show()
    const starters = ['What needs me?', 'What are my agents working on?', 'What’s in review?', 'Draw how the open work fits together']
    for (const text of starters) expect(screen.getByRole('button', { name: text })).toBeTruthy()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Every binder I’m in' }))
    fireEvent.click(screen.getByRole('button', { name: 'What needs me?' }))
    expect(await screen.findByText('The answer to What needs me?')).toBeTruthy()
    expect(asked).toEqual([{ question: 'What needs me?', everywhere: true, turns: [] }])
    // With something asked, the starters go.
    expect(screen.queryByRole('button', { name: 'What needs me?' })).toBeNull()
  })
})

describe('an answer’s view', () => {
  const withView = (question: string) => ({ answer: { text: '', parts: [{ text: `The answer to ${question}`, sources: [] }] }, sources: [], searchedBy: 'words', view: { kind: 'flow' } })

  it('is drawn under the answer’s words, by the view piece', async () => {
    const { show } = await load(busy, { answer: withView })
    await show()
    fireEvent.change(box(), { target: { value: 'Draw it' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    const drawn = await screen.findByRole('button', { name: 'View {"kind":"flow"}' })
    const words = screen.getByText('The answer to Draw it')
    expect(words.compareDocumentPosition(drawn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('draws nothing for an answer that has no view', async () => {
    const { show } = await load()
    await show()
    fireEvent.change(box(), { target: { value: 'Plain' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('The answer to Plain')
    expect(screen.queryByRole('button', { name: /^View / })).toBeNull()
  })

  it('sends what is asked from it as the next question, with the scope that is set', async () => {
    const { show, asked } = await load(busy, { answer: withView })
    await show()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Every binder I’m in' }))
    fireEvent.change(box(), { target: { value: 'Draw it' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('button', { name: /^View / }))
    await waitFor(() => expect(asked.map((a) => a.question)).toEqual(['Draw it', 'And the rest?']))
    expect(asked[1].everywhere).toBe(true)
  })

  it('isn’t sent while a question is already on its way', async () => {
    const { show, asked, release } = await load(busy, { answer: withView })
    await show()
    fireEvent.change(box(), { target: { value: 'Draw it' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    const drawn = await screen.findByRole('button', { name: /^View / })
    // A second question goes and is held there, so it's on its way when the view is pressed.
    const stand = vi.mocked(fetch).getMockImplementation()!
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url === '/api/brain/ask' ? new Promise<Response>(() => {}) : stand(url, init))))
    fireEvent.change(box(), { target: { value: 'Second' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('Reading your notes and cards…')
    const before = vi.mocked(fetch).mock.calls.length
    fireEvent.click(drawn)
    await settle(50)
    expect(vi.mocked(fetch).mock.calls.length).toBe(before)
    expect(asked.map((a) => a.question)).toEqual(['Draw it'])
    release()
  })
})

describe('an answer’s sources', () => {
  const source = (n: number, title: string) => ({ n, binder: 'b1', binderName: 'Wrenfield', kind: 'note', id: `note-${n}`, title, text: `Words of ${title}`, url: `#/notes/note-${n}` })
  const found = [source(1, 'Pricing'), source(2, 'Renewals'), source(3, 'Refunds')]

  it('lists what the answer rests on, and folds away what was found and not used', async () => {
    const { show } = await load(busy, { answer: () => ({ answer: { text: '', parts: [{ text: 'Ten times the monthly price.', sources: [1] }] }, sources: found, searchedBy: 'words' }) })
    await show()
    fireEvent.change(box(), { target: { value: 'What is the annual price?' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    const used = within((await screen.findByRole('heading', { name: 'Sources' })).nextElementSibling as HTMLElement)
    expect(used.getByRole('link', { name: /Pricing/ })).toBeTruthy()
    expect(used.queryByRole('link', { name: /Renewals/ })).toBeNull()
    const rest = screen.getByText('Also read').closest('details')!
    expect(rest.open).toBe(false)
    expect(within(rest.querySelector('summary')!).getByText('2')).toBeTruthy()
    expect(within(rest).getByText('Renewals')).toBeTruthy()
    expect(within(rest).getByText('Refunds')).toBeTruthy()
  })

  it('has no Sources heading when the answer cites nothing, only what was read', async () => {
    const { show } = await load(busy, { answer: () => ({ answer: { text: '', parts: [{ text: 'Four things need you.', sources: [] }] }, sources: found, searchedBy: 'words' }) })
    await show()
    fireEvent.change(box(), { target: { value: 'What needs me?' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('Four things need you.')
    expect(screen.queryByRole('heading', { name: 'Sources' })).toBeNull()
    expect(within(screen.getByText('Also read').closest('summary')!).getByText('3')).toBeTruthy()
  })

  it('shows every passage when there is no answer: they are the answer', async () => {
    const { show } = await load(busy, { answer: () => ({ sources: found, searchedBy: 'words' }) })
    await show()
    fireEvent.change(box(), { target: { value: 'pricing' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    const all = within((await screen.findByRole('heading', { name: 'Sources' })).nextElementSibling as HTMLElement)
    expect(all.getAllByRole('listitem').length).toBe(3)
    expect(screen.queryByText('Also read')).toBeNull()
  })
})

describe('what the Brain looked at', () => {
  it('is listed under an answer it worked out in steps, folded away, and not under one it didn’t', async () => {
    const answers = [
      { answer: { text: '', parts: [{ text: 'Deploys go out on Tuesdays.', sources: [] }] }, sources: [], searchedBy: 'words', looked: [{ what: 'Looked for “deploy day”' }, { what: 'Read the note “How we build”' }] },
      { answer: { text: '', parts: [{ text: 'We use pnpm.', sources: [] }] }, sources: [], searchedBy: 'words' },
    ]
    const { show } = await load(busy, { answer: () => answers.shift() })
    await show()
    fireEvent.change(box(), { target: { value: 'When do we deploy?' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('Deploys go out on Tuesdays.')
    const looked = screen.getByText('Looked at').closest('details')!
    expect(looked.open).toBe(false)
    expect(within(looked.querySelector('summary')!).getByText('2')).toBeTruthy()
    expect(within(looked).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['Looked for “deploy day”', 'Read the note “How we build”'])
    fireEvent.change(box(), { target: { value: 'Which package manager?' } })
    fireEvent.keyDown(box(), { key: 'Enter' })
    await screen.findByText('We use pnpm.')
    expect(screen.getAllByText('Looked at').length).toBe(1)
  })
})

describe('Home’s waiting list, shared with the rail', () => {
  it('is the same as before: yours first, with what each is, and a press opens it', async () => {
    const { standInHub, mount } = await import('./harness')
    const { Home } = await import('../src/screens/Home')
    standInHub(busy, me)
    await mount(<Home />)
    const list = within(screen.getByRole('region', { name: 'Waiting on you' }))
    expect(list.getByRole('heading', { name: 'For you' })).toBeTruthy()
    const row = list.getByRole('button', { name: /Which way\?/ })
    expect(row.textContent).toContain('Asker asks: Left or right?')
    expect(row.closest('ul')?.className).toBe('waiting')
    fireEvent.click(row)
    expect(window.location.hash).toBe('#/work/c1')
  })

  it('says nothing is waiting when nothing is', async () => {
    const { standInHub, mount } = await import('./harness')
    const { Home } = await import('../src/screens/Home')
    standInHub(() => hubState({ cards: [] }), me)
    await mount(<Home />)
    expect(screen.getByText('Nothing is waiting on you.')).toBeTruthy()
  })
})

describe('who answers', () => {
  const mine = (over: Record<string, unknown> = {}) => ({
    choice: 'auto',
    agents: [{ id: 'a1', name: 'Claude Code on my Mac', able: true }, { id: 'a9', name: 'Codex on the box', able: false, why: 'Its runner isn’t running.' }],
    hub: { label: 'hub-model' },
    using: { kind: 'agent', id: 'a1', name: 'Claude Code on my Mac', able: true },
    ...over,
  })
  const menu = () => screen.getByRole('combobox', { name: 'Who answers' }) as HTMLSelectElement

  it('offers your own agents and the hub’s model, and says which one Automatic comes to', async () => {
    const { show, standInRoute } = await load()
    standInRoute('GET', '/api/brain/mine', () => mine())
    await show()
    await waitFor(() => expect(menu()).toBeTruthy())
    expect(menu().value).toBe('auto')
    expect([...menu().options].map((o) => o.textContent)).toEqual(['Automatic: Claude Code on my Mac', 'Claude Code on my Mac', 'Codex on the box (can’t answer now)', 'The hub’s model'])
  })

  it('keeps your choice with the hub, and says who a question is on its way to', async () => {
    const { show, standInRoute, asked } = await load(busy, { hold: true })
    let kept = 'auto'
    standInRoute('GET', '/api/brain/mine', () => mine({ choice: kept, using: kept === 'hub' ? { kind: 'hub', label: 'hub-model' } : { kind: 'agent', id: 'a1', name: 'Claude Code on my Mac', able: true } }))
    const chosen = standInRoute('PUT', '/api/brain/mine', (body) => { kept = (body as { choice: string }).choice; return { choice: kept } }) as { choice: string }[]
    await show()
    await waitFor(() => expect(menu()).toBeTruthy())
    // A question goes to your agent, on its machine: the wait says so.
    fireEvent.change(box(), { target: { value: 'What needs me?' } })
    fireEvent.submit(box().closest('form')!)
    expect(await screen.findByText('Reading your notes and cards, then asking Claude Code on my Mac on its machine…')).toBeTruthy()
    // What's asked names no model: the hub goes by who answers for you.
    await waitFor(() => expect(asked).toHaveLength(1))
    expect((asked[0] as { model?: string }).model).toBeUndefined()
    // Choosing the hub's model is kept by the hub, under your name.
    fireEvent.change(menu(), { target: { value: 'hub' } })
    await waitFor(() => expect(chosen).toEqual([{ choice: 'hub' }]))
    await waitFor(() => expect(menu().value).toBe('hub'))
  })

  it('is there as the Brain comes back, with the conversation so far, before the hub has answered again', async () => {
    const { mount, standInRoute, BrainScreen, UIContext } = await load()
    standInRoute('GET', '/api/brain/mine', () => mine())
    const result = { answer: { text: '', parts: [{ text: 'Sam books it.', sources: [] }] }, sources: [], searchedBy: 'words' }
    standInRoute('GET', '/api/brain/conversation', () => ({ turns: [{ question: 'Who books it?', result, everywhere: true }] }))
    function Away() {
      const [here, setHere] = useState(true)
      return <UIContext.Provider value={ui()}>{here && <BrainScreen />}<button type="button" onClick={() => setHere((was) => !was)}>Away</button></UIContext.Provider>
    }
    await mount(<Away />)
    await waitFor(() => expect(menu()).toBeTruthy())
    await screen.findByText('Sam books it.')
    fireEvent.click(screen.getByRole('button', { name: 'Away' }))
    expect(screen.queryByRole('textbox', { name: 'Ask or tell the Brain' })).toBeNull()
    // The hub is slow to answer this time: what was known is drawn meanwhile, the scope it was asked with too.
    standInRoute('GET', '/api/brain/mine', () => new Promise(() => {}))
    standInRoute('GET', '/api/brain/conversation', () => new Promise(() => {}))
    fireEvent.click(screen.getByRole('button', { name: 'Away' }))
    expect(menu().value).toBe('auto')
    expect(screen.getByText('Sam books it.')).toBeTruthy()
    expect((screen.getByRole('checkbox', { name: 'Every binder I’m in' }) as HTMLInputElement).checked).toBe(true)
  })

  it('keeps the place of who answers until the hub says, so the box under it doesn’t move', async () => {
    const { show, standInRoute } = await load()
    let answer = () => {}
    const said = new Promise<void>((done) => { answer = done })
    standInRoute('GET', '/api/brain/mine', () => said.then(() => mine()))
    await show()
    const slot = () => document.querySelector('.ask-model-slot')
    expect(slot()).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Who answers' })).toBeNull()
    await act(async () => answer())
    await waitFor(() => expect(menu()).toBeTruthy())
    expect(slot()).toBeNull()
  })

  it('gives the place back when there’s no one to pick, or the hub couldn’t say', async () => {
    const { show, standInRoute } = await load()
    standInRoute('GET', '/api/brain/mine', () => mine({ agents: [], hub: undefined, using: { kind: 'none' } }))
    await show()
    await waitFor(() => expect(document.querySelector('.ask-model-slot')).toBeNull())
    expect(screen.queryByRole('combobox', { name: 'Who answers' })).toBeNull()
    cleanup()
    const again = await load()
    again.standInRoute('GET', '/api/brain/mine', () => new Response('{}', { status: 500 }))
    await again.show()
    await waitFor(() => expect(document.querySelector('.ask-model-slot')).toBeNull())
  })

  it('is the menu of models alone on a hub that doesn’t say who answers', async () => {
    const { show, standInRoute } = await load()
    standInRoute('GET', '/api/inference', () => ({ providers: [], models: [{ id: 'm1', label: 'Local model', jobs: ['chat'], local: true }] }))
    await show()
    const models = await screen.findByRole('combobox', { name: 'Model' }) as HTMLSelectElement
    expect([...models.options].map((o) => o.textContent)).toEqual(['The hub’s model', 'Local model'])
    expect(screen.queryByRole('combobox', { name: 'Who answers' })).toBeNull()
  })
})
