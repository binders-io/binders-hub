import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { defaultRunner, type Agent } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer, notForRuns } from '../src/mcp.ts'
import { Sealer } from '../src/secrets.ts'
import { jobKey, nextJob } from '../src/work/jobs.ts'

// A cloud run is a machine the hub starts for one job of an agent's: its token is its own, beside the agent's, and
// reaches only what that one job needs.

const at = new Date().toISOString()
const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: ['b1'], skills: [], createdAt: at, runner: { ...defaultRunner } }

function auth() {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  return new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
}

describe('a cloud run’s token', () => {
  it('works beside the agent’s own token and its other runs’, says its run and job, and stops when the run ends', async () => {
    const tokens = auth()
    const own = await tokens.issueAgentToken('a1', 'acme')
    const first = await tokens.issueRunToken('a1', 'acme', 'run-1', 'card-1', 3600)
    const second = await tokens.issueRunToken('a1', 'acme', 'run-2', 'debrief:card-2', 3600)
    assert.match(first, /^bnr_/)
    assert.deepEqual(await tokens.agentFor(own), { id: 'a1', space: 'acme' })
    assert.deepEqual(await tokens.agentFor(first), { id: 'a1', space: 'acme', run: { id: 'run-1', job: 'card-1' } })
    assert.deepEqual(await tokens.agentFor(second), { id: 'a1', space: 'acme', run: { id: 'run-2', job: 'debrief:card-2' } })
    await tokens.revokeRun('run-1')
    assert.equal(await tokens.agentFor(first), undefined)
    assert.deepEqual(await tokens.agentFor(second), { id: 'a1', space: 'acme', run: { id: 'run-2', job: 'debrief:card-2' } })
    assert.deepEqual(await tokens.agentFor(own), { id: 'a1', space: 'acme' }, 'the agent’s own token is untouched')
    // A run given a new token: the old one stops.
    const again = await tokens.issueRunToken('a1', 'acme', 'run-2', 'debrief:card-2', 3600)
    assert.equal(await tokens.agentFor(second), undefined)
    assert.ok(await tokens.agentFor(again))
    assert.equal(await tokens.agentFor('bnr_made-up'), undefined)
  })

  it('reaches its own job’s tools and nothing that hands out or makes work', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const mine = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Mine', meantFor: 'a1' })
    const other = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Another', meantFor: 'a1' })
    await actions.claim('a1', mine.id)
    await actions.claim('a1', other.id)
    const client = new Client({ name: 'run', version: '1' })
    const [ours, theirs] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer(hub, actions, 'a1', { issueToken: async () => 'unused', publicUrl: 'http://hub.test' }, undefined, { id: 'run-1', job: mine.id }).connect(theirs), client.connect(ours)])
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { text: result.content[0].text, error: !!result.isError }
    }
    try {
      const names = (await client.listTools()).tools.map((t) => t.name)
      for (const name of notForRuns) assert.equal(names.includes(name), false, `${name} isn’t a run’s`)
      assert.ok(names.includes('complete_task') && names.includes('get_task') && names.includes('sync_shared_tree'))
      assert.equal((await call('report_progress', { id: mine.id, doing: 'Building' })).error, false)
      const refused = await call('report_progress', { id: other.id, doing: 'Sneaking' })
      assert.equal(refused.error, true)
      assert.match(refused.text, new RegExp(`This machine is for ${mine.id}, not ${other.id}`))
      // Reading another card is fine: only changing it is the job's alone.
      assert.equal((await call('get_task', { id: other.id })).error, false)
    } finally {
      await client.close()
    }
  })
})

describe('what an agent does next', () => {
  it('is picked the same way for a runner and the hub, and goes by the key a runner’s busy list uses', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const card = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Next', meantFor: 'a1' })
    const found = nextJob(hub.state, agent, {})
    assert.ok(found && 'card' in found && found.card.id === card.id)
    assert.equal(jobKey(found!), card.id)
    assert.equal(nextJob(hub.state, agent, { busy: [card.id] }), undefined)
    assert.equal(nextJob(hub.state, agent, {}, [card.id]), undefined, 'one it was turned away from')
    assert.equal(nextJob(hub.state, agent, { cards: false }), undefined)
  })
})

describe('an agent’s cloud runs, live', () => {
  it('show with its presence, even before it was heard from, and go when it has none', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([])
    const heard: number[] = []
    hub.on('presence', () => heard.push(1))
    const run = { id: 'run-1', job: 'card-1', title: 'Fix the login', state: 'running' as const, backend: 'host', size: '4cpu-8g', since: at }
    hub.setRuns('a1', [run])
    assert.deepEqual(hub.presence().a1.runs, [run])
    assert.equal(hub.presence().a1.listening, false)
    hub.setRuns('a1', [])
    assert.equal(hub.presence().a1, undefined)
    hub.setRuns('a1', [])
    assert.equal(heard.length, 2, 'no news, no word')
  })
})
