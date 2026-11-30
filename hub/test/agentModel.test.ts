import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Actions } from '../src/actions.ts'
import { EndpointAgents } from '../src/agent/endpoint.ts'
import { Auth } from '../src/auth.ts'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { Backends, type RunBackend, type RunLaunch } from '../src/cloud/runs.ts'
import { runModelOf } from '../src/routes/cloud.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { Inference } from '../src/inference/catalogue.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { defaultRunner, type Agent } from '../../shared/work.ts'

// An agent given a model from the hub's catalogue, wherever it runs: tried first, kept through any other edit, its key
// kept on the hub; the hub's own steps for Binders' own agent, and its cloud runs' tools through the hub, all reach it.

const admin = { admin: true, binder: 'test', manager: true }

/**
 * A model server standing in for a provider: OpenAI's chat API (a tool call when given tools, unless the model's name
 * says it calls none) and Anthropic's Messages API (streamed), with what each was asked.
 */
async function modelServer() {
  const seen: { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => { text += chunk })
    request.on('end', () => {
      const body = JSON.parse(text || '{}') as { model?: string; tools?: { function?: { name?: string } }[] }
      seen.push({ path: request.url ?? '', headers: request.headers, body })
      if ((request.url ?? '').endsWith('/models')) return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'worker' }, { id: 'notools' }] }))
      if ((request.url ?? '').endsWith('/chat/completions')) {
        const tool = body.tools?.[0]?.function?.name
        const message = tool && !String(body.model).includes('notools')
          ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: tool, arguments: '{}' } }] }
          : { role: 'assistant', content: `answered by ${body.model}` }
        return void response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }] }))
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end('event: message_start\ndata: {"type":"message_start"}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((done) => server.close(() => done())) }
}

/** A backend that starts nothing: enough for an agent's cloud runs to be turned on. */
class Nowhere implements RunBackend {
  readonly id = 'nowhere'
  readonly kind = 'local' as const
  readonly label = 'Nowhere'
  ready() {
    return true
  }
  async start(launch: RunLaunch) {
    return { ref: launch.id }
  }
  async stop() {}
  async alive() {
    return false
  }
}

