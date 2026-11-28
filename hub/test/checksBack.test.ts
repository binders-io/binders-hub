import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { meantBase, resumeFor, type Agent, type Card, type Check, type PullRequest } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { Scheduler } from '../src/scheduler.ts'
import { seed } from './helpers.ts'

// A card in review whose pull request's checks failed goes back to the agent that wrote it, which carries on with it:
// once for each commit, when its checks have all finished, three times at most. One no agent holds is said so.

const at = '2026-11-20T12:00:00.000Z'
const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: at }
const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, binderId: 'b1', title: `Card ${id}`, brief: '', doneWhen: '', size: 'M', stage: 'review', createdAt: at, createdBy: 'you', updatedAt: at, waitsFor: [], activity: [{ at, by: 'a1', kind: 'completed', text: 'Done.' }], ...extra })
const pull = (number: number, cardId: string, checks: Check[], head = 'aaa'): PullRequest => ({ id: `acme/web#${number}`, repo: 'acme/web', number, title: 'Work', branch: `binders/${cardId}`, url: `https://github.test/acme/web/pull/${number}`, state: 'open', cardId, agentId: 'a1', checks, files: [], head })
const failed = (name: string): Check => ({ name, state: 'failed', url: `https://github.test/runs/${name}` })
const passed = (name: string): Check => ({ name, state: 'passed' })

async function setUp(cards: Card[], pulls: PullRequest[]) {
  const hub = new Hub(new MemoryLog())
  await hub.start([...seed(), { type: 'agent.put', agent }, ...cards.map((c) => ({ type: 'card.put' as const, card: c })), ...pulls.map((p) => ({ type: 'pr.put' as const, pull: p }))])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  return { hub, actions, of: (id: string) => hub.state.cards.find((c) => c.id === id)! }
}

describe('a card whose checks failed', () => {
  it('goes back to its agent once its checks have finished, saying which failed and where, and its runner carries on', async () => {
    const { hub, actions, of } = await setUp([card('c1', { agentId: 'a1' })], [pull(5, 'c1', [failed('build'), { name: 'lint', state: 'running' }])])
    // Still running: it waits, so the agent hears every failure at once.
    await actions.sendBackFailedChecks()
    assert.equal(of('c1').stage, 'review')
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'acme/web#5', fields: { checks: [failed('build'), failed('lint')] } })
    // From the scheduler's look, as it happens on the hub.
    await new Scheduler(hub, actions, { now: () => new Date(Date.parse(at) + 60_000) }).tick()
    const back = of('c1')
    assert.deepEqual([back.stage, back.agentId], ['working', 'a1'])
    const said = back.activity.at(-1)!
    assert.deepEqual([said.by, said.kind, said.resume], ['hub', 'comment', true])
    assert.match(said.text, /^web#5’s checks failed: build \(https:\/\/github\.test\/runs\/build\), lint \(https:\/\/github\.test\/runs\/lint\)\. Find out why, fix it, and push to the same branch/)
    assert.equal(resumeFor(hub.state, agent)?.id, 'c1', 'its runner carries on with it')
    // The same commit isn't sent back twice.
    await hub.record({ kind: 'hub' }, { type: 'card.update', id: 'c1', fields: { stage: 'review' } })
    await actions.sendBackFailedChecks()
    assert.equal(of('c1').stage, 'review')
  })

  it('goes back again for each new commit that fails, three times, then stays in review for a person', async () => {
    const { hub, actions, of } = await setUp([card('c2', { agentId: 'a1' })], [pull(6, 'c2', [passed('lint'), failed('test')], 'h1')])
    for (const head of ['h1', 'h2', 'h3']) {
      await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'acme/web#6', fields: { head } })
      await actions.sendBackFailedChecks()
      assert.equal(of('c2').stage, 'working', head)
      await hub.record({ kind: 'hub' }, { type: 'card.update', id: 'c2', fields: { stage: 'review' } })
    }
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'acme/web#6', fields: { head: 'h4' } })
    await actions.sendBackFailedChecks()
    assert.equal(of('c2').stage, 'review')
    assert.match(of('c2').activity.at(-1)!.text, /checks failed: test \(.*\)\. They failed after 3 goes, so it stays in review for a person to look at\./)
    assert.equal(of('c2').activity.at(-1)!.resume, undefined)
  })

  it('is said on a card no agent holds, once, and left where it is', async () => {
    const { actions, of } = await setUp([card('c3')], [pull(7, 'c3', [failed('build')])])
    await actions.sendBackFailedChecks()
    await actions.sendBackFailedChecks()
    assert.equal(of('c3').stage, 'review')
    const notes = of('c3').activity.filter((a) => a.by === 'hub')
    assert.equal(notes.length, 1)
    assert.match(notes[0].text, /No agent holds this card to send it back to/)
  })

  it('leaves a card whose checks passed, or that isn’t in review', async () => {
    const { actions, of } = await setUp([card('c4', { agentId: 'a1' }), card('c5', { agentId: 'a1', stage: 'live' })], [pull(8, 'c4', [passed('build')]), pull(9, 'c5', [failed('build')])])
    await actions.sendBackFailedChecks()
    assert.deepEqual([of('c4').stage, of('c5').stage], ['review', 'live'])
  })
})

describe('the branch a card’s work was meant for', () => {
  it('is its own target, or its parent’s, so the train leaves a pull request to a release branch there', () => {
    const state = { cards: [card('p', { base: 'v0.19' }), card('part', { parent: 'p' }), card('own', { base: 'v1.2', parent: 'p' }), card('plain')] }
    assert.deepEqual(['p', 'part', 'own', 'plain', 'gone'].map((id) => meantBase(state, id)), ['v0.19', 'v0.19', 'v1.2', undefined, undefined])
  })
})
