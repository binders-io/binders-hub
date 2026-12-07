// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The first note opened in a visit took twice as long as the next: the editor's code and the note document's ran for the
// first time, and the editor's styles went into the page then. They're made once, once the page is quiet, where no
// one sees them.

const loaded = vi.hoisted(() => ({ docs: 0 }))
vi.mock('../src/data/liveNote', async (real) => {
  const module = await real<typeof import('../src/data/liveNote')>()
  return { ...module, loadDocs: async () => { loaded.docs++; return module.loadDocs() } }
})
const { warmNotes } = await import('../src/editor/warm')

beforeAll(() => {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {} }))
  Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }) as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect()
})
afterEach(() => {
  document.body.replaceChildren()
  loaded.docs = 0
})

/** Quiet moments that come when the test says. */
function moments() {
  const waiting: (() => void)[] = []
  return { quiet: () => new Promise<void>((done) => waiting.push(done)), next: () => waiting.shift()?.(), get asked() { return waiting.length } }
}
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((done) => setTimeout(done, 5))
  expect(ok()).toBe(true)
}

describe('warming the notes up', () => {
  it('makes an editor off the page, hidden from everyone, then takes it away and loads a note’s document, each in a quiet moment', async () => {
    const at = moments()
    const done = warmNotes(at.quiet)
    const editor = document.querySelector('.cm-editor')
    expect(editor).toBeTruthy()
    const host = document.body.lastElementChild as HTMLElement
    expect(host.contains(editor)).toBe(true)
    expect(host.getAttribute('aria-hidden')).toBe('true')
    expect(host.inert).toBe(true)
    expect(host.style.left).toBe('-10000px')
    expect(host.style.visibility).toBe('hidden')
    await until(() => at.asked === 1)
    at.next()
    await until(() => at.asked === 1 && !document.querySelector('.cm-editor'))
    expect(document.body.children.length).toBe(0)
    expect(loaded.docs).toBe(0)
    at.next()
    await done
    expect(loaded.docs).toBe(1)
  })

  it('does nothing when a note is open already', async () => {
    const open = document.createElement('div')
    open.className = 'cm-editor'
    document.body.append(open)
    await warmNotes(async () => {})
    expect(document.body.children.length).toBe(1)
    expect(loaded.docs).toBe(0)
  })
})
