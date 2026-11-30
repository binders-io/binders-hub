import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { Inference } from '../src/inference/catalogue.ts'
import { ModelUsage, usageIn } from '../src/inference/usage.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { defaultRunner, type Agent } from '../../shared/work.ts'

// Models through the hub for every agent, anywhere: a model key made from the agent's own token reaches models and
// nothing else; the model a tool names is used when the hub has it, else the agent's own; what each request used is
// counted; an agent has at most 16 requests going at once; and a model's request stops when the tool goes away.

const admin = { admin: true, binder: 'test', manager: true }

/**
 * A provider standing in: Anthropic's Messages API (streamed, saying what it used) and OpenAI's chat API (in one piece,
 * with its usage). `hold` keeps answers back until let go; each request's close is noted.
 */
async function modelServer() {
  const seen: { path: string; model?: string; key?: string }[] = []
  const held: ServerResponse[] = []
  let hold = false
  let closed = 0
  const server = createServer((request: IncomingMessage, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => { text += chunk })
    request.on('end', () => {
      const body = JSON.parse(text || '{}') as { model?: string }
      seen.push({ path: request.url ?? '', model: body.model, key: (request.headers['x-api-key'] as string | undefined) ?? request.headers.authorization })
      response.on('close', () => { if (!response.writableEnded) closed++ })
      if (hold) {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        response.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":5,"output_tokens":1}}}\n\n')
        held.push(response)
        return
      }
      if ((request.url ?? '').endsWith('/chat/completions')) {
        return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 100 } } }))
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_1' })
      response.write('event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":40,"cache_read_input_tokens":900,"output_tokens":1}}}\n\n')
      response.end('event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":75}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, held,
    hold: (on: boolean) => { hold = on },
    closed: () => closed,
    close: () => new Promise<void>((done) => { server.closeAllConnections(); server.close(() => done()) }),
  }
}

