import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { BrainMachines } from '../src/brain/machines.ts'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { OptionsStore, optionsFromEnv, type HubOptions } from '../src/options.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { seed } from './helpers.ts'

// Who adds agents: anyone who may change a binder, or, on a hub bringing agents in gradually, only its admins. In every
// binder, and by every way one is added: by hand, a machine's line, a model the hub runs, and an agent over MCP. A
// person's own MCP client isn't an agent, so it isn't stopped.

async function setUp(fixed: Partial<HubOptions> = {}) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const hub = new Hub(new MemoryLog())
  await hub.start(seed())
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, {})
  const actions = new Actions(hub, github)
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const brain = await new BrainSettingsStore(kv, sealer, {}).load()
  const machines = await new BrainMachines(kv).load()
  brain.useMachines(machines)
  const options = await new OptionsStore(kv, fixed).load()
  // boss runs the hub; ana owns the binder and ben is a member of it, neither of them the hub's admins.
  const spaces = Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [{ login: 'boss', role: 'owner' }, { login: 'ana', role: 'owner' }, { login: 'ben', role: 'member' }] }, space: { id: 'test', hub, actions, webhooks: new Webhooks(hub, actions), github } }])
  const app = await buildServer(spaces, { auth, options, brain, machines }, { publicUrl: 'http://hub.test', admins: ['boss'] })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const as = async (login: string) => {
    const cookie = /binders_session=[^;]+/.exec((await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })).headers.get('set-cookie') ?? '')![0]
    return async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': 'test', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined }
    }
  }
  const join = async (token: string, host: string) => {
    const response = await fetch(`${url}/api/machines/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token, host, tools: ['claude'], repos: [] }) })
    return { status: response.status, body: (await response.json()) as Record<string, any> }
  }
  /** An agent's runner, over MCP with its token. */
  const agentClient = async (token: string) => {
    const client = new Client({ name: 'test-agent', version: '1.0.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]?.text ?? ''
    return { client, call }
  }
  return { url, hub, options, as, join, agentClient, close: async () => { machines.closeAll(); await app.close() } }
}

const model = { kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', name: 'Writer' }

describe('who adds agents', () => {
  it('is anyone who may change a binder, until a hub admin keeps it to the hub’s admins; and the environment can fix it', async () => {
    const set = await setUp()
    try {
      const [boss, ben] = [await set.as('boss'), await set.as('ben')]
      assert.equal(set.options.get().addAgents, 'members')
      assert.equal((await ben('GET', '/api/me')).body.mayAddAgents, true)
      assert.equal((await ben('POST', '/api/agents', { name: 'Ben’s' })).status, 200)
      assert.match((await ben('PATCH', '/api/options', { addAgents: 'admins' })).body.error, /Only the hub’s admins/)
      assert.match((await boss('PATCH', '/api/options', { addAgents: 'nobody' })).body.error, /a binder’s members or by the hub’s admins/)
      assert.equal((await boss('PATCH', '/api/options', { addAgents: 'admins' })).status, 200)
      assert.equal((await ben('GET', '/api/me')).body.mayAddAgents, false)
      assert.equal((await boss('GET', '/api/me')).body.mayAddAgents, true)
    } finally {
      await set.close()
    }
    assert.equal(optionsFromEnv({ HUB_ADD_AGENTS: 'admins' }).addAgents, 'admins')
    assert.equal(optionsFromEnv({ HUB_ADD_AGENTS: 'everyone' }).addAgents, undefined)
    const fixed = await setUp({ addAgents: 'admins' })
    try {
      assert.match((await (await fixed.as('boss'))('PATCH', '/api/options', { addAgents: 'members' })).body.error, /set on the hub by HUB_ADD_AGENTS/)
    } finally {
      await fixed.close()
    }
  })

  it('kept to the hub’s admins, turns everyone else away by every way in, and lets the admins in by each', async () => {
    const set = await setUp()
    try {
      const [boss, ana, ben] = [await set.as('boss'), await set.as('ana'), await set.as('ben')]
      // Made while anyone could: a line ben will run after, and an agent of his that sets others up over MCP.
      const benLine = (await ben('POST', '/api/agents/join-line', {})).body.token as string
      assert.equal((await set.join(benLine, 'Old-Mac.local')).status, 200)
      const lead = (await ben('POST', '/api/agents', { name: 'Lead' })).body
      await boss('PATCH', '/api/options', { addAgents: 'admins' })
      const count = () => set.hub.state.agents.length
      const before = count()

      // By hand, a machine's line and a model: refused, saying who does add them and what still works.
      for (const [method, path, body] of [['POST', '/api/agents', { name: 'Mine' }], ['POST', '/api/agents/join-line', {}]] as const) {
        const refused = await ben(method, path, body)
        assert.equal(refused.status, 422, path)
        assert.match(refused.body.error, /Only this hub’s admins add agents for now: ask one of them\. Your own Claude Code still works/)
      }
      // ana owns the binder, so a model is hers to add, but she isn't one of the hub's admins.
      assert.match((await ana('POST', '/api/agents/endpoint', model)).body.error, /Only this hub’s admins add agents/)
      // A line made before adds no new machine, and the one it added before joins again as the same agent.
      const fresh = await set.join(benLine, 'New-Mac.local')
      assert.equal(fresh.status, 403)
      assert.match(fresh.body.error, /@ben’s line can’t add this machine to Test/)
      assert.equal((await set.join(benLine, 'Old-Mac.local')).status, 200)
      // An agent sets one up for its owner, so it's its owner who's asked.
      const benAgent = await set.agentClient(lead.token)
      assert.match(await benAgent.call('create_agent', { name: 'Helper' }), /Only this hub’s admins add agents for now, and @ben isn’t one/)
      await benAgent.client.close()
      assert.equal(count(), before, 'nothing was made')

      // The hub's admins add them every way.
      assert.equal((await boss('POST', '/api/agents', { name: 'Boss’s' })).status, 200)
      const bossLine = (await boss('POST', '/api/agents/join-line', {})).body.token as string
      assert.equal((await set.join(bossLine, 'Boss-Mac.local')).status, 200)
      // A model gets past who adds agents (this test's binder runs none, which endpointRoutes.test.ts's does).
      assert.doesNotMatch((await boss('POST', '/api/agents/endpoint', model)).body.error ?? '', /admins add agents/)
      const bossAgent = await set.agentClient((await boss('POST', '/api/agents', { name: 'Boss lead' })).body.token)
      assert.match(await bossAgent.call('create_agent', { name: 'Boss helper' }), /"token"/)
      await bossAgent.client.close()

      // What was there stays: ben's agents keep working, and he still changes his own.
      assert.equal((await ben('PATCH', `/api/agents/${lead.agent.id}`, { name: 'Lead, renamed' })).status, 200)
    } finally {
      await set.close()
    }
  })
})
