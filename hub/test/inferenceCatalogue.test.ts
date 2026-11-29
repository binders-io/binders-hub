import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Inference, guessModel, whatsWrongWithAddress } from '../src/inference/catalogue.ts'
import type { MachineView } from '../src/brain/machines.ts'
import { MemoryKV } from '../src/kv.ts'
import { Sealer } from '../src/secrets.ts'

// The hub's inference catalogue: every provider of models it has, keys sealed and never shown, each Binder's own kept
// to it until a hub admin shares it, and every model each offers, the hub's machines' among them.

const admin = { admin: true, binder: 'acme', manager: true }
const acmeOwner = { admin: false, binder: 'acme', manager: true }
const sideOwner = { admin: false, binder: 'side', manager: true }

/** Providers answering /models, as each does (Anthropic's x-api-key, OpenAI's Bearer), with what each was asked. */
function providers() {
  const asked: { url: string; headers: Record<string, string> }[] = []
  const impl = (async (url: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>
    asked.push({ url: String(url), headers })
    if (String(url).startsWith('https://api.anthropic.com/v1/models')) return new Response(JSON.stringify({ data: [{ id: 'claude-opus-5-5', type: 'model' }, { id: 'claude-haiku-5-5', type: 'model' }], has_more: false }))
    if (String(url) === 'https://llm.example/v1/models') return new Response(JSON.stringify({ object: 'list', data: [{ id: 'deepseek-ai/DeepSeek-V4.1-Flash', max_model_len: 131072 }, { id: 'BAAI/bge-m3' }] }))
    return new Response('{}', { status: 404 })
  }) as typeof fetch
  return { asked, impl }
}

async function catalogue(machines: MachineView[] = []) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const { asked, impl } = providers()
  const inference = await new Inference({ kv, sealer, machines: () => machines, fetch: impl }).load()
  return { kv, sealer, inference, asked }
}

