// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lightNote } from '../../shared/notes.ts'
import { noteDoc, save } from '../../shared/noteDoc.ts'
import { hubState, mount, note, settle, standInHub, standInRoute } from './harness'
import { askAccess } from '../src/components/noteAccess'
import { NoteTree } from '../src/components/NoteTree'
import { useLiveNote } from '../src/data/store'
import type { LiveNote } from '../src/data/liveNote'
import { UIContext } from '../src/ui'

// A note pointed at in the notes list (or Specs in the sidebar) has what its screen asks the hub for as it opens asked
// for then: its text, its live document, the Binders it can be sent to and whether the hub answers its chat. Opening it
// asks for none of them again.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }
const mouse = { pointerType: 'mouse' }

const seen: { open?: () => void; live?: LiveNote } = {}
/** The note's editor, as the screen makes it once the note is opened. */
function Editor() {
  const [opened, setOpened] = useState(false)
  useEffect(() => { seen.open = () => setOpened(true) }, [])
  return opened ? <Live /> : null
}
function Live() {
  const live = useLiveNote('terms')
  useEffect(() => { seen.live = live })
  return null
}

beforeEach(() => {
  standInHub(() => hubState({ notes: [note('n1', 'words'), lightNote(note('terms', '# Terms\n')), lightNote(note('plans', '# Plans\n'))], cards: [] }))
  seen.live = undefined
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('a note pointed at', () => {
  it('has its live document asked for with its text, and the editor opening it takes that one', async () => {
    const text = standInRoute('GET', '/api/notes/terms/text', () => ({ text: '# Terms\n', editedAt: 'then' }))
    const doc = standInRoute('GET', '/api/notes/terms/doc', () => new Response(new Uint8Array(save(noteDoc('terms', '# Terms\n')))))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><Editor /></UIContext.Provider>)
    fireEvent.pointerEnter(screen.getByRole('link', { name: /terms/ }), mouse)
    await settle(150)
    expect([text.length, doc.length]).toEqual([1, 1])

    act(() => seen.open?.())
    await settle(50)
    expect(doc.length).toBe(1)
    expect(seen.live?.ready).toBe(true)
    expect(seen.live?.text).toBe('# Terms\n')
  })

  it('has the Binders it can go to and whether the hub answers its chat asked for, once for every note pointed at', async () => {
    const sendTo = standInRoute('GET', '/api/notes/send-to', () => ({ binders: [] }))
    const brain = standInRoute('GET', '/api/brain', () => ({ brain: {} }))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /></UIContext.Provider>)
    // The list asks for the first itself.
    expect([sendTo.length, brain.length]).toEqual([1, 0])
    fireEvent.pointerEnter(screen.getByRole('link', { name: /terms/ }), mouse)
    await settle(150)
    expect([sendTo.length, brain.length]).toEqual([1, 1])
    fireEvent.pointerEnter(screen.getByRole('link', { name: /plans/i }), mouse)
    await settle(150)
    expect([sendTo.length, brain.length]).toEqual([1, 1])
  })
})

describe('whether you may change a locked note', () => {
  it('is asked once for the list pointing at it and the screen opening it a moment later, and again on a later visit', async () => {
    const asked = standInRoute('GET', '/api/notes/terms/access', () => ({ mayChange: true }))
    expect(await askAccess('terms', 'priya')).toBe(true)
    expect(await askAccess('terms', 'priya')).toBe(true)
    expect(asked.length).toBe(1)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 5000)
    await askAccess('terms', 'priya')
    expect(asked.length).toBe(2)
  })
})
