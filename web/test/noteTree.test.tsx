// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lightNote } from '../../shared/notes.ts'
import { hubState, mount, note, settle, standInHub, standInRoute } from './harness'
import { ContextMenuHost } from '../src/components/ContextMenu'
import { NoteTree, savedWords } from '../src/components/NoteTree'
import { Toast } from '../src/components/Toast'
import type { NotesSaved } from '../src/data/store'
import { UIContext } from '../src/ui'

// What a note or a folder can have done to it, without a right-click or a drag: a phone has neither.

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }
const tree = () => hubState({
  binders: [{ id: 'b1', name: 'Binder' }],
  folders: [{ id: 'f1', name: 'Plans', binderId: 'b1' }, { id: 'f2', name: 'Old', binderId: 'b1', parentId: 'f1' }],
  notes: [note('n1', 'words')],
  cards: [],
})
const opened = () => mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /></UIContext.Provider>)
const items = () => screen.getAllByRole('menuitem').map((item) => item.textContent)

let posted: ReturnType<typeof standInHub>['posted']

beforeEach(() => {
  ;({ posted } = standInHub(tree))
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a note about to be opened', () => {
  it('has its text, and whether you may change it when it’s locked, asked for once the mouse rests on it or it’s pressed', async () => {
    cleanup()
    standInHub(() => hubState({ notes: [note('n1', 'words'), lightNote({ ...note('terms', '# Terms'), locked: { by: 'priya', at: 'then' } })], cards: [] }))
    const text = standInRoute('GET', '/api/notes/terms/text', () => ({ text: '# Terms', editedAt: 'then' }))
    const access = standInRoute('GET', '/api/notes/terms/access', () => ({ mayChange: true }))
    await opened()
    const row = screen.getByRole('link', { name: /terms/ })
    // Passed over on the way somewhere else: nothing.
    fireEvent.pointerEnter(row, { pointerType: 'mouse' })
    fireEvent.pointerLeave(row, { pointerType: 'mouse' })
    await settle(120)
    expect([text.length, access.length]).toEqual([0, 0])
    fireEvent.pointerEnter(row, { pointerType: 'mouse' })
    await settle(120)
    expect([text.length, access.length]).toEqual([1, 1])
    // Its text is held and the hub's answer kept: pressing it asks nothing again.
    fireEvent.pointerDown(row)
    await settle(20)
    expect([text.length, access.length]).toEqual([1, 1])
  })
})

describe('the notes tree without a right-click', () => {
  it('keeps a folder’s own actions in reach, however many places it could move to', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Old' }))
    await screen.findByRole('menu')
    expect(items()).toEqual(expect.arrayContaining(['New note', 'Rename', 'Move to', 'Delete']))
    expect(items()).not.toContain('Binder')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move to' }))
    await screen.findByRole('menuitem', { name: 'Back' })
    expect(items()).not.toContain('Delete')
    fireEvent.click(screen.getByRole('menuitem', { name: 'Back' }))
    await screen.findByRole('menuitem', { name: 'Delete' })
  })

  it('stays open while its own list scrolls, and closes when the page does', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    const menu = await screen.findByRole('menu')
    fireEvent.scroll(menu)
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.scroll(document.body)
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('has no control inside a link', async () => {
    await opened()
    expect(document.querySelectorAll('a button, a a')).toHaveLength(0)
  })

  it('opens a note’s menu from a button named for it', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    await screen.findByRole('menu')
    expect(items()).toContain('Delete')
  })

  it('opens a folder’s menu from a button named for it', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plans' }))
    await screen.findByRole('menu')
    expect(items()).toContain('Rename')
  })

  it('opens a binder’s menu from a button named for it', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Binder' }))
    await screen.findByRole('menu')
    expect(items()).toContain('New folder')
  })

  it('opens the binder’s General settings from its menu, by the section’s address', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Binder' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Binder settings' }))
    expect(window.location.hash).toBe('#/settings/general')
  })

  it('doesn’t follow the link when a note’s button is pressed', async () => {
    await opened()
    const before = window.location.hash
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    await screen.findByRole('menu')
    expect(window.location.hash).toBe(before)
  })
})