describe('the inference catalogue', () => {
  it('keeps a provider with its key sealed, never shown, and lists its models with what each is for', async () => {
    const { kv, inference, asked } = await catalogue()
    const added = await inference.add('root', { kind: 'anthropic', name: 'Anthropic', key: 'sk-ant-secret' }, admin)
    assert.deepEqual([added.id, added.keySet, added.listing, added.scope], ['anthropic', true, 'listed', undefined])
    assert.equal(asked[0]!.headers['x-api-key'], 'sk-ant-secret')
    assert.equal(asked[0]!.headers['anthropic-version'], '2023-06-01')
    const { models, providers: views } = inference.list({ admin: true, binder: 'acme' })
    assert.deepEqual(models.map((m) => [m.id, m.api, m.jobs.join(',')]), [['anthropic/claude-opus-5-5', 'anthropic', 'chat'], ['anthropic/claude-haiku-5-5', 'anthropic', 'chat']])
    assert.equal(JSON.stringify(views).includes('sk-ant-secret'), false)
    assert.equal((await kv.get('inference'))!.includes('sk-ant-secret'), false, 'sealed in the store too')
    // Back after a restart, as it was.
    const again = await new Inference({ kv, sealer: new Sealer('test-secret') }).load()
    assert.deepEqual(again.list({ admin: true }).models.map((m) => m.id), models.map((m) => m.id))
  })

  it('keeps a Binder’s own provider to it until a hub admin shares it', async () => {
    const { inference } = await catalogue()
    const own = await inference.add('ana', { kind: 'compatible', name: 'Our vLLM', baseUrl: 'https://llm.example/v1/', key: 'k' }, acmeOwner)
    assert.deepEqual([own.id, own.scope], ['our-vllm', { binder: 'acme' }])
    assert.deepEqual(inference.list({ admin: false, binder: 'acme' }).models.map((m) => [m.name, m.jobs.join(','), m.contextWindow]), [['deepseek-ai/DeepSeek-V4.1-Flash', 'chat', 131072], ['BAAI/bge-m3', 'embeddings', undefined]])
    assert.deepEqual(inference.list({ admin: false, binder: 'side' }).providers, [], 'another Binder doesn’t see it')
    assert.match(String(inference.model('our-vllm/deepseek-ai/DeepSeek-V4.1-Flash', 'side')), /another Binder’s/)
    assert.equal((inference.model('our-vllm/deepseek-ai/DeepSeek-V4.1-Flash', 'acme') as { name: string }).name, 'deepseek-ai/DeepSeek-V4.1-Flash', 'a model id splits at its first slash')
    await assert.rejects(inference.remove('our-vllm', sideOwner), /this Binder’s owners and admins/)
    await assert.rejects(inference.share('our-vllm', acmeOwner), /hub’s admins/)
    await inference.share('our-vllm', admin)
    assert.equal(inference.list({ admin: false, binder: 'side' }).providers.length, 1, 'shared with every Binder')
    await assert.rejects(inference.remove('our-vllm', acmeOwner), /every Binder uses/)
  })

  it('takes Azure’s deployments typed in, each with the API it’s asked in', async () => {
    const { inference } = await catalogue()
    const azure = await inference.add('root', { kind: 'azure', name: 'Foundry', baseUrl: 'https://devx.services.ai.azure.com', key: 'az-key', models: [{ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' }, { name: 'claude-sonnet-5-5', api: 'anthropic' }] }, admin)
    assert.equal(azure.listing, 'typed')
    await inference.addModel('foundry', { name: 'gpt-6-1', api: 'openai-responses' }, admin)
    assert.deepEqual(inference.list({ admin: true }).models.map((m) => [m.name, m.api, m.source]), [['DeepSeek-V4.1-Flash-1017', 'openai-chat', 'typed'], ['claude-sonnet-5-5', 'anthropic', 'typed'], ['gpt-6-1', 'openai-responses', 'typed']])
    await inference.removeModel('foundry', 'gpt-6-1', admin)
    assert.equal(inference.list({ admin: true }).models.length, 2)
  })

  it('finds the model servers and gateways on the hub’s machines as they link', async () => {
    const machine = { id: 'm-k3x9', name: 'Studio', online: true, facts: { memoryGb: 128 }, servers: [
      { url: 'http://127.0.0.1:11434/v1', kind: 'ollama', models: ['qwen3:32b', 'nomic-embed-text'] },
      { url: 'http://127.0.0.1:4000/v1', kind: 'openai', models: ['gpt-5.4', 'claude-sonnet-5-5', 'gemini-3-pro', 'deepseek-v4'] },
      { url: 'say:', kind: 'say', models: ['Alex'] },
    ] } as unknown as MachineView
    const { inference } = await catalogue([machine, { ...machine, id: 'm-off', online: false } as MachineView])
    const { providers: views, models } = inference.list({ admin: false, binder: 'acme' })
    assert.deepEqual(views.map((p) => [p.id, p.kind, p.local, p.derived, p.baseUrl]), [['m-k3x9:11434', 'machine', true, true, undefined], ['m-k3x9:4000', 'gateway', false, true, undefined]])
    assert.deepEqual(models.filter((m) => m.provider === 'm-k3x9:11434').map((m) => [m.id, m.jobs.join(','), m.api]), [['m-k3x9:11434/qwen3:32b', 'chat', 'openai-chat'], ['m-k3x9:11434/nomic-embed-text', 'embeddings', undefined]])
    assert.ok(models.filter((m) => m.provider === 'm-k3x9:4000').every((m) => m.gateway && !m.local))
    assert.equal(inference.list({ admin: true }).providers[0]!.baseUrl, 'http://127.0.0.1:11434/v1', 'addresses for the hub’s admins')
  })

  it('takes only addresses a person may have a model reached at, and a key only for the host it was given for', async () => {
    assert.match(whatsWrongWithAddress('http://llm.example/v1', false) ?? '', /https/)
    assert.match(whatsWrongWithAddress('http://10.0.0.5:8000/v1', false) ?? '', /only a hub admin/)
    assert.equal(whatsWrongWithAddress('http://10.0.0.5:8000/v1', true), undefined)
    assert.match(whatsWrongWithAddress('https://user:pw@llm.example/v1', true) ?? '', /name or password/)
    const { inference } = await catalogue()
    await assert.rejects(inference.add('ana', { kind: 'compatible', baseUrl: 'http://10.0.0.5/v1' }, acmeOwner), /only a hub admin/)
    await assert.rejects(inference.add('ana', { kind: 'openai' }, acmeOwner), /Give its key/)
    await assert.rejects(inference.add('ana', { kind: 'gemini' }, acmeOwner), /Say what it is/)
    await assert.rejects(inference.add('reader', { kind: 'compatible', baseUrl: 'https://llm.example/v1' }, { admin: false, binder: 'acme', manager: false }), /owners and admins/)
    await inference.add('root', { kind: 'compatible', name: 'Ours', baseUrl: 'https://llm.example/v1', key: 'k1' }, admin)
    assert.equal(inference.list({ admin: true }).providers[0]!.keySet, true)
    await inference.change('ours', { baseUrl: 'https://other.example/v1' }, admin)
    assert.equal(inference.list({ admin: true }).providers[0]!.keySet, false, 'a key never follows to another host')
  })

  it('guesses what a listed model is for from its name', () => {
    assert.deepEqual(guessModel('openai', 'gpt-5.4'), { api: 'openai-responses', jobs: ['chat'] })
    assert.deepEqual(guessModel('openai', 'gpt-4.1-mini'), { api: 'openai-chat', jobs: ['chat'] })
    assert.deepEqual(guessModel('openai', 'text-embedding-3-large'), { jobs: ['embeddings'] })
    assert.deepEqual(guessModel('compatible', 'whisper-large-v3'), { jobs: ['transcription'] })
    assert.deepEqual(guessModel('anthropic', 'claude-opus-5-5'), { api: 'anthropic', jobs: ['chat'] })
  })
})

describe('the inference catalogue on the page', () => {
  it('lets a Binder’s owner add its own, keeps it from other Binders and members, and shows addresses to admins alone', async () => {
    const { Auth } = await import('../src/auth.ts')
    const { GitHubConnection } = await import('../src/githubConnection.ts')
    const { Hub } = await import('../src/hub.ts')
    const { Actions } = await import('../src/actions.ts')
    const { MemoryLog } = await import('../src/log.ts')
    const { Webhooks } = await import('../src/webhooks.ts')
    const { Spaces } = await import('../src/spaces.ts')
    const { buildServer } = await import('../src/server.ts')
    const kv = new MemoryKV()
    const made = (id: string, name: string, members: { login: string; role: 'owner' | 'member' }[]) => ({ id, name, createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'hub', members })
    await kv.set('spaces', JSON.stringify([made('acme', 'Acme', [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }, { login: 'root', role: 'member' }]), made('side', 'Side', [{ login: 'bo', role: 'owner' }])]))
    const sealer = new Sealer('test-secret')
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const make = async (id: string) => {
      const github = new GitHubConnection(new MemoryKV(), sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, { webhookSecret: `shh-${id}` }, id)
      const hub = new Hub(new MemoryLog())
      await hub.start()
      const actions = new Actions(hub, github)
      return { id, hub, actions, github, webhooks: new Webhooks(hub, actions) }
    }
    const spaces = await new Spaces(kv, make as never).load({ id: 'acme', name: 'Acme', members: [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }, { login: 'root', role: 'member' }] })
    await spaces.start('side')
    const { impl } = providers()
    const inference = await new Inference({ kv, sealer, fetch: impl }).load()
    const app = await buildServer(spaces, { auth, inference }, { publicUrl: 'http://hub.test', admins: ['root'] })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as import('node:net').AddressInfo).port}`
    const as = async (login: string, space: string) => {
      const signedIn = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
      const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
      return async (method: string, path: string, body?: unknown) => {
        const response = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': space, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
        const text = await response.text()
        return { status: response.status, body: text ? JSON.parse(text) : undefined }
      }
    }
    try {
      const ana = await as('ana', 'acme')
      const added = await ana('POST', '/api/inference/providers', { kind: 'compatible', name: 'Our vLLM', baseUrl: 'https://llm.example/v1', key: 'secret-key' })
      assert.equal(added.status, 200, JSON.stringify(added.body))
      assert.deepEqual([added.body.provider.id, added.body.provider.scope, added.body.provider.baseUrl], ['our-vllm', { binder: 'acme' }, undefined])
      const cy = await as('cy', 'acme')
      const seen = await cy('GET', '/api/inference')
      assert.deepEqual(seen.body.models.map((m: { id: string }) => m.id), ['our-vllm/deepseek-ai/DeepSeek-V4.1-Flash', 'our-vllm/BAAI/bge-m3'])
      assert.equal(JSON.stringify(seen.body).includes('secret-key'), false)
      assert.equal((await cy('POST', '/api/inference/providers', { kind: 'compatible', baseUrl: 'https://llm.example/v1' })).status, 422, 'a member doesn’t add one')
      const bo = await as('bo', 'side')
      assert.deepEqual((await bo('GET', '/api/inference')).body.providers, [], 'another Binder doesn’t see it')
      assert.equal((await bo('DELETE', '/api/inference/providers/our-vllm')).status, 422)
      const root = await as('root', 'acme')
      const all = await root('GET', '/api/inference')
      assert.equal(all.body.providers[0].baseUrl, 'https://llm.example/v1', 'the hub’s admins see where it’s reached')
      assert.equal((await root('POST', '/api/inference/providers/our-vllm/share')).status, 200)
      assert.equal((await bo('GET', '/api/inference')).body.providers.length, 1, 'shared with every Binder')
    } finally {
      await app.close()
    }
  })
})
