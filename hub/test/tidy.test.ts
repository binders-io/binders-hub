import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { allMergedWith, proposalKeptMs, proposedSince, type Card, type ChangeSet, type Proposal, type PullRequest } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { GitHubError } from '../src/github.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { personServer, type PersonPlace } from '../src/mcpPerson.ts'
import { expireProposals, proposeWork, readingMs } from '../src/proposals.ts'
import type { BrainSettingsStore } from '../src/brain/settings.ts'
import { note, seed } from './helpers.ts'

// What can't end on its own ends: what Distill proposed and nobody decided on, change sets whose pull requests are all
// over or whose cards are gone, and the branches agents' merged pull requests leave on GitHub.

const now = Date.parse('2026-11-20T12:00:00.000Z')
const days = (n: number) => new Date(now - n * 86_400_000).toISOString()
const you = { kind: 'user' as const, login: 'you' }

const proposal = (id: string, extra: Partial<Proposal> = {}): Proposal => ({ id, binderId: 'b1', noteId: 'n1', title: `Item ${id}`, quote: `quote ${id}`, brief: '', doneWhen: '', size: 'M', by: 'a1', state: 'new', ...extra })
const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, binderId: 'b1', title: `Card ${id}`, brief: '', doneWhen: '', size: 'M', stage: 'review', createdAt: days(3), createdBy: 'you', updatedAt: days(1), waitsFor: [], activity: [], ...extra })
const pull = (number: number, extra: Partial<PullRequest> = {}): PullRequest => ({ id: `acme/web#${number}`, repo: 'acme/web', number, title: `Pull ${number}`, branch: `binders/c${number}`, url: `https://github.test/acme/web/pull/${number}`, state: 'merged', cardId: `c${number}`, checks: [], files: [], ...extra })
const set = (id: string, state: ChangeSet['state'], prIds: string[]): ChangeSet => ({ id, binderId: 'b1', number: Number(id.replace(/\D/g, '')), title: `Set ${id}`, summary: '', state, prIds, noteIds: [] })

async function hubWith(changes: Parameters<Hub['start']>[0] = [], github?: unknown) {
  const hub = new Hub(new MemoryLog())
  await hub.start([...seed(), ...(changes ?? [])])
  const actions = new Actions(hub, { forRepo: async () => github, asUser: () => undefined } as never)
  return { hub, actions }
}

const proposalOf = (hub: Hub, id: string) => hub.state.proposals.find((p) => p.id === id)!