describe('moving without dragging', () => {
  it('moves a note to a folder from its menu', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Binder / Plans / Old' }))
    await settle()
    expect(posted.flatMap((p) => p.changes)[0].change).toMatchObject({ type: 'note.move', id: 'n1', binderId: 'b1', folderId: 'f2' })
  })

  it('says where a note went, with an Undo that puts it back', async () => {
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /><Toast /></UIContext.Provider>)
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Binder / Plans' }))
    await settle()
    expect(await screen.findByText(/Moved “n1” to Plans/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await settle()
    const moves = posted.flatMap((p) => p.changes).map((c) => c.change).filter((c) => c.type === 'note.move')
    expect(moves.at(-1)).toMatchObject({ type: 'note.move', id: 'n1', binderId: 'b1' })
    expect((moves.at(-1) as { folderId?: string }).folderId).toBeUndefined()
  })

  it('moves a note dropped on another note into that note’s folder', async () => {
    ;({ posted } = standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], folders: [{ id: 'f1', name: 'Plans', binderId: 'b1' }], notes: [note('n1', 'words'), { ...note('n2', 'more'), folderId: 'f1' }], cards: [] })))
    await opened()
    const data = new Map<string, string>([['text/note', 'n1']])
    const dataTransfer = { types: ['text/note'], getData: (k: string) => data.get(k) ?? '', setData: () => {}, dropEffect: 'move', effectAllowed: 'move' }
    const target = screen.getByRole('link', { name: /^n2/ })
    fireEvent.dragOver(target, { dataTransfer })
    fireEvent.drop(target, { dataTransfer })
    await settle()
    expect(posted.flatMap((p) => p.changes).map((c) => c.change).find((c) => c.type === 'note.move')).toMatchObject({ id: 'n1', binderId: 'b1', folderId: 'f1' })
  })

  it('doesn’t offer the place a note already is', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to' }))
    await screen.findByRole('menuitem', { name: 'Back' })
    expect(items()).not.toContain('Binder')
    expect(items()).toContain('Binder / Plans')
  })

  it('doesn’t offer to put a folder inside itself or what’s in it', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Plans' }))
    await screen.findByRole('menu')
    expect(items().filter((item) => item?.startsWith('Binder / Plans'))).toEqual([])
  })

  it('moves a folder up out of the one it’s in', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Old' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Move to' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Binder' }))
    await settle()
    expect(posted.flatMap((p) => p.changes)[0].change).toMatchObject({ type: 'folder.put', folder: { id: 'f2', binderId: 'b1' } })
  })
})

describe('deleting a folder from the tree', () => {
  // A row's actions are in its ⋯ menu, which asks again before anything that can't be undone.
  it('asks in its menu, and deletes on the second press', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Old' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    await settle(0)
    expect(posted.flatMap((p) => p.changes).filter((c) => c.change.type === 'folder.delete')).toEqual([])
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete it? What’s in it moves up' }))
    await settle()
    expect(posted.flatMap((p) => p.changes).map((c) => c.change)).toContainEqual({ type: 'folder.delete', id: 'f2' })
  })

  it('deletes nothing when the menu is closed instead', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for Old' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }))
    fireEvent.keyDown(window, { key: 'Escape' })
    await settle()
    expect(screen.queryByRole('menu')).toBeNull()
    expect(posted.flatMap((p) => p.changes).filter((c) => c.change.type === 'folder.delete')).toEqual([])
  })
})

describe('the top of the tree', () => {
  it('adds a note or a folder beside the note you’re on', async () => {
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'New folder' }))
    await settle()
    expect(posted.flatMap((p) => p.changes).map((c) => c.change)).toContainEqual(expect.objectContaining({ type: 'folder.put', folder: expect.objectContaining({ binderId: 'b1' }) }))
  })
})

describe('what saving says', () => {
  const saved = (over: Partial<NotesSaved> = {}): NotesSaved => ({ committed: 3, binders: [{ id: 'b1', name: 'Binder', repo: 'owner/repo', push: { to: 'owner/repo', branch: 'binders-notes' } }], ...over })

  it('leads with "saved" and "on GitHub", and keeps the repo and branch for the detail', () => {
    expect(savedWords(saved())).toEqual({ ok: true, text: '3 notes saved to GitHub', detail: 'Pushed to owner/repo (binders-notes).' })
    expect(savedWords(saved({ committed: 1 })).text).toBe('1 note saved to GitHub')
    expect(savedWords(saved({ committed: 0 })).text).toBe('Every note was already saved to GitHub')
  })

  it('says when they’re saved but not on GitHub, and why', () => {
    expect(savedWords(saved({ binders: [{ id: 'b1', name: 'Binder' }] }))).toMatchObject({ ok: true, text: '3 notes saved, but not on GitHub yet. Set a repo for these notes in Settings → GitHub.' })
    expect(savedWords(saved({ binders: [{ id: 'b1', name: 'Binder', repo: 'owner/repo', push: { to: 'owner/repo', error: 'No access.' } }] }))).toMatchObject({ ok: false, text: '3 notes saved, but not on GitHub: pushing to owner/repo failed: No access.' })
  })

  it('says it as a toast, with where to one press away', async () => {
    standInRoute('POST', '/api/notes/save', () => saved())
    render(<Toast />)
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Save all notes' }))
    // Each folder’s bin has a quiet region of its own for its question, so what’s said is what the regions say together.
    const said = () => screen.getAllByRole('status').map((region) => region.textContent).join('')
    await waitFor(() => expect(said()).toBe('3 notes saved to GitHub'))
    fireEvent.click(screen.getByRole('button', { name: 'Where to' }))
    await waitFor(() => expect(said()).toBe('Pushed to owner/repo (binders-notes).'))
  })

  it('says it as a failure when GitHub didn’t take them', async () => {
    standInRoute('POST', '/api/notes/save', () => saved({ binders: [{ id: 'b1', name: 'Binder', repo: 'owner/repo', push: { to: 'owner/repo', error: 'No access.' } }] }))
    render(<Toast />)
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Save all notes' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('not on GitHub'))
  })

  it('says a link that couldn’t be copied as a failure', async () => {
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText: () => Promise.reject(new Error('no')) } })
    render(<Toast />)
    await opened()
    fireEvent.click(screen.getByRole('button', { name: 'Actions for n1' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy link' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Couldn’t copy the link.'))
  })
})