async function setUp() {
  const models = await modelServer()
  const kv = new MemoryKV()
  const sealer = new Sealer('x')
  const inference = await new Inference({ kv, sealer }).load()
  await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${models.url}/v1`, key: 'lab-key' }, admin)
  for (const name of ['claude-main', 'claude-small', 'claude-other']) await inference.addModel('lab', { name, api: 'anthropic' }, admin)
  await inference.addModel('lab', { name: 'qwen3', api: 'openai-chat' }, admin)
  const brain = await new BrainSettingsStore(kv, sealer, {}).load()
  brain.useInference(inference)
  const hub = new Hub(new MemoryLog())
  const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner, tool: 'claude' }, model: 'lab/claude-main', smallModel: 'lab/claude-small' }
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const actions = new Actions(hub, github)
  const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), cloud: { run: () => undefined } }
  const spaces = Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [{ login: 'you', role: 'owner' }] }, space: space as never }])
  const app = await buildServer(spaces, { auth, brain, inference }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const agentToken = await auth.issueAgentToken('a1', 'test')
  return { url, kv, hub, auth, models, agentToken, close: async () => { await app.close(); await models.close() } }
}

const ask = (url: string, key: string, model: string, init: { signal?: AbortSignal } = {}) => fetch(`${url}/api/model/anthropic/v1/messages`, {
  method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
  body: JSON.stringify({ model, stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }), ...init,
})

describe('models through the hub, for every agent', () => {
  it('make a model key from the agent’s own token, which reaches models and nothing else', async () => {
    const set = await setUp()
    try {
      assert.equal((await fetch(`${set.url}/api/model/token`, { method: 'POST', headers: { authorization: 'Bearer bnd_made-up' } })).status, 401)
      const made = await (await fetch(`${set.url}/api/model/token`, { method: 'POST', headers: { authorization: `Bearer ${set.agentToken}` } })).json() as { token: string; expiresAt: string; anthropic: string }
      assert.match(made.token, /^bnm_/)
      assert.ok(Date.parse(made.expiresAt) - Date.now() <= 24 * 3600 * 1000 + 1000)
      const answer = await ask(set.url, made.token, 'claude-opus-5-5')
      assert.equal(answer.status, 200)
      await answer.text()
      assert.equal(set.models.seen.at(-1)!.key, 'lab-key', 'the provider’s key, never the model key')
      // Nothing but models: a model key isn't an agent's token.
      assert.equal((await fetch(`${set.url}/api/model/token`, { method: 'POST', headers: { authorization: `Bearer ${made.token}` } })).status, 401)
      assert.equal((await set.auth.agentFor(made.token)), undefined, 'no agent API takes it')
      // The agent's own token works too; a revoked agent's keys don't.
      const own = await ask(set.url, set.agentToken, 'x')
      assert.equal(own.status, 200)
      await own.text()
      const a1 = set.hub.state.agents[0]!
      await set.hub.record({ kind: 'user', login: 'you' }, { type: 'agent.put', agent: { ...a1, revoked: true } })
      assert.equal((await ask(set.url, made.token, 'x')).status, 401)
    } finally {
      await set.close()
    }
  })

  it('use the model a tool names when the hub has it, by id or by name, else the agent’s own or its small one', async () => {
    const set = await setUp()
    try {
      const asked = async (model: string) => {
        const answer = await ask(set.url, set.agentToken, model)
        assert.equal(answer.status, 200, model)
        await answer.text()
        return set.models.seen.at(-1)!.model
      }
      assert.equal(await asked('lab/claude-other'), 'claude-other', 'by its id')
      assert.equal(await asked('claude-other'), 'claude-other', 'by its name, the only one of that name')
      assert.equal(await asked('claude-haiku-5-5'), 'claude-small', 'a small job, on its small model')
      assert.equal(await asked('claude-opus-5-5'), 'claude-main', 'anything else, on its own')
      // A model in OpenAI's chat API, named by Claude Code: asked in its own API, the hub translating.
      const otherApi = await ask(set.url, set.agentToken, 'lab/qwen3')
      assert.equal(otherApi.status, 200)
      await otherApi.text()
      assert.deepEqual([set.models.seen.at(-1)!.path, set.models.seen.at(-1)!.model], ['/v1/chat/completions', 'qwen3'])
      const listed = await (await fetch(`${set.url}/api/model/openai/v1/models`, { headers: { authorization: `Bearer ${set.agentToken}` } })).json() as { data: { id: string }[] }
      assert.deepEqual(listed.data.map((m) => m.id), ['claude-main', 'lab/claude-main', 'lab/claude-small', 'lab/claude-other', 'lab/qwen3'], 'its own first, then every chat model: the hub translates')
    } finally {
      await set.close()
    }
  })

  it('count what each request used, by agent, model and day, from either API', async () => {
    const set = await setUp()
    try {
      const streamed = await ask(set.url, set.agentToken, 'x')
      await streamed.text()
      const chat = await fetch(`${set.url}/api/model/openai/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${set.agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'lab/qwen3', messages: [{ role: 'user', content: 'hi' }] }) })
      await chat.text()
      const today = new Date().toISOString().slice(0, 10)
      let rows: Awaited<ReturnType<ModelUsage['between']>> = []
      for (let i = 0; i < 50 && rows.length < 2; i++) {
        await new Promise((done) => setTimeout(done, 20))
        rows = await new ModelUsage(set.kv).between('test', today, today)
      }
      // The Binder's members see it, a month at a time.
      const signedIn = await fetch(`${set.url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login: 'you' }) })
      const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
      const page = await (await fetch(`${set.url}/api/inference/usage`, { headers: { cookie, 'x-binders': '1', 'x-binders-space': 'test' } })).json() as { rows: { model: string }[]; to: string }
      assert.deepEqual([page.to, page.rows.length], [today, 2])
      assert.deepEqual(rows.map((r) => [r.agent, r.model, r.requests, r.input, r.output, r.cached]).sort(), [
        ['a1', 'lab/claude-main', 1, 40, 75, 900],
        ['a1', 'lab/qwen3', 1, 120, 30, 100],
      ])
    } finally {
      await set.close()
    }
  })

  it('give an agent at most 16 requests at once, and stop a model’s request when the tool goes away', async () => {
    const set = await setUp()
    try {
      set.models.hold(true)
      const going = new AbortController()
      const started = await Promise.all(Array.from({ length: 16 }, () => ask(set.url, set.agentToken, 'x', { signal: going.signal })))
      assert.ok(started.every((r) => r.status === 200))
      const seventeenth = await ask(set.url, set.agentToken, 'x')
      assert.equal(seventeenth.status, 429)
      assert.match(((await seventeenth.json()) as { error: { type: string; message: string } }).error.message, /16 requests at the hub’s models already/)
      going.abort()
      for (let i = 0; i < 100 && set.models.closed() < 16; i++) await new Promise((done) => setTimeout(done, 20))
      assert.equal(set.models.closed(), 16, 'each model’s request stopped with its tool’s')
      set.models.hold(false)
      const again = await ask(set.url, set.agentToken, 'x')
      assert.equal(again.status, 200, 'room again')
      await again.text()
    } finally {
      await set.close()
    }
  })

  it('read usage from each API’s own words', () => {
    assert.deepEqual(usageIn('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":10,"output_tokens":4,"input_tokens_details":{"cached_tokens":6}}}}\n\n'), { input: 10, output: 4, cached: 6 })
    assert.deepEqual(usageIn('data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":2}}\n\ndata: [DONE]\n\n'), { input: 7, output: 2, cached: 0 })
    assert.deepEqual(usageIn('data: {"cut'), { input: 0, output: 0, cached: 0 })
  })
})
