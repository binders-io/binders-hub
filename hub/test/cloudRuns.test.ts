import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { checkedCloud, defaultRunner, type Agent, type CloudSettings } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { Backends, CloudRuns, type RunBackend, type RunLaunch } from '../src/cloud/runs.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'
import { Sealer } from '../src/secrets.ts'

// Cloud runs: the hub starts a machine for each job of an agent set to work in the cloud, with a token for that job
// alone, and ends the run with its machine.

const at = new Date().toISOString()
const agentWith = (cloud: CloudSettings): Agent => ({ id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: ['b1'], skills: [], createdAt: at, runner: { ...defaultRunner }, cloud })

/** A backend that starts nothing: it keeps what it was asked, and its machines are there until a test ends them. */
class FakeBackend implements RunBackend {
  readonly kind: RunBackend['kind']
  launches: RunLaunch[] = []
  stopped: string[] = []
  alive_ = new Set<string>()
  failing?: string
  isReady = true
  readonly id: string
  readonly label: string
  binders?: string[]
  constructor(id = 'fake', label = 'A stand-in', kind: RunBackend['kind'] = 'fake') {
    this.id = id
    this.label = label
    this.kind = kind
  }
  allows(binder: string) {
    return !this.binders || this.binders.includes(binder)
  }
  ready() {
    return this.isReady
  }
  async start(launch: RunLaunch) {
    if (this.failing) throw new Error(this.failing)
    this.launches.push(launch)
    this.alive_.add(launch.id)
    return { ref: launch.id }
  }
  async stop(ref: string) {
    this.stopped.push(ref)
    this.alive_.delete(ref)
  }
  async alive(ref: string) {
    return this.alive_.has(ref)
  }
}

async function setUp(cloud: CloudSettings, cards = 1) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent: agentWith(cloud) }])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  const made = []
  for (let i = 0; i < cards; i++) made.push(await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: `Card ${i + 1}`, meantFor: 'a1' }))
  const backend = new FakeBackend()
  const backends = new Backends()
  backends.add(backend)
  let clock = Date.now()
  const runs = new CloudRuns({ hub, kv: new MemoryKV(), auth, space: 'acme', backends, hubUrl: 'http://hub.test', barred: (id) => actions.barred(id), release: (agentId, cardId, why) => actions.releaseUnheard(agentId, cardId, why), everyMs: 3_600_000, now: () => clock })
  const later = (minutes: number) => { clock += minutes * 60_000 }
  return { hub, auth, actions, backend, backends, runs, cards: made, later }
}

/** The MCP tools a run's machine reaches with its token, as the hub serves them to it. */
async function machine(hub: Hub, actions: Actions, auth: Auth, token: string) {
  const known = await auth.agentFor(token)
  assert.ok(known?.run, 'its token is a run’s')
  const client = new Client({ name: 'run', version: '1' })
  const [ours, theirs] = InMemoryTransport.createLinkedPair()
  await Promise.all([mcpServer(hub, actions, known.id, undefined, undefined, known.run).connect(theirs), client.connect(ours)])
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
    return { text: result.content[0].text, error: !!result.isError }
  }
  return { call, close: () => client.close() }
}

