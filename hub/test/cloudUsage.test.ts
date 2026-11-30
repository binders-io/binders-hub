import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { defaultRunner, type Agent } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { Backends, CloudRuns, monthOf, type RunBackend, type RunLaunch, type RunRecord } from '../src/cloud/runs.ts'
import { CloudStore } from '../src/cloud/store.ts'
import { idleCost, listRates, ratesFor, ratesFrom, runCost } from '../src/cloud/cost.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces, type Space } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'

// What cloud runs did and cost: each run kept when it ends (how long, how it ended, on what), the month's totals by
// cloud, agent and Binder, what's running now, and each cloud's prices, its own where an admin gave them.

/** A backend that starts nothing, with the size a run gets there and its prices. */
class Pricey implements RunBackend {
  readonly id = 'azure:jobs'
  readonly kind = 'azure' as const
  readonly label = 'Azure Container Apps Jobs (jobs)'
  readonly pricing = 'azure-jobs' as const
  alive_ = new Set<string>()
  launches: RunLaunch[] = []
  ready() {
    return true
  }
  resources() {
    return { cpus: 2, memoryGb: 4 }
  }
  async start(launch: RunLaunch) {
    this.launches.push(launch)
    this.alive_.add(launch.id)
    return { ref: launch.id }
  }
  async stop(ref: string) {
    this.alive_.delete(ref)
  }
  async alive(ref: string) {
    return this.alive_.has(ref)
  }
}

describe('a cloud run, once it’s over', () => {
  it('is kept with how long it ran, how it ended, and what it ran on, in its Binder’s month', async () => {
    const kv = new MemoryKV()
    const sealer = new Sealer('test-secret')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const hub = new Hub(new MemoryLog())
    const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: ['b1'], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner }, cloud: { on: true, most: 1 } }
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const cards = [await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'First', meantFor: 'a1' }), await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Second', meantFor: 'a1' })]
    const backend = new Pricey()
    const backends = new Backends()
    backends.add(backend)
    const historyKv = new MemoryKV()
    let clock = Date.parse('2026-11-20T10:00:00Z')
    const runs = new CloudRuns({ hub, kv: new MemoryKV(), historyKv, auth, space: 'acme', backends, hubUrl: 'http://hub.test', release: async () => undefined, everyMs: 3_600_000, now: () => clock })
    await runs.start()
    try {
      const first = backend.launches[0]!
      clock += 60_000
      runs.booted(first.id)
      clock += 29 * 60_000
      await runs.finished(first.id, false)
      // The next one never boots: the hub stops it after ten minutes.
      await runs.tick()
      clock += 11 * 60_000
      await runs.tick()
      const kept = await runs.history('2026-11', '2026-11')
      assert.deepEqual(kept.map((r) => [r.outcome, r.minutes, !!r.bootedAt, r.cpus, r.memoryGb, r.pricing, r.agentName]), [
        ['done', 30, true, 2, 4, 'azure-jobs', 'Builder'],
        ['stopped', 11, false, 2, 4, 'azure-jobs', 'Builder'],
      ])
      assert.ok(cards.some((c) => c.id === kept[0]!.job))
      assert.match(kept[1]!.why ?? '', /didn’t start within 10 minutes/)
      assert.equal(kept[1]!.id, backend.launches[1]!.id)
      assert.deepEqual(await runs.history('2026-10', '2026-10'), [], 'kept by month')
      assert.ok(await historyKv.get('cloud-run-history:acme:2026-11'), 'in the hub’s own store, by Binder')
    } finally {
      await runs.stop()
    }
  })
})

/** A cloud that refuses every machine it's asked for, as AWS did a policy it wouldn't take. */
class Refusing extends Pricey {
  override readonly id = 'aws:refusing' as never
  asked = 0
  override async start(launch: RunLaunch): Promise<{ ref: string }> {
    this.asked += 1
    void launch
    throw new Error('1 validation error detected: Value null at idlePolicy.suspendedDurationSeconds')
  }
}