describe('what Distill proposed and nobody decided on', () => {
  it('goes after a week, counted from when it was proposed or, from before that was kept, from the time in its id', async () => {
    const { hub } = await hubWith([
      { type: 'proposal.put', proposal: proposal('old', { since: days(8) }) },
      { type: 'proposal.put', proposal: proposal('recent', { since: days(6) }) },
      { type: 'proposal.put', proposal: proposal(`prop-${(now - 10 * 86_400_000).toString(36)}-0`) },
      { type: 'proposal.put', proposal: proposal('undated') },
      { type: 'proposal.put', proposal: proposal('taken', { since: days(30), state: 'accepted' }) },
    ])
    assert.equal(await expireProposals(hub, now, proposalKeptMs), 3)
    assert.deepEqual([proposalOf(hub, 'old').state, proposalOf(hub, 'old').ended], ['dismissed', 'expired'])
    assert.equal(proposalOf(hub, 'recent').state, 'new')
    assert.equal(hub.state.proposals[2].ended, 'expired')
    // One with no date at all is dated now, and has its week from today.
    assert.equal(proposalOf(hub, 'undated').state, 'new')
    assert.equal(proposalOf(hub, 'undated').since, new Date(now).toISOString())
    assert.equal(proposalOf(hub, 'taken').state, 'accepted')
    assert.equal(await expireProposals(hub, now, proposalKeptMs), 0)
  })

  it('put back, waits a week again and isn’t what the hub dismissed it for', async () => {
    const { hub } = await hubWith([{ type: 'proposal.put', proposal: proposal('old', { since: days(8) }) }])
    await expireProposals(hub, now, proposalKeptMs)
    await hub.record(you, { type: 'proposal.update', id: 'old', fields: { state: 'new', since: new Date(now).toISOString() } })
    assert.equal(proposalOf(hub, 'old').ended, undefined)
    assert.equal(await expireProposals(hub, now + 86_400_000, proposalKeptMs), 0)
    assert.equal(proposalOf(hub, 'old').state, 'new')
  })

  it('reads a time only from Distill’s own ids', () => {
    assert.equal(proposedSince({ id: `prop-${now.toString(36)}-3` }), now)
    assert.equal(proposedSince({ id: 'prop-zzzzzzzzzzzz-0' }), undefined)
    assert.equal(proposedSince({ id: '2f1c-uuid' }), undefined)
    assert.equal(proposedSince({ id: 'x', since: days(1) }), Date.parse(days(1)))
  })

  it('reading a note again replaces what an earlier reading proposed and nobody decided on', async () => {
    const text = '# Plan\nShip the flags.\nWrite the docs.\nTell the team.\n'
    const { hub } = await hubWith([{ type: 'note.put', note: note('n2', 'Plan', { text }) }])
    const n2 = () => hub.state.notes.find((n) => n.id === 'n2')!
    const agent = { kind: 'agent' as const, id: 'a1' }
    const first = await proposeWork(hub, agent, 'a1', n2(), [{ title: 'Flags', quote: 'Ship the flags.' }, { title: 'Docs', quote: 'Write the docs.' }], now)
    assert.equal(first.added.length, 2)
    // More of the same reading, sent within the hour: nothing from it is replaced.
    const more = await proposeWork(hub, agent, 'a1', n2(), [{ title: 'Tell', quote: 'Tell the team.' }], now + 10 * 60_000)
    assert.equal(more.replaced, 0)
    const waiting = () => hub.state.proposals.filter((p) => p.noteId === 'n2' && p.state === 'new').map((p) => p.title).sort()
    assert.deepEqual(waiting(), ['Docs', 'Flags', 'Tell'])
    // A reading whose quotes aren't the note's says nothing about the earlier one.
    const wrong = await proposeWork(hub, agent, 'a1', n2(), [{ title: 'Nope', quote: 'Not in the note.' }], now + readingMs * 2)
    assert.equal(wrong.replaced, 0)
    // Read again later: the docs are proposed again and stay as they were; what it didn't propose again goes.
    const again = await proposeWork(hub, agent, 'a1', n2(), [{ title: 'Docs, again', quote: 'Write the docs.' }], now + readingMs * 2)
    assert.equal(again.replaced, 2)
    assert.deepEqual(waiting(), ['Docs'])
    assert.ok(hub.state.proposals.filter((p) => p.ended === 'replaced').every((p) => p.state === 'dismissed'))
    assert.equal(hub.state.proposals.find((p) => p.title === 'Docs')?.since, new Date(now).toISOString())
  })
})