describe('cloud runs', () => {
  it('start a machine for the agent’s next job, with a token for that job alone, and end with it', async () => {
    const { hub, auth, actions, backend, runs, cards } = await setUp({ on: true, most: 1 }, 2)
    await runs.start()
    try {
      assert.equal(backend.launches.length, 1, 'one machine, as it may have one at a time')
      const launch = backend.launches[0]
      assert.equal(launch.env.BINDERS_URL, 'http://hub.test')
      assert.match(launch.env.BINDERS_TOKEN, /^bnr_/)
      assert.equal(launch.size, 'medium')
      assert.equal(launch.minutes, defaultRunner.timeoutMinutes + 10, 'its card’s time limit, and ten to set up')
      assert.deepEqual(hub.presence().a1.runs?.map((r) => [r.job, r.state, r.backend]), [[cards[0].id, 'booting', 'fake']])
      // The machine asks for its job: it gets that card, and only that card is its to take.
      const box = await machine(hub, actions, auth, launch.env.BINDERS_TOKEN)
      try {
        const offered = await box.call('wait_for_work', { timeout_seconds: 0 })
        assert.equal(JSON.parse(offered.text).id, cards[0].id)
        assert.equal((await box.call('claim_task', { id: cards[1].id })).error, true, 'another card isn’t its')
        assert.equal((await box.call('claim_task', { id: cards[0].id })).error, false)
        assert.equal(hub.state.cards.find((c) => c.id === cards[0].id)?.agentId, 'a1')
        // Taken, its job isn't offered again: the machine has nothing more to wait for.
        assert.equal((await box.call('wait_for_work', { timeout_seconds: 0 })).text, 'nothing yet')
        // What it says of itself leaves the agent's own runner as it was.
        await box.call('update_profile', { runs_on: 'somewhere in the cloud' })
        assert.equal(hub.state.agents[0].runsOn, undefined)
      } finally {
        await box.close()
      }
      runs.booted(launch.id)
      assert.equal(hub.presence().a1.runs?.[0].state, 'running')
      await actions.complete('a1', cards[0].id, 'Done')
      await runs.finished(launch.id, false)
      await runs.tick()
      assert.equal(await auth.agentFor(launch.env.BINDERS_TOKEN), undefined, 'its token ended with it')
      // Its place went to the next card at once.
      assert.equal(backend.launches.length, 2)
      assert.equal(backend.launches[1].env.BINDERS_RUN !== launch.id, true)
      assert.deepEqual(hub.presence().a1.runs?.map((r) => r.job), [cards[1].id])
    } finally {
      await runs.stop()
    }
  })

  it('run no more machines at once than the agent may have', async () => {
    const { backend, runs } = await setUp({ on: true, most: 2 }, 5)
    await runs.start()
    try {
      assert.equal(backend.launches.length, 2)
      await runs.tick()
      assert.equal(backend.launches.length, 2, 'not more on another look')
    } finally {
      await runs.stop()
    }
  })

  it('put back a card its machine left working, and wait a while before starting another machine for it', async () => {
    const { hub, auth, actions, backend, runs, cards, later } = await setUp({ on: true, most: 1 }, 1)
    await runs.start()
    try {
      const launch = backend.launches[0]
      const box = await machine(hub, actions, auth, launch.env.BINDERS_TOKEN)
      await box.call('claim_task', { id: cards[0].id })
      await box.close()
      runs.booted(launch.id)
      // The machine goes, its card still working.
      backend.alive_.delete(launch.id)
      await runs.tick()
      const card = hub.state.cards.find((c) => c.id === cards[0].id)!
      assert.equal(card.stage, 'ready')
      assert.equal(card.agentId, undefined)
      assert.match(card.activity.at(-1)?.text ?? '', /Its cloud run ended before its work did/)
      assert.equal(backend.launches.length, 1, 'not again at once')
      later(3)
      await runs.tick()
      assert.equal(backend.launches.length, 2, 'again after a while')
    } finally {
      await runs.stop()
    }
  })

  it('stop a machine whose time is up, and one that never asked for its job', async () => {
    const { backend, runs, later, hub } = await setUp({ on: true, most: 1, minutes: 5 }, 1)
    await runs.start()
    try {
      const first = backend.launches[0]
      later(11)
      await runs.tick()
      assert.deepEqual(backend.stopped, [first.id], 'never booted within ten minutes')
      // The next, once its job's wait is over, boots and runs past its five minutes.
      later(3)
      await runs.tick()
      const second = backend.launches[1]
      assert.ok(second)
      runs.booted(second.id)
      later(6)
      await runs.tick()
      assert.deepEqual(backend.stopped, [first.id, second.id])
      assert.deepEqual(hub.presence().a1?.runs ?? [], [])
    } finally {
      await runs.stop()
    }
  })

  it('leave a job ready when its backend won’t start a machine, and hold it off', async () => {
    const { hub, backend, runs, cards } = await setUp({ on: true, most: 1 }, 1)
    backend.failing = 'quota exceeded'
    await runs.start()
    try {
      assert.equal(backend.launches.length, 0)
      assert.equal(hub.state.cards.find((c) => c.id === cards[0].id)?.stage, 'ready')
      backend.failing = undefined
      await runs.tick()
      assert.equal(backend.launches.length, 0, 'held off for a while')
    } finally {
      await runs.stop()
    }
  })

  it('start nothing for an agent that isn’t set to, or with nowhere to start it', async () => {
    const off = await setUp({ on: false }, 1)
    await off.runs.start()
    assert.equal(off.backend.launches.length, 0)
    await off.runs.stop()
    const nowhere = await setUp({ on: true, backend: 'azure:gone' }, 1)
    await nowhere.runs.start()
    assert.equal(nowhere.backend.launches.length, 0, 'the backend it names isn’t there')
    await nowhere.runs.stop()
    const down = await setUp({ on: true }, 1)
    down.backend.isReady = false
    await down.runs.start()
    assert.equal(down.backend.launches.length, 0, 'its backend takes no runs now')
    await down.runs.stop()
  })
})

