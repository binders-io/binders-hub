// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { calledOn, card, hubState, mount, settle, standInHub } from './harness'
import { ChangeSets } from '../src/screens/ChangeSets'
import { UIContext } from '../src/ui'
import type { ChangeSet, PullRequest } from '../src/data/model'

// A change set's pull requests merged together before it's approved: the button that starts it, what each repo's
// integration holds, the card with what's left out, and an approval that merges the set as one.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const ui = { openItem: () => {}, openPalette: () => {}, binder: 'all', setBinder: () => {} }
const pull = (repo: string, number: number, over: Partial<PullRequest> = {}): PullRequest => ({ id: `${repo}#${number}`, repo, number, title: `Work ${number}`, branch: `binders/card-${number}`, url: `https://github.com/${repo}/pull/${number}`, state: 'open', checks: [{ name: 'ci', state: 'passed' }], files: [], ...over })
const pulls = [pull('acme/lib', 5), pull('acme/app', 6), pull('acme/app', 7)]
const set = (over: Partial<ChangeSet> = {}): ChangeSet => ({ id: 'set-3', binderId: 'b1', number: 3, title: 'Pages', summary: '', state: 'review', prIds: pulls.map((p) => p.id), noteIds: [], ...over })
const integration = (over: Partial<NonNullable<ChangeSet['integration']>> = {}): ChangeSet['integration'] => ({
  state: 'clean', at: 'then', by: 'you', branch: 'binders/integrate/set-3',
  repos: [
    { repo: 'acme/lib', base: 'main', head: 'l1', pull: { id: 'acme/lib#50', number: 50, url: 'https://github.com/acme/lib/pull/50' }, merged: ['acme/lib#5'], settled: [], conflicts: [] },
    { repo: 'acme/app', base: 'main', head: 'a1', pull: { id: 'acme/app#60', number: 60, url: 'https://github.com/acme/app/pull/60' }, merged: ['acme/app#6', 'acme/app#7'], settled: ['routes.go'], conflicts: [] },
  ],
  ...over,
})
const integrationPulls = (checks: PullRequest['checks'] = [{ name: 'matrix', state: 'passed' }]) => [pull('acme/lib', 50, { checks, integrates: 'set-3', branch: 'binders/integrate/set-3' }), pull('acme/app', 60, { checks, integrates: 'set-3', branch: 'binders/integrate/set-3' })]
const open = async (s: ChangeSet, extra: PullRequest[] = [], cards = [card('c1')]) => {
  standInHub(() => hubState({ pulls: [...pulls, ...extra], changeSets: [s], cards }))
  await mount(<UIContext.Provider value={ui}><ChangeSets id="set-3" /></UIContext.Provider>)
}

describe('a set not integrated yet', () => {
  it('offers to merge it together before it’s approved, and asks the hub to', async () => {
    await open(set())
    const section = screen.getByText('Merge it together before approving').closest('.set-integration') as HTMLElement
    fireEvent.click(within(section).getByRole('button', { name: 'Integrate' }))
    await settle()
    expect(calledOn()).toContain('POST /api/sets/set-3/integrate')
  })

  it('isn’t offered for a set with one pull request, or one that has merged', async () => {
    await open(set({ prIds: ['acme/lib#5'] }))
    expect(screen.queryByText('Merge it together before approving')).toBeNull()
    cleanup()
    await open(set({ state: 'merged' }))
    expect(screen.queryByText('Merge it together before approving')).toBeNull()
  })
})

describe('a set integrated', () => {
  it('lists each repo’s integration pull request with its checks and what’s in it, and approves the set as one', async () => {
    await open(set({ integration: integration() }), integrationPulls())
    const section = screen.getByRole('region', { name: 'Integration' })
    expect(within(section).getByText('Integrated: every pull request merged together')).toBeTruthy()
    expect(within(section).getByRole('link', { name: '#60' }).getAttribute('href')).toBe('https://github.com/acme/app/pull/60')
    expect(within(section).getByText('2 merged · 1 settled by the hub')).toBeTruthy()
    expect(within(section).getAllByText(/All checks passed/)).toHaveLength(2)
    expect(screen.getByRole('button', { name: /Approve and merge the set as one \(2 repos\)/ })).toBeTruthy()
    expect(screen.getByText(/every CI check passed on the whole set/)).toBeTruthy()
  })

  it('holds the approval when a check on the whole set failed, even with every part’s own checks green', async () => {
    await open(set({ integration: integration() }), integrationPulls([{ name: 'matrix', state: 'failed' }]))
    expect((screen.getByRole('button', { name: /Approve and merge the set as one/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText('A check failed: nothing merges until it passes.')).toBeTruthy()
  })

  it('names what’s left out and the card it went to, and approves the parts as before until it’s resolved', async () => {
    const left = integration({ state: 'conflicts', cardId: 'c9', repos: [{ ...integration()!.repos[1], merged: ['acme/app#6'], conflicts: [{ prId: 'acme/app#7', files: ['internal/seed/seed.go'] }] }] })
    await open(set({ integration: left }), integrationPulls(), [card('c9', 'working', { agentId: 'a1' })])
    const section = screen.getByRole('region', { name: 'Integration' })
    expect(within(section).getByText('Integrated, but some pull requests conflict (1)')).toBeTruthy()
    expect(within(section).getByText('app#7 conflicts in internal/seed/seed.go')).toBeTruthy()
    expect(within(section).getByRole('link', { name: 'a card' }).getAttribute('href')).toBe('#/work/c9')
    expect(within(section).getByText(/with Agent/)).toBeTruthy()
    expect(screen.getByRole('button', { name: /Approve 3 and merge/ })).toBeTruthy()
  })
})

describe('a set integrated whose checks fail as a whole', () => {
  it('links the card where an agent makes the parts work together', async () => {
    await open(set({ integration: integration({ cardId: 'c9' }) }), integrationPulls([{ name: 'build', state: 'failed' }]), [card('c9', 'ready', { meantFor: 'a1' })])
    const section = screen.getByRole('region', { name: 'Integration' })
    expect(within(section).getByText(/What doesn’t work together yet is on/)).toBeTruthy()
    expect(within(section).getByRole('link', { name: 'a card' }).getAttribute('href')).toBe('#/work/c9')
    expect((screen.getByRole('button', { name: /Approve and merge the set as one/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})
