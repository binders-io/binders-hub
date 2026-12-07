import { afterEach, describe, expect, it, vi } from 'vitest'
import { LiveNotes, restMs, restingAtMost, type Waiting } from '../src/data/liveNote'
import { changesTo, noteDoc, save, type NoteDoc } from '../../shared/noteDoc.ts'

// A note's document is kept a while after its editor closes, still following the live feed, so going back to the note
// fetches nothing. Before, each visit fetched the whole document again.

const nothingWaiting = (): Waiting => ({ changes: [], whole: false })

/** A hub with a document per note, counting what's fetched. */
function hub() {
  const docs = new Map<string, NoteDoc>()
  const fetched: string[] = []
  const lives = new LiveNotes({
    fetchDoc: async (id) => {
      fetched.push(id)
      const doc = docs.get(id) ?? noteDoc(id, `# ${id}\n`)
      docs.set(id, doc)
      return save(doc)
    },
    waiting: nothingWaiting,
  })
  return { lives, fetched, docs }
}

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 200 && !ok(); i++) await new Promise((done) => setTimeout(done, 5))
  expect(ok()).toBe(true)
}

afterEach(() => vi.useRealTimers())

describe('a note’s document, kept a while after its editor closes', () => {
  it('is taken again without a fetch, with what the live feed said meanwhile', async () => {
    const { lives, fetched } = hub()
    const first = lives.take('n1')
    await until(() => first.ready)
    lives.release(first)
    // A teammate's edit while no editor has it.
    const theirs = changesTo(noteDoc('n1', '# n1\n'), '# n1\n\nTheirs.\n')
    lives.hear([{ v: 1, at: 'now', by: 'them', client: 'b:other', change: { type: 'note.edit', id: 'n1', changes: theirs } } as never], () => false)
    const again = lives.take('n1')
    expect(again).toBe(first)
    expect(again.ready).toBe(true)
    expect(again.text).toBe('# n1\n\nTheirs.\n')
    expect(fetched).toEqual(['n1'])
  })

  it('goes after five minutes, and is fetched again then', async () => {
    const { lives, fetched } = hub()
    const first = lives.take('n1')
    await until(() => first.ready)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    lives.release(first)
    vi.advanceTimersByTime(restMs - 1000)
    expect(lives.get('n1')).toBe(first)
    vi.advanceTimersByTime(2000)
    expect(lives.get('n1')).toBeUndefined()
    vi.useRealTimers()
    const again = lives.take('n1')
    expect(again).not.toBe(first)
    await until(() => again.ready)
    expect(fetched).toEqual(['n1', 'n1'])
  })

  it(`keeps the last ${restingAtMost} closed, the longest closed going first`, async () => {
    const { lives } = hub()
    const ids = Array.from({ length: restingAtMost + 2 }, (_, i) => `n${i}`)
    for (const id of ids) {
      const live = lives.take(id)
      await until(() => live.ready)
      lives.release(live)
    }
    expect(ids.filter((id) => lives.get(id))).toEqual(ids.slice(2))
  })

  it('lets kept ones go when the feed was missed, and fetches again the ones an editor has', async () => {
    const { lives, fetched } = hub()
    const open = lives.take('open')
    const closed = lives.take('closed')
    await until(() => open.ready && closed.ready)
    lives.release(closed)
    lives.refresh()
    expect(lives.get('closed')).toBeUndefined()
    await until(() => fetched.filter((id) => id === 'open').length === 2)
    expect(fetched.filter((id) => id === 'closed')).toEqual(['closed'])
  })
})