describe('a cloud that won’t start machines', () => {
  it('is asked for one a round, left alone for 15 minutes after three refusals in a row, and its refusals cost nothing', async () => {
    const kv = new MemoryKV()
    const sealer = new Sealer('test-secret')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const hub = new Hub(new MemoryLog())
    const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: ['b1'], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner }, cloud: { on: true, most: 4 } }
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    for (const title of ['One', 'Two', 'Three', 'Four', 'Five', 'Six']) await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title, meantFor: 'a1' })
    const backend = new Refusing()
    const backends = new Backends()
    backends.add(backend)
    const historyKv = new MemoryKV()
    let clock = Date.parse('2026-11-30T04:20:00Z')
    const runs = new CloudRuns({ hub, kv: new MemoryKV(), historyKv, auth, space: 'acme', backends, hubUrl: 'http://hub.test', release: async () => undefined, everyMs: 3_600_000, now: () => clock })
    await runs.start()
    try {
      assert.equal(backend.asked, 1, 'one refusal ends the round: not a machine asked for each job in reach')
      await runs.tick()
      await runs.tick()
      assert.equal(backend.asked, 3)
      assert.deepEqual(runs.paused().map((p) => [p.backend, p.until, /validation error/.test(p.why)]), [['aws:refusing', '2026-11-30T04:35:00.000Z', true]])
      await runs.tick()
      clock += 10 * 60_000
      await runs.tick()
      assert.equal(backend.asked, 3, 'left alone while it’s paused')
      clock += 6 * 60_000
      await runs.tick()
      assert.equal(backend.asked, 4, 'asked again after 15 minutes')
      const kept = await runs.history('2026-11', '2026-11')
      assert.deepEqual(kept.map((r) => [r.outcome, r.machine]), [['failed', false], ['failed', false], ['failed', false], ['failed', false]])
      for (const r of kept) assert.equal(runCost(r, listRates['azure-jobs']), 0, 'a refused start costs nothing')
      // Runs kept before machine was: read from why they ended.
      assert.equal(runCost({ cpus: 2, memoryGb: 4, minutes: 0, why: 'AWS Lambda MicroVMs (x) didn’t start its machine: refused' }, { perRunStart: 0.0062 }), 0)
      assert.equal(runCost({ cpus: 2, memoryGb: 4, minutes: 0, why: 'its machine ended before it asked for its job' }, { perRunStart: 0.0062 }), 0.0062, 'a machine that started and ended still had its start')
    } finally {
      runs.stop()
    }
  })
})

describe('what a cloud run costs', () => {
  it('is its cores and memory for its minutes at its cloud’s prices, its own where an admin gave them', () => {
    assert.equal(runCost({ cpus: 2, memoryGb: 4, minutes: 30 }, listRates['azure-jobs']), 0.108)
    assert.equal(runCost({ cpus: 2, memoryGb: 4, minutes: 60 }, listRates.aws), Math.round((0.11756 * 2 + 0.015565 * 4 + 0.0062) * 10_000) / 10_000, 'a MicroVM’s start too')
    assert.equal(runCost({ cpus: 8, memoryGb: 16, minutes: 600 }, listRates.host), 0, 'a machine of yours costs the hub nothing')
    assert.deepEqual(ratesFor('aws', { perCpuHour: 0.1 }), { ...listRates.aws, perCpuHour: 0.1 })
    assert.equal(idleCost(listRates['azure-sessions'], 24), 37.2096, 'a session pool’s ready node, a day')
    assert.deepEqual(ratesFrom({ perCpuHour: '0.05', perGiBHour: '', idlePerHour: 0 }), { perCpuHour: 0.05, idlePerHour: 0 })
    assert.throws(() => ratesFrom({ perCpuHour: -1 }), /from 0 to 100/)
  })
})