describe('a change set that can’t end on its own', () => {
  it('is merged once every pull request in review or merging is over, and goes when none of them merged', async () => {
    const { hub, actions } = await hubWith([
      ...[1, 2, 3, 4, 5, 6].map((n) => ({ type: 'card.put' as const, card: card(`c${n}`, { stage: 'live' }) })),
      { type: 'pr.put', pull: pull(1) },
      { type: 'pr.put', pull: pull(2) },
      { type: 'pr.put', pull: pull(3, { state: 'closed' }) },
      { type: 'pr.put', pull: pull(4, { state: 'closed' }) },
      { type: 'pr.put', pull: pull(5) },
      { type: 'pr.put', pull: pull(6, { state: 'open' }) },
      { type: 'set.put', set: { ...set('set-1', 'merging', ['acme/web#1', 'acme/web#2', 'acme/web#3']), waiting: [{ prId: 'acme/web#2', why: 'checks running' }] } },
      { type: 'set.put', set: set('set-2', 'review', ['acme/web#4']) },
      { type: 'set.put', set: set('set-3', 'assembling', ['acme/web#5']) },
      { type: 'set.put', set: set('set-4', 'review', ['acme/web#5', 'acme/web#6']) },
    ])
    assert.equal(await actions.finishStuckSets(), 2)
    const of = (id: string) => hub.state.changeSets.find((s) => s.id === id)
    assert.equal(of('set-1')?.state, 'merged')
    assert.equal(of('set-1')?.waiting, undefined)
    assert.equal(of('set-2'), undefined)
    // Still taking pull requests, and one still open: as they were.
    assert.equal(of('set-3')?.state, 'assembling')
    assert.equal(of('set-4')?.state, 'review')
    assert.equal(await actions.finishStuckSets(), 0)
  })

  it('lets go of a pull request whose card was deleted, and the train doesn’t merge it', async () => {
    const { hub, actions } = await hubWith([
      { type: 'card.put', card: card('c1', { stage: 'live' }) },
      { type: 'card.put', card: card('c3') },
      { type: 'pr.put', pull: pull(1) },
      { type: 'pr.put', pull: pull(2, { state: 'open', branch: 'v018/timestamps' }) },
      { type: 'pr.put', pull: pull(3, { state: 'open' }) },
      { type: 'set.put', set: set('set-1', 'merging', ['acme/web#2', 'acme/web#1']) },
      { type: 'set.put', set: set('set-2', 'assembling', ['acme/web#2', 'acme/web#3']) },
    ])
    // The train leaves it be, and says why.
    await actions.runTrain('set-1')
    assert.equal(hub.state.pulls.find((p) => p.id === 'acme/web#2')?.state, 'open')
    assert.match(hub.state.changeSets.find((s) => s.id === 'set-1')?.waiting?.[0].why ?? '', /its card was deleted/)
    await actions.finishStuckSets()
    const one = hub.state.changeSets.find((s) => s.id === 'set-1')!
    assert.deepEqual([one.state, one.prIds], ['merged', ['acme/web#1']])
    assert.deepEqual(hub.state.changeSets.find((s) => s.id === 'set-2')?.prIds, ['acme/web#3'])
  })

  it('makes a card with a pull request in each of two repos live only when the second merges', async () => {
    const { hub, actions } = await hubWith([
      { type: 'card.put', card: card('c1', { sharedTree: true }) },
      { type: 'pr.put', pull: pull(1, { state: 'open', cardId: 'c1', checks: [{ name: 'ci', state: 'passed' }] }) },
      { type: 'pr.put', pull: { ...pull(2, { state: 'open', cardId: 'c1', checks: [{ name: 'ci', state: 'passed' }] }), id: 'acme/api#2', repo: 'acme/api' } },
      { type: 'pr.put', pull: pull(3, { state: 'closed', cardId: 'c1' }) },
      { type: 'set.put', set: set('set-1', 'merging', ['acme/web#1']) },
    ])
    assert.equal(allMergedWith(hub.state, 'c1', 'acme/web#1'), false)
    await actions.runTrain('set-1')
    const c1 = () => hub.state.cards.find((c) => c.id === 'c1')!
    assert.equal(c1().stage, 'review')
    assert.match(c1().activity.at(-1)?.text ?? '', /its other pull requests are still open/)
    // The second, in a set of its own: now every one that wasn't closed has merged.
    await hub.record(you, { type: 'set.put', set: set('set-2', 'merging', ['acme/api#2']) })
    await actions.runTrain('set-2')
    assert.equal(c1().stage, 'live')
  })

  it('after a restart, a train cut off sees what merged meanwhile', async () => {
    const { hub, actions } = await hubWith([
      { type: 'card.put', card: card('c1', { stage: 'live' }) },
      { type: 'pr.put', pull: pull(1) },
      { type: 'set.put', set: set('set-1', 'merging', ['acme/web#1']) },
    ])
    await actions.resumeTrains()
    assert.equal(hub.state.changeSets[0].state, 'merged')
  })
})

describe('an agent’s branch', () => {
  function fakeGitHub(answers: Record<string, number | 'built-on'>) {
    const deleted: string[] = []
    const asked: string[] = []
    return {
      deleted,
      asked,
      github: {
        builtOn: async (_repo: string, branch: string) => answers[branch] === 'built-on',
        deleteBranch: async (_repo: string, branch: string) => {
          asked.push(branch)
          const status = answers[branch]
          if (typeof status === 'number') throw new GitHubError(status, `GitHub answered ${status}`)
          deleted.push(branch)
        },
      },
    }
  }

  it('is deleted once its pull request merges, or kept as deleted when GitHub has done it already', async () => {
    const fake = fakeGitHub({ 'binders/c2': 422, 'binders/c3': 403, 'binders/c6': 'built-on' })
    const { hub, actions } = await hubWith([
      { type: 'pr.put', pull: pull(1) },
      { type: 'pr.put', pull: pull(2) },
      { type: 'pr.put', pull: pull(3) },
      { type: 'pr.put', pull: pull(4, { branch: 'feature/by-hand' }) },
      { type: 'pr.put', pull: pull(5, { state: 'open' }) },
      { type: 'pr.put', pull: pull(6) },
      { type: 'pr.put', pull: pull(7, { state: 'closed' }) },
    ], fake.github)
    assert.equal(await actions.deleteMergedBranches(), 2)
    assert.deepEqual(fake.deleted, ['binders/c1'])
    const gone = (n: number) => hub.state.pulls.find((p) => p.number === n)?.branchDeleted
    assert.equal(gone(1), true)
    assert.equal(gone(2), true)
    // Not allowed: kept, and not asked again. Another open pull request built on it: kept. Not an agent's, still open,
    // or closed without merging: left alone.
    assert.deepEqual([gone(3), gone(4), gone(5), gone(6), gone(7)], [undefined, undefined, undefined, undefined, undefined])
    assert.equal(await actions.deleteMergedBranches(), 0)
    assert.deepEqual(fake.asked, ['binders/c1', 'binders/c2', 'binders/c3'])
  })

  it('a few at a time', async () => {
    const fake = fakeGitHub({})
    const { actions } = await hubWith([1, 2, 3, 4, 5, 6, 7].map((n) => ({ type: 'pr.put' as const, pull: pull(n) })), fake.github)
    assert.equal(await actions.deleteMergedBranches(), 5)
    assert.equal(await actions.deleteMergedBranches(), 2)
  })
})

