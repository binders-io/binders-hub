// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { agent, hubState, mount, note, standInHub } from './harness'
import { fitColumns, noteAtLeast, openOnDistill } from '../src/components/notesLayout'
import { Notes } from '../src/screens/Notes'

// The notes screen in a window too narrow for the notes list, the note and the panel at the widths they were set to: the
// note keeps room for about 60 characters a line, the panel and the list give up room, and past that one steps aside.

vi.mock('../src/editor/MarkdownEditor', () => ({ MarkdownEditor: () => <div data-testid="editor" /> }))
vi.mock('../src/editor/Toolbar', () => ({ Toolbar: () => null }))

const proposal = (id: string) => ({ id, binderId: 'b1', noteId: 'n1', title: `Do ${id}`, quote: `Quote ${id}`, brief: '', doneWhen: '', size: 'S' as const, by: 'a1', state: 'new' as const, at: new Date().toISOString() })
const world = () => hubState({ notes: [note('n1', '# One\n\nwords')], proposals: [proposal('p1'), proposal('p2')], agents: [agent] })

/** As a browser does: it says how wide the screen is once it's laid out, after it's drawn. */
const screenIs = (width: number) => vi.stubGlobal('ResizeObserver', class {
  private readonly told: ResizeObserverCallback
  constructor(told: ResizeObserverCallback) { this.told = told }
  observe(target: Element) { queueMicrotask(() => act(() => this.told([{ target, contentRect: { width } } as unknown as ResizeObserverEntry], this as unknown as ResizeObserver))) }
  unobserve() {}
  disconnect() {}
})

const open = async (width: number) => {
  screenIs(width)
  await mount(<Notes id="n1" />)
  await act(async () => {})
}
const columns = () => document.querySelector<HTMLElement>('.notes')!.style.gridTemplateColumns
const list = () => screen.queryByRole('navigation', { name: 'Notes' })
const panel = () => screen.queryByRole('complementary', { name: 'Beside the note' })

beforeEach(() => {
  Element.prototype.scrollTo = () => {}
  standInHub(world)
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('the widths the notes list and the panel are drawn at', () => {
  const both = { tree: 268, side: 360 }

  it('are as set while the note has its room, and before the screen is measured', () => {
    expect(fitColumns(1182, both, 'tree')).toEqual(both)
    expect(fitColumns(0, both, 'tree')).toEqual(both)
    expect(fitColumns(1182, { side: 'wide' }, 'tree')).toEqual({ side: 'wide' })
  })

  it('give up room, the panel first, so the note keeps its own', () => {
    // A 1280-pixel window: the panel goes to its least, the list gives the rest.
    const fitted = fitColumns(1022, both, 'tree')
    expect(fitted).toEqual({ tree: 242, side: 300 })
    expect(1022 - fitted.tree! - (fitted.side as number)).toBe(noteAtLeast)
    expect(fitColumns(1100, both, 'tree')).toEqual({ tree: 268, side: 352 })
  })

  it('leave the one not asked for last aside when giving up room isn’t enough, and the other has its width again', () => {
    expect(fitColumns(842, both, 'tree')).toEqual({ tree: 268 })
    expect(fitColumns(842, both, 'side')).toEqual({ side: 360 })
    // The one left narrows in turn.
    expect(fitColumns(702, both, 'tree')).toEqual({ tree: 222 })
  })

  it('keep a panel made wide at its half, the list stepping aside for it when it’s the one asked for', () => {
    expect(fitColumns(1182, { tree: 268, side: 'wide' }, 'side')).toEqual({ side: 'wide' })
    expect(fitColumns(1440, { tree: 268, side: 'wide' }, 'side')).toEqual({ tree: 240, side: 'wide' })
  })

  it('leave one alone at its least, however narrow', () => {
    expect(fitColumns(700, { side: 360 }, 'side')).toEqual({ side: 300 })
    expect(fitColumns(500, { tree: 268 }, 'tree')).toEqual({ tree: 200 })
  })
})

describe('a note in a narrow window', () => {
  it('has the list and the panel as they were set where there’s room', async () => {
    await open(1182)
    expect(columns()).toBe('268px minmax(0, 1fr) 360px')
    expect(list()).toBeTruthy()
    expect(panel()).toBeTruthy()
  })

  it('narrows them to leave the note its room', async () => {
    await open(1022)
    expect(columns()).toBe('242px minmax(0, 1fr) 300px')
  })

  it('steps the panel aside, with a mark that Distill has proposals, and its button brings it back in place of the list', async () => {
    await open(842)
    expect(columns()).toBe('268px minmax(0, 1fr)')
    expect(panel()).toBeNull()
    const show = screen.getByRole('button', { name: 'Show the side panel' })
    expect(show.getAttribute('title')).toBe('Show the chat and Distill, in place of the notes list · 2 proposed')
    expect(show.querySelector('.layout-waiting')).toBeTruthy()

    fireEvent.click(show)
    expect(panel()).toBeTruthy()
    expect(list()).toBeNull()
    expect(columns()).toBe('minmax(0, 1fr) 360px')

    fireEvent.click(screen.getByRole('button', { name: 'Show the notes list' }))
    expect(list()).toBeTruthy()
    expect(panel()).toBeNull()
    // Both are still open, as set: a wider window has them both again.
    expect(JSON.parse(window.localStorage.getItem('binders-notes-layout')!)).toMatchObject({ treeOpen: true, sideOpen: true })
  })

  it('hides the one showing for good from its button, and the other comes back where there’s room for it', async () => {
    await open(842)
    fireEvent.click(screen.getByRole('button', { name: 'Hide the notes list' }))
    expect(list()).toBeNull()
    expect(panel()).toBeTruthy()
    expect(JSON.parse(window.localStorage.getItem('binders-notes-layout')!)).toMatchObject({ treeOpen: false, sideOpen: true })
  })

  it('opens on Distill beside the note when asked from elsewhere, the list stepping aside', async () => {
    openOnDistill('n1')
    await open(842)
    expect(list()).toBeNull()
    expect(within(panel()!).getByRole('tab', { name: /Distill/ }).getAttribute('aria-selected')).toBe('true')
  })
})
