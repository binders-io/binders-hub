// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hubState, mount, settle, standInHub } from './harness'
import type { Card, ChangeSet, PullRequest } from '../src/data/model'
import { UIContext } from '../src/ui'
import { Timeline } from '../src/screens/Timeline'
import { timelineOf } from '../../shared/timeline.ts'

// The timeline: each card on its way to production as a row, in the lane of where it is, with what's next in words.

const iso = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString()
const card = (id: string, fields: Partial<Card> = {}): Card => ({ id, binderId: 'b1', title: `Card ${id}`, brief: '', doneWhen: '', size: 'M', stage: 'review', createdAt: iso(300), createdBy: 'you', updatedAt: iso(5), waitsFor: [], activity: [], ...fields } as Card)
const pull: PullRequest = { id: 'acme/web#7', repo: 'acme/web', number: 7, title: 'Fix', branch: 'b', url: 'https://github.com/acme/web/pull/7', state: 'open', cardId: 'green', checks: [{ name: 'test', state: 'passed', startedAt: iso(50), completedAt: iso(40), seconds: 600 }], files: [] }
const set: ChangeSet = { id: 'set-1', binderId: 'b1', number: 1, title: 'Fix', summary: '', state: 'review', prIds: [pull.id], noteIds: [], reviewAt: iso(45) }
const state = () => hubState({
  cards: [
    card('green'),
    card('busy', { stage: 'working', agentId: 'a1', doing: 'running the tests', activity: [{ at: iso(30), by: 'a1', kind: 'claimed', text: 'took it' }] }),
  ],
  pulls: [pull],
  changeSets: [set],
})
const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }

beforeEach(() => {
  standInHub(state)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  try { localStorage.clear() } catch { /* none */ }
})

describe('The timeline', () => {
  it('shows each card in the lane of where it is, with the count waiting on you', async () => {
    await mount(<UIContext.Provider value={ui}><Timeline /></UIContext.Provider>)
    const lanes = [...document.querySelectorAll('.tl-lane')].map((l) => l.getAttribute('aria-label'))
    expect(lanes).toEqual(['Waiting on you', 'Agents working'])
    // What comes next is on the rail, and under the card's title for a phone, where the rail has no room for it.
    expect(screen.getAllByText('approve its change set').map((e) => e.className)).toEqual(['tl-side-next tl-next-you', 'tl-next tl-next-you'])
    expect(screen.getAllByText('running the tests')).toHaveLength(2)
    expect(document.querySelector('.tl-chip-you')!.textContent).toContain('1 waiting on you')
    expect(document.querySelector('.tl-row .tl-seg.tl-approval.open')).toBeTruthy()
  })

  it('keeps a card being built where it was when its agent took it, however lately it moved', () => {
    const taken = (id: string, claimed: number, stepped: number) => card(id, { stage: 'working', agentId: 'a1', updatedAt: iso(stepped), activity: [{ at: iso(claimed), by: 'a1', kind: 'claimed', text: 'took it' }, { at: iso(stepped), by: 'a1', kind: 'step', tool: 'Bash', text: 'npm test' }] })
    const { lanes } = timelineOf(hubState({ cards: [taken('first', 60, 1), taken('later', 30, 20)] }) as never, Date.now())
    expect(lanes.find((l) => l.id === 'working')!.rows.map((r) => r.card.id)).toEqual(['later', 'first'])
  })

  it('puts a card whose checks passed without saying when, in a change set waiting for approval, as waiting on you', () => {
    const untimed: PullRequest = { ...pull, id: 'acme/web#9', number: 9, cardId: 'quiet', checks: [{ name: 'test', state: 'passed' }] }
    const { lanes } = timelineOf(hubState({ cards: [card('quiet', { agentId: 'a1' })], pulls: [untimed], changeSets: [{ ...set, prIds: [untimed.id], reviewAt: undefined }] }) as never, Date.now())
    expect(lanes.map((l) => [l.id, l.rows.map((r) => [r.card.id, r.next])])).toEqual([['you', [['quiet', 'approve its change set']]]])
  })

  it('opens a card’s way to production with j and k, and closes it with Esc', async () => {
    await mount(<UIContext.Provider value={ui}><Timeline /></UIContext.Provider>)
    fireEvent.keyDown(window, { key: 'j' })
    await settle(0)
    expect(screen.getByRole('complementary', { name: /Card green: its way to production/ })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'j' })
    await settle(0)
    expect(screen.getByRole('complementary', { name: /Card busy/ })).toBeTruthy()
    fireEvent.keyDown(window, { key: 'Escape' })
    await settle(0)
    expect(screen.queryByRole('complementary')).toBeNull()
  })

  it('remembers how much time it shows', async () => {
    await mount(<UIContext.Provider value={ui}><Timeline /></UIContext.Provider>)
    fireEvent.click(screen.getByRole('button', { name: 'Show more time' }))
    await settle(0)
    expect(localStorage.getItem('binders-timeline-hours')).toBe('24')
    expect(document.querySelector('.tl-zoom')!.textContent).toContain('24h')
  })

  it('says so when nothing is on its way', async () => {
    standInHub(() => hubState({ cards: [] }))
    await mount(<UIContext.Provider value={ui}><Timeline /></UIContext.Provider>)
    expect(screen.getByText('Nothing on its way to production')).toBeTruthy()
  })
})
