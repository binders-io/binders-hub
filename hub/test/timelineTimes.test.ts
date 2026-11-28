import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { Change } from '../../shared/state.ts'
import { defaultRunner, type Agent, type Card } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { checkOf } from '../src/github.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { Webhooks } from '../src/webhooks.ts'

// The times a timeline needs, which the hub keeps as things happen: when checks start and finish, when a pull request
// was opened and last pushed to, and when a change set went for review, was approved and merged.

const at = '2026-11-28T09:00:00.000Z'
const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: ['b1'], skills: [], createdAt: at, runner: { ...defaultRunner } }
const card = (id: string, fields: Partial<Card> = {}): Change => ({ type: 'card.put', card: { id, binderId: 'b1', title: id, brief: '', doneWhen: '', size: 'M', stage: 'review', createdAt: at, createdBy: 'you', updatedAt: at, waitsFor: [], activity: [], agentId: 'a1', ...fields } })

describe('the times a timeline needs', () => {
  it('keeps when a check started and finished, as GitHub says', () => {
    assert.deepEqual(checkOf({ name: 'test', status: 'completed', conclusion: 'success', started_at: '2026-11-28T10:00:00Z', completed_at: '2026-11-28T10:04:00Z', html_url: 'u' }), { name: 'test', state: 'passed', seconds: 240, url: 'u', startedAt: '2026-11-28T10:00:00Z', completedAt: '2026-11-28T10:04:00Z' })
    assert.deepEqual(checkOf({ name: 'lint', status: 'in_progress', conclusion: null, started_at: '2026-11-28T10:00:00Z' }), { name: 'lint', state: 'running', seconds: undefined, url: undefined, startedAt: '2026-11-28T10:00:00Z' })
  })

  it('keeps when a pull request was opened and when its head last moved', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server', repo: 'acme/web' } }, { type: 'agent.put', agent }, card('c1', { stage: 'working' })])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const webhooks = new Webhooks(hub, actions)
    const event = (action: string, sha: string) => webhooks.handle('pull_request', { action, pull_request: { number: 7, title: 'Fix', body: 'binders-card: c1', state: 'open', html_url: 'https://github.test/acme/web/pull/7', head: { ref: 'binders/c1', sha }, created_at: '2026-11-28T10:00:00Z' }, repository: { full_name: 'acme/web' } })
    await event('opened', 'aaa')
    const opened = hub.state.pulls.find((p) => p.id === 'acme/web#7')!
    assert.equal(opened.openedAt, '2026-11-28T10:00:00Z')
    assert.equal(opened.headAt, '2026-11-28T10:00:00Z')
    await event('synchronize', 'aaa')
    assert.equal(hub.state.pulls.find((p) => p.id === 'acme/web#7')!.headAt, '2026-11-28T10:00:00Z', 'the same head: unchanged')
    await event('synchronize', 'bbb')
    const pushed = hub.state.pulls.find((p) => p.id === 'acme/web#7')!
    assert.notEqual(pushed.headAt, '2026-11-28T10:00:00Z')
    assert.equal(pushed.openedAt, '2026-11-28T10:00:00Z')
  })

  it('keeps when a change set went for review, was approved and merged', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([
      { type: 'binder.put', binder: { id: 'b1', name: 'Server', repo: 'acme/web' } }, { type: 'agent.put', agent }, card('c1'),
      { type: 'pr.put', pull: { id: 'acme/web#7', repo: 'acme/web', number: 7, title: 'Fix', branch: 'binders/c1', url: '', state: 'open', cardId: 'c1', checks: [{ name: 'test', state: 'passed' }], files: [] } },
      { type: 'set.put', set: { id: 'set-1', binderId: 'b1', number: 1, title: 'Fix', summary: '', state: 'assembling', prIds: ['acme/web#7'], noteIds: [] } },
    ])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const set = () => hub.state.changeSets.find((s) => s.id === 'set-1')!
    await actions.sendForReview('you', 'set-1')
    assert.ok(set().reviewAt)
    await actions.approveSet('you', 'set-1')
    assert.ok(set().approvedAt)
    for (let i = 0; i < 100 && set().state !== 'merged'; i++) await new Promise((done) => setTimeout(done, 20))
    assert.equal(set().state, 'merged')
    assert.ok(set().mergedAt && set().mergedAt! >= set().approvedAt!)
  })
})