describe('a person’s MCP, tidying', () => {
  async function connect() {
    const text = '# Plan\nShip the flags.\nWrite the docs.\n'
    const { hub, actions } = await hubWith([
      { type: 'note.put', note: note('n2', 'Plan', { text }) },
      { type: 'proposal.put', proposal: proposal('p1', { noteId: 'n2', quote: 'Ship the flags.', since: days(1) }) },
      { type: 'proposal.put', proposal: proposal('p2', { noteId: 'n2', quote: 'Write the docs.', since: days(1) }) },
      { type: 'proposal.put', proposal: proposal('p3', { noteId: 'n1', since: days(1) }) },
      { type: 'card.put', card: card('c1', { stage: 'proposed' }) },
      { type: 'card.put', card: card('c2', { stage: 'working', agentId: 'a1' }) },
    ])
    const place: PersonPlace = { id: 'acme', name: 'Acme', role: 'owner', hub, actions }
    const server = personServer([place], { login: 'cy', name: 'Cy' }, { settings: {} as BrainSettingsStore, url: (space, kind, id) => `http://hub.test/${space}/${kind}/${id}` })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(far)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(near)
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { text: result.content[0].text, error: !!result.isError }
    }
    return { hub, call, close: () => client.close() }
  }

  it('shows a note’s waiting proposals, and dismisses some or all of them', async () => {
    const { hub, call, close } = await connect()
    const read = JSON.parse((await call('get_note', { id: 'n2' })).text)
    assert.deepEqual(read.proposed_work.map((p: { id: string }) => p.id), ['p1', 'p2'])
    assert.equal(JSON.parse((await call('dismiss_proposals', { note: 'n2', ids: ['p2'] })).text).dismissed, 1)
    assert.equal(JSON.parse((await call('dismiss_proposals', { note: 'n2' })).text).dismissed, 1)
    assert.deepEqual(hub.state.proposals.map((p) => p.state), ['dismissed', 'dismissed', 'new'])
    await close()
  })

  it('makes a card held in Proposed, and splits it into a shared tree', async () => {
    const { hub, call, close } = await connect()
    const made = JSON.parse((await call('create_task', { binder: 'b1', title: 'Principles over MCP', held: true })).text)
    const card = hub.state.cards.find((c) => c.title === 'Principles over MCP')!
    assert.equal(card.stage, 'proposed')
    assert.ok(made)
    const split = JSON.parse((await call('split_task', { id: card.id, shared_tree: true, parts: [{ title: 'Read' }, { title: 'Write' }] })).text)
    assert.equal(split.shared_tree, true)
    assert.deepEqual(split.parts.map((p: { title: string }) => p.title), ['Read', 'Write'])
    const parent = hub.state.cards.find((c) => c.id === card.id)!
    assert.deepEqual([parent.stage, parent.sharedTree], ['ready', true])
    assert.equal(hub.state.cards.filter((c) => c.parent === card.id && c.stage === 'ready').length, 2)
    const again = await call('split_task', { id: card.id, parts: [{ title: 'A' }, { title: 'B' }] })
    assert.equal(again.error, true)
    assert.match(again.text, /parts already/)
    await close()
  })

  it('deletes a card to the trash, but not one being worked on', async () => {
    const { hub, call, close } = await connect()
    assert.match((await call('delete_task', { id: 'c1' })).text, /Deleted “Card c1” to the trash/)
    assert.equal(hub.state.cards.some((c) => c.id === 'c1'), false)
    assert.equal(hub.state.trashedCards?.[0].card.id, 'c1')
    assert.equal(hub.state.trashedCards?.[0].by, 'cy')
    const refused = await call('delete_task', { id: 'c2' })
    assert.equal(refused.error, true)
    assert.match(refused.text, /stop it first/)
    await close()
  })
})
