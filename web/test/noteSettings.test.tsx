// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agent, hubState, mount, note, settle, standInHub, standInRoute } from './harness'
import { NoteSettingsDialog, NoteWorkSummary } from '../src/components/NoteSettings'
import type { FolderRule } from '../../shared/work.ts'

// A note's settings in one place: Distill on its own (its folder's rule) and on a timer, how its work goes on the
// board, and its change set and branch. Before, they were in the Distill panel, the note's ⋯ and the notes list.

const rule: FolderRule = { id: 'r1', binderId: 'b1', folderId: 'f1', enabled: true, distill: true, agentId: 'a1', quietMinutes: 10, changeSet: 'shared', since: 'then', createdAt: 'then', createdBy: 'you' }
const world = (over: object = {}) => hubState({
  folders: [{ id: 'f1', name: 'Plans', binderId: 'b1' }, { id: 'f2', name: 'Annual', binderId: 'b1', parentId: 'f1' }],
  notes: [{ ...note('n1', '# Annual plans'), title: 'Annual plans', folderId: 'f2' }],
  agents: [agent],
  ...over,
})
const settings = () => mount(<NoteSettingsDialog noteId="n1" onClose={() => {}} />)
const group = (name: string) => screen.getByRole('radiogroup', { name })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('a note’s settings', () => {
  it('say that it’s distilled on its own by the rule of a folder it’s in, and open that folder’s rules in their place', async () => {
    standInHub(() => world({ folderRules: [rule] }))
    await settings()
    expect(screen.getByText(/On, as the rules for “Plans” say: Agent distills it 10 minutes after the last edit\./)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Change the rules for “Plans”' }))
    expect(screen.getByRole('dialog', { name: 'Rules for “Plans”' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('dialog', { name: 'Settings for “Annual plans”' })).toBeTruthy()
  })

  it('offer to turn Distill on its own on for the note’s folder when nothing does it', async () => {
    standInHub(() => world())
    await settings()
    expect(screen.getByText(/Off: it’s distilled when someone presses Distill/)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Turn it on for “Annual”' })).toBeTruthy()
  })

  it('list its schedules, and open them in their place', async () => {
    standInHub(() => world({ schedules: [{ id: 's1', binderId: 'b1', noteId: 'n1', cron: '0 9 * * *', tz: 'UTC', agentId: 'a1', enabled: true, createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'you' }] }))
    await settings()
    expect(screen.getByText('Every day at 09:00')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Change the schedules' }))
    expect(screen.getByRole('dialog', { name: 'Schedule “Annual plans”' })).toBeTruthy()
  })

  it('make what Distill finds a card each', async () => {
    standInHub(() => world())
    const set = standInRoute('PUT', '/api/notes/n1/work-mode', () => ({ ok: true }))
    await settings()
    expect(within(group('On the board')).getByRole('radio', { name: 'One card, with parts' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(group('On the board')).getByRole('radio', { name: 'A card for each item' }))
    await settle(20)
    expect(set).toEqual([{ workMode: 'card-per-item' }])
  })

  it('give its work a change set of its own, or one by name, and back to the open one, the name taken off first', async () => {
    standInHub(() => world({ noteWork: [{ noteId: 'n1', setName: 'Spring release' }] }))
    const own = standInRoute('PUT', '/api/notes/n1/change-set', () => ({ ok: true }))
    const named = standInRoute('PUT', '/api/notes/n1/set-name', () => ({ moved: 0 }))
    await settings()
    expect(within(group('Change set')).getByRole('radio', { name: 'By name' }).getAttribute('aria-checked')).toBe('true')
    const box = screen.getByRole('textbox', { name: 'The change set’s name' }) as HTMLInputElement
    expect(box.value).toBe('Spring release')
    fireEvent.change(box, { target: { value: 'V0.20' } })
    fireEvent.blur(box)
    await settle(20)
    expect(named).toEqual([{ name: 'V0.20' }])
    fireEvent.click(within(group('Change set')).getByRole('radio', { name: 'The open one' }))
    await settle(20)
    expect(named).toEqual([{ name: 'V0.20' }, { name: null }])
    expect(own).toEqual([{ changeSet: 'shared' }])
  })

  it('show the box for a name only once “By name” is chosen, and save nothing until one is typed', async () => {
    standInHub(() => world())
    const named = standInRoute('PUT', '/api/notes/n1/set-name', () => ({ moved: 0 }))
    await settings()
    expect(screen.queryByRole('textbox', { name: 'The change set’s name' })).toBeNull()
    expect(screen.getByText(/join whichever change set is open/)).toBeTruthy()
    fireEvent.click(within(group('Change set')).getByRole('radio', { name: 'By name' }))
    // What it says follows the choice, before there's a name to save.
    expect(screen.getByText(/Every note given this name puts its work in one change set/)).toBeTruthy()
    fireEvent.blur(screen.getByRole('textbox', { name: 'The change set’s name' }))
    await settle(20)
    expect(named).toEqual([])
  })

  it('set the branch its work goes to', async () => {
    standInHub(() => world())
    const set = standInRoute('PUT', '/api/notes/n1/base', () => ({ ok: true }))
    await settings()
    const box = screen.getByRole('textbox', { name: 'Branch for this note’s work' })
    fireEvent.change(box, { target: { value: ' release/spring ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    fireEvent.blur(box)
    await settle(20)
    expect(set).toEqual([{ base: 'release/spring' }])
  })
})

describe('where a note’s work goes, in its Distill panel', () => {
  it('says its branch, change set, cards and whether it’s distilled on its own, and opens its settings', async () => {
    standInHub(() => world({ folderRules: [{ ...rule, workMode: 'card-per-item' }], noteWork: [{ noteId: 'n1', base: 'release/spring', changeSet: 'own' }] }))
    const open = vi.fn()
    await mount(<NoteWorkSummary noteId="n1" onOpen={open} />)
    const way = screen.getByRole('region', { name: 'Where this spec’s work goes' })
    expect(within(way).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['release/spring', 'A change set of its own', 'A card for each item', 'Agent distills it 10 minutes after the last edit'])
    fireEvent.click(within(way).getByRole('button', { name: 'Settings' }))
    expect(open).toHaveBeenCalledOnce()
  })
})