describe('backends', () => {
  it('give an agent the one it names when it’s ready, else a machine of yours before a cloud, and this hub’s own last', () => {
    const backends = new Backends()
    const local = new FakeBackend('local', 'Here', 'local')
    const azure = new FakeBackend('azure:east', 'Azure', 'azure')
    const host = new FakeBackend('host:m1', 'Studio', 'host')
    host.binders = ['acme']
    for (const b of [local, azure, host]) backends.add(b)
    assert.equal(backends.pick(undefined, 'other')?.id, 'azure:east', 'a host lent to another Binder isn’t this one’s')
    assert.deepEqual(backends.list('other').map((b) => b.id), ['local', 'azure:east'])
    assert.equal(backends.pick(undefined, 'acme')?.id, 'host:m1')
    assert.equal(backends.pick()?.id, 'host:m1')
    assert.equal(backends.pick('azure:east')?.id, 'azure:east')
    host.isReady = false
    assert.equal(backends.pick()?.id, 'azure:east')
    azure.isReady = false
    assert.equal(backends.pick('azure:east'), undefined)
    assert.equal(backends.pick()?.id, 'local')
    assert.deepEqual(backends.list().map((b) => [b.id, b.ready]), [['local', true], ['azure:east', false], ['host:m1', false]])
  })
})

describe('cloud settings', () => {
  it('are kept within bounds, and name only a backend the hub has', () => {
    assert.deepEqual(checkedCloud({ on: true, most: 99, minutes: 1, size: 'large' }, ['local']), { on: true, size: 'large', most: 8, minutes: 5 })
    assert.deepEqual(checkedCloud({ on: true, size: 'huge' as never }, ['local']), { on: true })
    assert.throws(() => checkedCloud({ on: true, backend: 'aws:x' }, ['local']), /There’s no backend aws:x/)
    assert.throws(() => checkedCloud({ on: true }, []), /nowhere to start machines/)
    assert.deepEqual(checkedCloud({ on: false }, []), { on: false })
  })
})

describe('cloud runs on machines that can’t reach the hub', () => {
  it('give the machine a key of its run’s own, open the relay’s channel to it once it has its start, and close it with the run', async () => {
    const { backend, runs, auth, hub } = await setUp({ on: true, most: 1 })
    const kept: Array<{ id: string; channel: () => Promise<unknown> }> = []
    const dropped: string[] = []
    const relays = { keep: (id: string, channel: () => Promise<unknown>) => void kept.push({ id, channel }), drop: (id: string) => void dropped.push(id), has: (id: string) => kept.some((k) => k.id === id) && !dropped.includes(id) }
    ;(runs as unknown as { o: { relays: unknown } }).o.relays = relays
    Object.assign(backend, { reach: 'hub', channel: async (ref: string, key: string) => ({ kind: 'ws', url: `ws://machine.test/${ref}`, headers: { 'x-binders-relay': key } }) })
    await runs.start()
    try {
      assert.equal(backend.launches.length, 1)
      const launch = backend.launches[0]
      assert.match(launch.env.BINDERS_RELAY_KEY ?? '', /^[\w-]{32}$/, 'a key for the relay, its run’s alone')
      assert.deepEqual(kept.map((k) => k.id), [launch.id], 'the channel, once its machine had its start')
      assert.deepEqual(await kept[0].channel(), { kind: 'ws', url: `ws://machine.test/${launch.id}`, headers: { 'x-binders-relay': launch.env.BINDERS_RELAY_KEY } })
      assert.ok(!JSON.stringify(hub.presence()).includes(launch.env.BINDERS_RELAY_KEY!), 'the key isn’t shown with the run')
      backend.alive_.delete(launch.id)
      await runs.tick()
      assert.deepEqual(dropped, [launch.id], 'its channel closed with it')
      assert.equal(await auth.agentFor(launch.env.BINDERS_TOKEN), undefined)
    } finally {
      await runs.stop()
    }
  })

  it('give a machine the address its backend says it reaches the hub at', async () => {
    const { backend, runs } = await setUp({ on: true, most: 1 })
    Object.assign(backend, { hubUrl: 'http://10.100.10.4:4400' })
    await runs.start()
    try {
      assert.equal(backend.launches[0]!.env.BINDERS_URL, 'http://10.100.10.4:4400')
    } finally {
      await runs.stop()
    }
  })

  it('start none when the hub can’t relay for them', async () => {
    const { backend, runs } = await setUp({ on: true, most: 1 })
    Object.assign(backend, { reach: 'hub' })
    await runs.start()
    try {
      assert.equal(backend.launches.length, 0)
    } finally {
      await runs.stop()
    }
  })
})

describe('cloud runs on machines that are removed when their run ends', () => {
  it('remove a run’s machine once it has ended on its own, and when the hub stops it', async () => {
    const { backend, runs } = await setUp({ on: true, most: 1 })
    Object.assign(backend, { cleanup: true })
    await runs.start()
    try {
      const first = backend.launches[0]!
      runs.booted(first.id)
      backend.alive_.delete(first.id)
      await runs.tick()
      await new Promise((done) => setTimeout(done, 10))
      assert.ok(backend.stopped.includes(first.id), 'its machine removed once its run ended')
    } finally {
      await runs.stop()
    }
  })
})
