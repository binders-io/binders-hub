import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'
import { AgentAsks } from '../src/brain/agentAsks.ts'
import { AgentModel } from '../src/brain/agentModel.ts'
import { defaultRunner, type Agent } from '../../shared/work.ts'

// A person's own agent answering their Brain: the question waits in the hub's memory for that agent's runner, which
// takes it with wait_for_work and answers with ask_reply. Nothing of it reaches the Binder's log or state.

const at = new Date().toISOString()
const agent = (id: string, owner: string): Agent => ({ id, name: `Agent ${id}`, provider: 'other', owner, repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner } })

describe('questions put to an agent', () => {
  it('waits for the agent’s runner, and gives back its answer', async () => {
    const asks = new AgentAsks()
    const answer = asks.ask('a1', 'rules', 'What’s waiting?')
    const taken = asks.next('a1')
    assert.deepEqual([taken?.system, taken?.prompt], ['rules', 'What’s waiting?'])
    // Taken once: a second runner of the same agent isn't given it too.
    assert.equal(asks.next('a1'), undefined)
    assert.equal(asks.reply('a1', taken!.id, 'Two cards [1].'), true)
    assert.equal(await answer, 'Two cards [1].')
    // Answered, it's gone: a late second answer finds nothing.
    assert.equal(asks.reply('a1', taken!.id, 'again'), false)
  })

  it('is only ever handed to the agent it was asked of, and only that agent may answer it', async () => {
    const asks = new AgentAsks()
    const answer = asks.ask('a1', 'rules', 'Mine alone')
    assert.equal(asks.next('a2'), undefined)
    const taken = asks.next('a1')!
    assert.equal(asks.reply('a2', taken.id, 'Not yours to answer'), false)
    asks.reply('a1', taken.id, 'Yours.')
    assert.equal(await answer, 'Yours.')
  })

  it('says in words when no runner picks it up, when one takes it and goes quiet, and when the agent has no answer', async () => {
    const asks = new AgentAsks()
    await assert.rejects(asks.ask('a1', 'r', 'q', 20), /didn’t pick the question up/)
    const slow = asks.ask('a1', 'r', 'q', 30)
    asks.next('a1')
    await assert.rejects(slow, /didn’t answer in time/)
    const none = asks.ask('a1', 'r', 'q')
    asks.reply('a1', asks.next('a1')!.id, undefined, 'it took too long')
    await assert.rejects(none, /couldn’t answer: it took too long/)
  })

  it('knows an agent answers once a runner of its has said so, and wakes one that’s waiting', async () => {
    const asks = new AgentAsks()
    assert.equal(asks.answers('a1'), false)
    asks.seen('a1')
    assert.equal(asks.answers('a1'), true)
    let woken = 0
    const off = asks.onAsk('a1', () => { woken++ })
    void asks.ask('a1', 'r', 'q', 20).catch(() => {})
    void asks.ask('a2', 'r', 'q', 20).catch(() => {})
    assert.equal(woken, 1)
    off()
    void asks.ask('a1', 'r', 'q', 20).catch(() => {})
    assert.equal(woken, 1)
  })

  it('answers as a Brain model: the passages numbered, the answer read with its citations', async () => {
    const asks = new AgentAsks()
    const model = new AgentModel(asks, { id: 'a1', name: 'Claude Code on my Mac' })
    assert.equal(model.label, 'Claude Code on my Mac')
    const answer = model.answer('What’s the price?', [{ title: 'Pricing', text: 'Annual is two months free.' } as never], 'Be kind.')
    const taken = asks.next('a1')!
    assert.match(taken.system, /Cite the documents/)
    assert.match(taken.system, /Be kind\./)
    assert.match(taken.prompt, /^<documents>\n\[1\] Pricing\nAnnual is two months free\.\n<\/documents>\n\nWhat’s the price\?$/)
    asks.reply('a1', taken.id, 'Two months free [1].')
    const got = await answer
    assert.equal(got.text, 'Two months free.')
    assert.deepEqual(got.parts.flatMap((p) => p.sources), [0])
    // It answers questions and nothing else: the hub's own model keeps the rest.
    await assert.rejects(model.summarize(), /doesn’t sum up/)
  })
})

describe('an agent’s runner and its owner’s questions', () => {
  async function setUp() {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: agent('a1', 'you') }, { type: 'agent.put', agent: agent('a2', 'priya') }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const connect = async (id: string) => {
      const [near, far] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: id, version: '1' })
      await Promise.all([mcpServer(hub, actions, id).connect(far), client.connect(near)])
      return async (name: string, args: Record<string, unknown>) => {
        const result = await client.callTool({ name, arguments: args }) as { content: { text: string }[]; isError?: boolean }
        return { text: result.content[0].text, error: !!result.isError }
      }
    }
    return { hub, call: await connect('a1'), other: await connect('a2') }
  }

  it('gets a question waiting for it at once, and its answer goes back to who asked', async () => {
    const { hub, call } = await setUp()
    // Everything the Binder's log takes while it's asked and answered: what everyone in the Binder is sent.
    const logged: unknown[] = []
    hub.on('entries', (entries) => logged.push(...entries.map((entry) => entry.change)))
    const answer = hub.asks.ask('a1', 'Go by these alone.', 'What’s next?')
    const got = JSON.parse((await call('wait_for_work', { asks: true, timeout_seconds: 0 })).text)
    assert.deepEqual([got.kind, got.system, got.prompt], ['ask', 'Go by these alone.', 'What’s next?'])
    assert.equal((await call('ask_reply', { id: got.id, text: 'The receipt card.' })).error, false)
    assert.equal(await answer, 'The receipt card.')
    // That the agent was heard from is logged, as for any wait. The question, its rules and its answer aren't: nor is
    // anything of them in the Binder's state.
    for (const kept of [JSON.stringify(logged), JSON.stringify(hub.state)]) {
      for (const secret of ['What’s next?', 'Go by these alone.', 'The receipt card.']) assert.equal(kept.includes(secret), false, `“${secret}” was kept`)
    }
  })

  it('is woken from its wait when a question comes, and says it answers them while it waits', async () => {
    const { hub, call } = await setUp()
    assert.equal(hub.asks.answers('a1'), false)
    const waiting = call('wait_for_work', { asks: true, timeout_seconds: 5 })
    await new Promise((done) => setTimeout(done, 30))
    assert.equal(hub.asks.answers('a1'), true)
    const answer = hub.asks.ask('a1', 'rules', 'Asked while it waited')
    const got = JSON.parse((await waiting).text)
    assert.equal(got.prompt, 'Asked while it waited')
    await call('ask_reply', { id: got.id, text: 'Heard.' })
    assert.equal(await answer, 'Heard.')
  })

  it('is given none unless it says it answers them, and never another agent’s', async () => {
    const { hub, call, other } = await setUp()
    const answer = hub.asks.ask('a1', 'rules', 'For a1 only')
    // An older runner, which doesn't say it answers questions, is told there's nothing.
    assert.equal((await call('wait_for_work', { timeout_seconds: 0 })).text, 'nothing yet')
    // Another person's agent never gets it, and can't answer it by its id.
    assert.equal((await other('wait_for_work', { asks: true, timeout_seconds: 0 })).text, 'nothing yet')
    const got = JSON.parse((await call('wait_for_work', { asks: true, timeout_seconds: 0 })).text)
    assert.equal((await other('ask_reply', { id: got.id, text: 'Not mine to answer' })).error, true)
    await call('ask_reply', { id: got.id, text: 'Mine.' })
    assert.equal(await answer, 'Mine.')
  })
})