describe('cloud runners on the page', () => {
  async function setUp() {
    const kv = new MemoryKV()
    const made = (id: string, name: string, members: { login: string; role: 'owner' | 'member' }[]) => ({ id, name, createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'hub', members })
    await kv.set('spaces', JSON.stringify([made('acme', 'Acme', [{ login: 'ana', role: 'owner' }, { login: 'root', role: 'member' }]), made('side', 'Side', [{ login: 'bo', role: 'owner' }])]))
    const sealer = new Sealer('test-secret')
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const backends = new Backends()
    backends.add(new Pricey())
    const clouds = await new CloudStore({ kv, sealer, backends }).load()
    const make = async (id: string): Promise<Space> => {
      const github = new GitHubConnection(new MemoryKV(), sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, { webhookSecret: `shh-${id}` }, id)
      const hub = new Hub(new MemoryLog())
      await hub.start()
      const actions = new Actions(hub, github)
      // A run going now, in Acme only.
      const cloud = { list: () => (id === 'acme' ? [{ id: 'run-now', agentId: 'a1', agentName: 'Builder', job: 'card-x', title: 'Now', backend: 'azure:jobs', size: 'medium', state: 'running', since: new Date(Date.now() - 30 * 60_000).toISOString(), until: new Date(Date.now() + 60 * 60_000).toISOString() }] : []) }
      return { id, hub, actions, github, webhooks: new Webhooks(hub, actions), cloud: cloud as unknown as Space['cloud'] }
    }
    const spaces = await new Spaces(kv, make).load({ id: 'acme', name: 'Acme', members: [{ login: 'ana', role: 'owner' }, { login: 'root', role: 'member' }] })
    await spaces.start('side')
    const month = monthOf(Date.now())
    const record = (binder: string, id: string, minutes: number, outcome: RunRecord['outcome']): RunRecord => ({ id, binder, agent: 'a1', agentName: 'Builder', job: `card-${id}`, backend: 'azure:jobs', kind: 'azure', pricing: 'azure-jobs', size: 'medium', cpus: 2, memoryGb: 4, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), outcome, minutes })
    await kv.set(`cloud-run-history:acme:${month}`, JSON.stringify([record('acme', 'r1', 30, 'done'), record('acme', 'r2', 60, 'failed')]))
    await kv.set(`cloud-run-history:side:${month}`, JSON.stringify([record('side', 'r3', 120, 'done')]))
    const app = await buildServer(spaces, { auth, backends, clouds }, { publicUrl: 'http://hub.test', admins: ['root'] })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const as = async (login: string, space: string) => {
      const signedIn = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
      const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
      return async (method: string, path: string, body?: unknown) => {
        const response = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': space, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
        const text = await response.text()
        return { status: response.status, body: text ? JSON.parse(text) : undefined }
      }
    }
    return { as, month, close: () => app.close() }
  }

  it('shows a Binder its own month, and the hub’s admins every Binder’s, with what each cost', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana', 'acme')
      const own = await ana('GET', '/api/cloud/usage')
      assert.equal(own.status, 200, JSON.stringify(own.body))
      assert.deepEqual([own.body.totals.runs, own.body.totals.minutes, own.body.totals.failed], [2, 90, 1])
      assert.equal(own.body.totals.cost, Math.round(runCost({ cpus: 2, memoryGb: 4, minutes: 90 }, listRates['azure-jobs']) * 100) / 100)
      assert.deepEqual((await ana('GET', '/api/cloud/usage?all=1')).body.byBinder.map((b: { id: string }) => b.id), ['acme'], 'a member asking for all gets their own')
      const root = await set.as('root', 'acme')
      const every = await root('GET', '/api/cloud/usage?all=1')
      assert.deepEqual(every.body.byBinder.map((b: { name: string; runs: number }) => [b.name, b.runs]), [['Side', 1], ['Acme', 2]])
      assert.deepEqual(every.body.byBackend.map((b: { name: string; runs: number }) => [b.name, b.runs]), [['Azure Container Apps Jobs (jobs)', 3]])
      assert.equal(every.body.recent.length, 3)
      // What's running now: the run in Acme, for how long so far and its cost so far.
      const now = await root('GET', '/api/cloud/now')
      assert.deepEqual(now.body.runs.map((r: { id: string; binderName: string; agentName: string; cpus: number }) => [r.id, r.binderName, r.agentName, r.cpus]), [['run-now', 'Acme', 'Builder', 2]])
      assert.ok(now.body.runs[0].minutes >= 30 && now.body.runs[0].cost > 0)
      assert.deepEqual((await (await set.as('bo', 'side'))('GET', '/api/cloud/now')).body.runs, [], 'a member sees their own Binder’s')
    } finally {
      await set.close()
    }
  })

  it('takes a cloud’s own prices from its admins, and only from them', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana', 'acme')
      const notAdmin = await ana('PATCH', `/api/cloud/clouds/${encodeURIComponent('azure:jobs')}/rates`, { perCpuHour: 1 })
      assert.notEqual(notAdmin.status, 200)
      assert.match(notAdmin.body.error, /Only the hub’s admins/)
      const root = await set.as('root', 'acme')
      const refused = await root('PATCH', `/api/cloud/clouds/${encodeURIComponent('azure:jobs')}/rates`, { perCpuHour: 1 })
      assert.match(refused.body.error, /list prices/, 'a cloud the store doesn’t keep is at the list prices')
    } finally {
      await set.close()
    }
  })
})
