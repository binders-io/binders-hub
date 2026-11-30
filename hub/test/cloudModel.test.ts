import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { defaultRunner, type AgentEndpoint } from '../../shared/work.ts'

// Models through the hub for a cloud run: its tool asks the hub with the run's token, and the hub asks the agent's model
// with the key it keeps, passing the answer back as it streams.

/** A model's server standing in: Anthropic's Messages API and OpenAI's chat API, streaming a fixed answer. */
async function modelServer() {
  const seen: { path: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk: Buffer) => { text += chunk })
    request.on('end', () => {
      seen.push({ path: request.url ?? '', headers: request.headers, body: JSON.parse(text || '{}') })
      response.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_1' })
      response.write('event: message_start\ndata: {"type":"message_start"}\n\n')
      setTimeout(() => response.end('event: message_stop\ndata: {"type":"message_stop"}\n\n'), 50)
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((done) => server.close(() => done())) }
}

async function setUp(endpoint: (url: string) => AgentEndpoint) {
  const models = await modelServer()
  const hub = new Hub(new MemoryLog())
  const takes = { cards: true, chats: false, debriefs: false, challenges: false }
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent: { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner }, endpoint: { ...endpoint(models.url), takes } } }])
  const kv = new MemoryKV()
  const sealer = new Sealer('x')
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const actions = new Actions(hub, github)
  const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), endpoints: { keyFor: async () => 'sk-agent-key' }, cloud: { run: (id: string) => (id === 'run-1' ? { id } : undefined) } }
  const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space: space as never }]), { auth }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const token = await auth.issueRunToken('a1', 'test', 'run-1', 'card-1', 3600)
  return { url, token, auth, models, close: async () => { await app.close(); await models.close() } }
}

describe('models through the hub', () => {
  it('ask the agent’s Claude with the key the hub keeps, as its model, and stream the answer back', async () => {
    const set = await setUp((url) => ({ kind: 'anthropic', baseUrl: url, model: 'claude-agent-model', takes: { cards: true, chats: false, debriefs: false, challenges: false } }))
    try {
      const answer = await fetch(`${set.url}/api/cloud/model/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': set.token, 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-1', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-haiku-whatever', stream: true, max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }) })
      assert.equal(answer.status, 200)
      assert.equal(answer.headers.get('content-type'), 'text/event-stream')
      assert.equal(answer.headers.get('request-id'), 'req_1')
      const text = await answer.text()
      assert.match(text, /message_start[\s\S]*message_stop/)
      const asked = set.models.seen[0]
      assert.equal(asked.path, '/v1/messages')
      assert.equal(asked.headers['x-api-key'], 'sk-agent-key', 'the agent’s own key, never the run’s token')
      assert.equal(asked.headers['anthropic-beta'], 'tools-1')
      assert.equal(asked.body.model, 'claude-agent-model', 'the model it was given, whatever the tool named')
      // Claude Code's bearer form works too.
      const bearer = await fetch(`${set.url}/api/cloud/model/anthropic/v1/messages/count_tokens`, { method: 'POST', headers: { authorization: `Bearer ${set.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'x', messages: [] }) })
      assert.equal(bearer.status, 200)
      await bearer.text()
      assert.equal(set.models.seen[1].path, '/v1/messages/count_tokens')
      const listed = await (await fetch(`${set.url}/api/cloud/model/anthropic/v1/models`, { headers: { 'x-api-key': set.token } })).json() as { data: { id: string }[] }
      assert.deepEqual(listed.data.map((m) => m.id), ['claude-agent-model'])
    } finally {
      await set.close()
    }
  })

  it('refuse a key that isn’t a run’s that’s on, and translate for a tool that doesn’t speak the agent’s model’s protocol', async () => {
    const set = await setUp((url) => ({ kind: 'anthropic', baseUrl: url, model: 'claude-agent-model', takes: { cards: true, chats: false, debriefs: false, challenges: false } }))
    try {
      const unknown = await fetch(`${set.url}/api/cloud/model/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'bnr_made-up', 'content-type': 'application/json' }, body: '{}' })
      assert.equal(unknown.status, 401)
      assert.equal(((await unknown.json()) as { error: { type: string } }).error.type, 'authentication_error')
      await set.auth.revokeRun('run-1')
      assert.equal((await fetch(`${set.url}/api/cloud/model/anthropic/v1/messages`, { method: 'POST', headers: { 'x-api-key': set.token, 'content-type': 'application/json' }, body: '{}' })).status, 401, 'its run ended')
      const other = await set.auth.issueRunToken('a1', 'test', 'run-1', 'card-1', 3600)
      // OpenCode's chat request to the agent's Claude: the hub asks Claude in its own API, and answers in OpenAI's.
      const translated = await fetch(`${set.url}/api/cloud/model/openai/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${other}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'x', stream: true, messages: [{ role: 'user', content: 'hi' }] }) })
      assert.equal(translated.status, 200)
      assert.match(await translated.text(), /chat\.completion\.chunk[\s\S]*\[DONE\]/)
      assert.deepEqual([set.models.seen.length, set.models.seen[0]?.path, set.models.seen[0]?.headers['x-api-key']], [1, '/v1/messages', 'sk-agent-key'])
    } finally {
      await set.close()
    }
  })

  it('ask a server that speaks OpenAI’s API with its key as a bearer token', async () => {
    const set = await setUp((url) => ({ kind: 'openai', baseUrl: `${url}/v1`, model: 'qwen-coder', takes: { cards: true, chats: false, debriefs: false, challenges: false } }))
    try {
      const answer = await fetch(`${set.url}/api/cloud/model/openai/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${set.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: 'anything', stream: true, messages: [] }) })
      assert.equal(answer.status, 200)
      await answer.text()
      assert.equal(set.models.seen[0].path, '/v1/chat/completions')
      assert.equal(set.models.seen[0].headers.authorization, 'Bearer sk-agent-key')
      assert.equal(set.models.seen[0].body.model, 'qwen-coder')
    } finally {
      await set.close()
    }
  })
})
