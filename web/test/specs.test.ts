import { describe, expect, it } from 'vitest'
import { newSpec, specStanding, specText } from '../src/data/specs'
import type { State } from '../src/data/store'

// A spec's first words: a title from what was typed, and the headings a spec needs.

describe('a new spec', () => {
  it('starts from headings that say what a spec needs', () => {
    const text = specText()
    expect(text.split('\n')[0]).toBe('# New spec')
    expect(text).toContain('## Why')
    expect(text).toContain('## What')
    expect(text).toContain('## Done when')
    expect(text).toContain('## Not now')
  })

  it('takes its title and what to build from the words typed', () => {
    const text = specText('Show annual plans on the invoice emails')
    expect(text.split('\n')[0]).toBe('# Show annual plans on the invoice emails')
    expect(text).toMatch(/## What\nShow annual plans on the invoice emails\n/)
  })

  it('keeps a long first line out of the title', () => {
    const title = specText('x'.repeat(200)).split('\n')[0]
    expect(title.length).toBeLessThanOrEqual(2 + 80)
    expect(title.endsWith('…')).toBe(true)
  })
})

describe('where a spec opens', () => {
  it('chooses the title of one with none of its own, to type over', async () => {
    const { specCaret } = await import('../src/data/specs')
    const text = specText()
    const at = specCaret(text)!
    expect(text.slice(at.from, at.to)).toBe('New spec')
  })

  it('chooses the line that asks why, once it has a title', async () => {
    const { specCaret } = await import('../src/data/specs')
    const text = specText('Show annual plans on the invoice emails')
    const at = specCaret(text)!
    expect(text.slice(at.from, at.to)).toBe('_What’s wrong today, and who it’s for._')
  })

  it('leaves any other note alone', async () => {
    const { specCaret } = await import('../src/data/specs')
    expect(specCaret('# Annual plans\n\nCustomers keep asking.')).toBeUndefined()
  })
})

describe('how far a spec is written', () => {
  it('ticks each section with words of its own, and is ready once Why, What and Done when are written', async () => {
    const { specProgress } = await import('../src/data/specs')
    const fresh = specProgress(specText())!
    expect(fresh.sections.map((s) => [s.name, s.written])).toEqual([['Why', false], ['What', false], ['Done when', false], ['Not now', false]])
    expect(fresh.ready).toBe(false)
    const started = specProgress(specText('Show annual plans on the invoice emails'))!
    expect(started.sections.find((s) => s.name === 'What')?.written).toBe(true)
    const written = specText('Show annual plans').replace('_What’s wrong today, and who it’s for._', 'Invoices read like monthly ones.').replace('- _How you’ll know it works._', '- An annual invoice shows the yearly price.')
    expect(specProgress(written)!.ready).toBe(true)
  })

  it('says nothing of a note that isn’t a spec', async () => {
    const { specProgress } = await import('../src/data/specs')
    expect(specProgress('# Annual plans\n\n## What we\'re doing\n- Two months free')).toBeUndefined()
    expect(specProgress(undefined)).toBeUndefined()
  })
})

describe('a note’s title', () => {
  it('stays on its own line when the title is emptied', async () => {
    const { titleOf } = await import('../../shared/notes.ts')
    expect(titleOf('# \n\n## Why\nBecause.')).toBe('Why')
    expect(titleOf('#\n## Why')).toBe('Why')
    expect(titleOf('# Annual plans\n\n## Why')).toBe('Annual plans')
    expect(titleOf('# Closed heading #\nWords')).toBe('Closed heading')
  })
})

describe('starting a spec with nothing to say', () => {
  // Just enough of a store: its folders and notes, and the two calls that add them.
  const fake = () => {
    const state = { me: { user: { login: 'maya' } }, folders: [] as State['folders'], notes: [] as State['notes'] }
    let made = 0
    return {
      state,
      current: () => state as unknown as State,
      addFolder: (binderId: string) => { const id = `f${++made}`; state.folders.push({ id, binderId, name: 'New folder' } as State['folders'][number]); return id },
      renameFolder: (id: string, name: string) => { state.folders.find((f) => f.id === id)!.name = name },
      addNote: (binderId: string, folderId?: string, text = '') => { const id = `n${++made}`; state.notes.push({ id, binderId, folderId, text, title: '', editedAt: '', editedBy: 'maya', editors: ['maya'] }); return id },
    }
  }

  it('opens the blank one you never wrote in rather than make another', () => {
    const store = fake()
    const first = newSpec(store, 'wrenfield')
    expect(newSpec(store, 'wrenfield')).toBe(first)
    expect(store.state.notes).toHaveLength(1)
  })

  it('makes a new one once the blank one has words, or when it starts from some', () => {
    const store = fake()
    const first = newSpec(store, 'wrenfield')
    store.state.notes[0].text = store.state.notes[0].text.replace('New spec', 'Annual plans')
    const second = newSpec(store, 'wrenfield')
    expect(second).not.toBe(first)
    expect(newSpec(store, 'wrenfield', 'Dark mode')).not.toBe(second)
    expect(store.state.folders).toHaveLength(1)
  })

  it('leaves a teammate’s blank one theirs', () => {
    const store = fake()
    newSpec(store, 'wrenfield')
    store.state.notes[0].editedBy = 'priya'
    newSpec(store, 'wrenfield')
    expect(store.state.notes).toHaveLength(2)
  })
})

describe('a spec in the tree', () => {
  const written = (why: string, what: string, done: string) => `# Annual plans\n\n## Why\n${why}\n\n## What\n${what}\n\n## Done when\n- ${done}\n\n## Not now\n- _What’s left out on purpose._\n`

  it('counts what’s written of Why, What and Done when', () => {
    expect(specStanding({ text: specText() })).toEqual({ written: 0, ready: false })
    expect(specStanding({ text: written('People ask for it.', '_What changes._', '_How you’ll know._') })).toEqual({ written: 1, ready: false })
    expect(specStanding({ text: written('People ask for it.', 'A toggle.', 'They can switch.') })).toEqual({ written: 3, ready: true })
  })

  it('is nothing for a note that isn’t a spec', () => {
    expect(specStanding({ text: '# Renewal terms\n\nWhat a customer agrees to.' })).toBeUndefined()
  })

  it('says nothing when its first words end in a section they can’t see the end of', () => {
    const text = written('People ask for it.', 'A toggle.', '_How you’ll know._')
    const head = text.slice(0, text.indexOf('## Not now'))
    // Cut inside Done when, which looks unwritten so far: it might go on.
    expect(specStanding({ text: '', left: { size: text.length + 400, head: head.slice(0, head.indexOf('- _How')) } })).toBeUndefined()
    // All three written before the cut: that's known.
    const whole = written('People ask for it.', 'A toggle.', 'They can switch.')
    expect(specStanding({ text: '', left: { size: whole.length + 400, head: whole.slice(0, whole.indexOf('## Not now')) } })).toEqual({ written: 3, ready: true })
  })
})