async function setUp() {
  const models = await modelServer()
  const kv = new MemoryKV()
  const sealer = new Sealer('x')
  const inference = await new Inference({ kv, sealer }).load()
  await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${models.url}/v1`, key: 'lab-key' }, admin)
  await inference.addModel('lab', { name: 'claude-main', api: 'anthropic' }, admin)
  await inference.addModel('lab', { name: 'claude-small', api: 'anthropic' }, admin)
  // Another Binder's own provider.
  await inference.add('bo', { kind: 'compatible', name: 'Theirs', baseUrl: 'https://llm.example/v1' }, { admin: false, binder: 'side', manager: true })
  await inference.addModel('theirs', { name: 'm1' }, { admin: false, binder: 'side', manager: true })
  const brain = await new BrainSettingsStore(kv, sealer, {}).load()
  brain.useInference(inference)
  const hub = new Hub(new MemoryLog())
  const agent = (id: string, tool: Agent['provider'], fields: Partial<Agent> = {}): Agent => ({ id, name: id === 'a1' ? 'Builder' : 'Coder', provider: tool, owner: 'you', repos: [], binders: [], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner, tool: tool === 'claude' ? 'claude' : 'binders' }, ...fields })
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent: agent('a1', 'claude') }, { type: 'agent.put', agent: agent('a2', 'other') }])
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const actions = new Actions(hub, github)
  const endpoints = new EndpointAgents({ hub, actions, kv, sealer, brain, binder: 'test', reach: { thisMachineToo: true } })
  const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), endpoints, cloud: { run: (id: string) => (id === 'run-1' ? { id, job: 'card-1', title: 'A card', until: 'later' } : undefined), booted: () => undefined } }
  const backends = new Backends()
  backends.add(new Nowhere())
  const spaces = Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [{ login: 'you', role: 'owner' }, { login: 'cy', role: 'member' }] }, space: space as never }])
  const app = await buildServer(spaces, { auth, brain, inference, backends }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const as = async (login: string) => {
    const signedIn = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
    const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
    return async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': 'test', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined }
    }
  }
  return { url, hub, auth, models, inference, endpoints, as, close: async () => { await app.close(); await models.close() } }
}

describe('an agent’s model from the hub’s catalogue', () => {
  it('is tried, kept through other edits, and never given by a member or from another Binder', async () => {
    const set = await setUp()
    try {
      const you = await set.as('you')
      const cy = await set.as('cy')
      assert.equal((await cy('PUT', '/api/agents/a2/model', { model: 'lab/worker' })).status, 422, 'a member gives no agent of another’s a model')
      const theirs = await you('PUT', '/api/agents/a2/model', { model: 'theirs/m1' })
      assert.match(theirs.body.error, /another Binder’s/)
      const quiet = await you('PUT', '/api/agents/a2/model', { model: 'lab/notools' })
      assert.match(quiet.body.error, /didn’t call the tool it was asked to[\s\S]*Nothing was changed/)
      const given = await you('PUT', '/api/agents/a2/model', { model: 'lab/worker', smallModel: 'lab/claude-small' })
      assert.equal(given.status, 200, JSON.stringify(given.body))
      assert.deepEqual([given.body.agent.model, given.body.agent.smallModel], ['lab/worker', 'lab/claude-small'])
      assert.equal(set.models.seen.at(-1)!.headers.authorization, 'Bearer lab-key', 'tried with its provider’s key')
      // An edit of anything else keeps it.
      const renamed = await you('PATCH', '/api/agents/a2', { name: 'Coder two', skills: ['Go'] })
      assert.equal(renamed.status, 200, JSON.stringify(renamed.body))
      const kept = set.hub.state.agents.find((a) => a.id === 'a2')!
      assert.deepEqual([kept.name, kept.model, kept.smallModel], ['Coder two', 'lab/worker', 'lab/claude-small'])
      // And it's taken away again.
      await you('PUT', '/api/agents/a2/model', { model: '', smallModel: '' })
      const cleared = set.hub.state.agents.find((a) => a.id === 'a2')!
      assert.deepEqual([cleared.model, cleared.smallModel], [undefined, undefined])
    } finally {
      await set.close()
    }
  })

  it('is the one the hub takes Binders’ own agent’s steps with', async () => {
    const set = await setUp()
    try {
      const you = await set.as('you')
      await you('PUT', '/api/agents/a2/model', { model: 'lab/worker' })
      const agent = set.hub.state.agents.find((a) => a.id === 'a2')!
      const step = await set.endpoints.step(agent, { system: 'Work.', turns: [{ role: 'user', text: 'Go.' }], tools: [{ name: 'read_file', description: 'Reads a file.', input: { type: 'object', properties: {} } }] })
      assert.deepEqual(step.calls.map((c) => c.name), ['read_file'])
      assert.equal(set.models.seen.at(-1)!.body.model, 'worker')
    } finally {
      await set.close()
    }
  })

  it('is what a cloud run’s tool reaches through the hub, its small model for small jobs, in the API it speaks', async () => {
    const set = await setUp()
    try {
      // Set as the route would, past the tool check (Claude's API isn't the stand-in's chat one).
      const a1 = set.hub.state.agents.find((a) => a.id === 'a1')!
      await set.hub.record({ kind: 'user', login: 'you' }, { type: 'agent.put', agent: { ...a1, model: 'lab/claude-main', smallModel: 'lab/claude-small' } })
      const token = await set.auth.issueRunToken('a1', 'test', 'run-1', 'card-1', 3600)
      const ask = (model: string, path = '/api/cloud/model/anthropic/v1/messages') => fetch(`${set.url}${path}`, { method: 'POST', headers: { 'x-api-key': token, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }, body: JSON.stringify({ model, stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) })
      const main = await ask('claude-opus-5-5')
      assert.equal(main.status, 200)
      await main.text()
      const asked = set.models.seen.at(-1)!
      assert.deepEqual([asked.path, asked.body.model, asked.headers['x-api-key']], ['/v1/messages', 'claude-main', 'lab-key'])
      const small = await ask('claude-haiku-5-5')
      await small.text()
      assert.equal(set.models.seen.at(-1)!.body.model, 'claude-small')
      const listed = await (await fetch(`${set.url}/api/cloud/model/anthropic/v1/models`, { headers: { 'x-api-key': token } })).json() as { data: { id: string }[] }
      assert.deepEqual(listed.data.map((m) => m.id), ['claude-main', 'lab/worker', 'lab/notools', 'lab/claude-main', 'lab/claude-small'], 'its own first, then every chat model the hub translates for')
      // The machine is told which API its tool speaks to the hub, and the model's name.
      const given = set.hub.state.agents.find((a) => a.id === 'a1')!
      assert.deepEqual(runModelOf(given, set.inference, 'test'), { protocol: 'anthropic', name: 'claude-main' })
      // Claude Code is pointed at Anthropic's API whatever its model speaks: the hub translates.
      assert.deepEqual(runModelOf({ ...given, model: undefined, endpoint: { kind: 'openai', model: 'gpt', baseUrl: 'https://x.example/v1', takes: { cards: true, chats: false, debriefs: false, challenges: false } } }, set.inference, 'test'), { protocol: 'anthropic', name: 'gpt' })
      assert.deepEqual(runModelOf({ ...given, runner: { ...given.runner!, tool: 'binders' }, model: undefined, endpoint: { kind: 'openai', model: 'gpt', baseUrl: 'https://x.example/v1', takes: { cards: true, chats: false, debriefs: false, challenges: false } } }, set.inference, 'test'), { protocol: 'openai', name: 'gpt' })
      // OpenCode's API to the agent's Claude: translated, Claude asked at its Messages API.
      const translated = await ask('x', '/api/cloud/model/openai/v1/chat/completions')
      assert.equal(translated.status, 200)
      await translated.text()
      assert.equal(set.models.seen.at(-1)!.path, '/v1/messages')
    } finally {
      await set.close()
    }
  })

  it('is needed before a tool’s cloud runs are turned on, as a cloud machine has no sign-in', async () => {
    const set = await setUp()
    try {
      const you = await set.as('you')
      const refused = await you('POST', '/api/agents/a1/cloud', { on: true })
      assert.match(refused.body.error, /no sign-in of its own: give Builder a model from the hub first/)
      const a1 = set.hub.state.agents.find((a) => a.id === 'a1')!
      await set.hub.record({ kind: 'user', login: 'you' }, { type: 'agent.put', agent: { ...a1, model: 'lab/claude-main' } })
      const on = await you('POST', '/api/agents/a1/cloud', { on: true })
      assert.equal(on.status, 200, JSON.stringify(on.body))
      assert.equal(on.body.agent.cloud.on, true)
    } finally {
      await set.close()
    }
  })
})