describe('several notes at once', () => {
  const world = () => hubState({
    binders: [{ id: 'b1', name: 'Binder' }],
    folders: [{ id: 'f1', name: 'Plans', binderId: 'b1' }],
    notes: [note('n1', 'one'), note('n2', 'two'), note('n3', 'three'), note('n4', 'four')],
    cards: [],
  })
  const row = (title: string) => screen.getByRole('link', { name: new RegExp(`^${title}`) })
  const changes = () => posted.flatMap((p) => p.changes).map((c) => c.change)

  it('selects with ⌘-click and Shift-click, and says how many', async () => {
    ;({ posted } = standInHub(world))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /><Toast /></UIContext.Provider>)
    fireEvent.click(row('n2'), { metaKey: true })
    // The open note comes with the first one chosen, as in the Finder.
    expect(screen.getByRole('toolbar', { name: 'Selected notes' }).textContent).toContain('2 selected')
    fireEvent.click(row('n4'), { shiftKey: true })
    expect(screen.getByRole('toolbar', { name: 'Selected notes' }).textContent).toContain('4 selected')
    fireEvent.click(row('n3'), { metaKey: true })
    expect(screen.getByRole('toolbar', { name: 'Selected notes' }).textContent).toContain('3 selected')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('toolbar', { name: 'Selected notes' })).toBeNull()
  })

  it('moves them all to one place, with one Undo', async () => {
    ;({ posted } = standInHub(world))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /><Toast /></UIContext.Provider>)
    fireEvent.click(row('n2'), { metaKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Move to…' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Binder / Plans' }))
    await waitFor(() => expect(changes().filter((c) => c.type === 'note.move')).toHaveLength(2))
    expect(changes().filter((c) => c.type === 'note.move').map((c) => (c as { id: string; folderId?: string })).every((c) => c.folderId === 'f1')).toBe(true)
    expect((await screen.findAllByText('Moved 2 notes to Plans.')).length).toBeGreaterThan(0)
  })

  it('deletes them all, on a second press', async () => {
    ;({ posted } = standInHub(world))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /><Toast /></UIContext.Provider>)
    fireEvent.click(row('n3'), { metaKey: true })
    fireEvent.click(row('n4'), { metaKey: true })
    const remove = screen.getByRole('button', { name: 'Delete' })
    fireEvent.click(remove)
    expect(changes().filter((c) => c.type === 'note.delete')).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Delete 3?' }))
    await waitFor(() => expect(changes().filter((c) => c.type === 'note.delete').map((c) => (c as { id: string }).id).sort()).toEqual(['n1', 'n3', 'n4']))
  })

  it('a plain click opens a note and lets the selection go', async () => {
    ;({ posted } = standInHub(world))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n1" /><ContextMenuHost /><Toast /></UIContext.Provider>)
    fireEvent.click(row('n2'), { metaKey: true })
    fireEvent.click(row('n3'))
    expect(screen.queryByRole('toolbar', { name: 'Selected notes' })).toBeNull()
  })
})

describe('the open note', () => {
  it('is always in sight: the folder it’s in opens, though it was closed', async () => {
    standInHub(() => hubState({ binders: [{ id: 'b1', name: 'Binder' }], folders: [{ id: 'f1', name: 'Specs', binderId: 'b1' }], notes: [{ ...note('n9', 'deep'), folderId: 'f1' }], cards: [] }))
    window.localStorage.setItem('binders-hub-collapsed', JSON.stringify(['f1']))
    await mount(<UIContext.Provider value={ui}><NoteTree currentId="n9" /><ContextMenuHost /></UIContext.Provider>)
    await settle(20)
    expect(screen.getByRole('link', { name: /^n9/ })).toBeTruthy()
  })
})
