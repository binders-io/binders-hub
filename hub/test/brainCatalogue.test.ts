import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { Inference } from '../src/inference/catalogue.ts'
import { MemoryKV } from '../src/kv.ts'
import { Sealer } from '../src/secrets.ts'

// The hub's own jobs given any model in its catalogue: the chat model, and summing up, Ask, Talk and first drafts each
// their own or the chat model's; a model chosen for one question in Ask; Local AI only and Binders' own providers kept
// to; and what each job's other settings say kept, under a model chosen from the catalogue.

const admin = { admin: true, binder: 'acme', manager: true }

interface Asked { path: string; auth?: string; apiKey?: string; model?: string }

/**
 * A model server on this machine answering as OpenAI's chat API does at any path ending /chat/completions, and as
 * Anthropic's at /v1/messages, saying which model answered; with what each request was.
 */
async function modelServer() {
  const asked: Asked[] = []
  const server: Server = createServer((request: IncomingMessage, response) => {
    let raw = ''
    request.on('data', (chunk) => (raw += chunk))
    request.on('end', () => {
      const body = raw ? (JSON.parse(raw) as { model?: string }) : {}
      asked.push({ path: request.url ?? '', auth: request.headers.authorization, apiKey: request.headers['x-api-key'] as string | undefined, model: body.model })
      if ((request.url ?? '').endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'qwen3-32b' }, { id: 'bge-m3-embed' }] }))
        return
      }
      if ((request.url ?? '').endsWith('/chat/completions')) {
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: `answered by ${body.model}` } }] }))
        return
      }
      response.writeHead(404).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

async function setUp(env: Record<string, string> = {}) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const inference = await new Inference({ kv, sealer }).load()
  const settings = await new BrainSettingsStore(kv, sealer, env).load()
  settings.useInference(inference)
  return { kv, sealer, inference, settings }
}

describe('the hub’s jobs on a model from its catalogue', () => {
  it('uses a model chosen for chat, with its provider’s key, and keeps it across a restart', async () => {
    const server = await modelServer()
    try {
      const { kv, sealer, inference, settings } = await setUp()
      await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${server.url}/v1`, key: 'lab-key' }, admin)
      const view = await settings.set({ models: { chat: 'lab/qwen3-32b' } })
      const label = `qwen3-32b (${server.url.slice('http://'.length)})`
      assert.equal(view.inUse, label)
      assert.deepEqual(view.modelsInUse, { chat: label })
      assert.deepEqual(view.ownJobs, ['chat'], 'chosen by an admin: never chosen for them')
      const answer = await settings.model('ask')!.answer('What is this?', [])
      assert.match(answer.text, /answered by qwen3-32b/)
      const last = server.asked.at(-1)!
      assert.deepEqual([last.path, last.auth], ['/v1/chat/completions', 'Bearer lab-key'])
      // Back after a restart, as it was.
      const inference2 = await new Inference({ kv, sealer }).load()
      const again = await new BrainSettingsStore(kv, sealer, {}).load()
      again.useInference(inference2)
      assert.equal(again.view().inUse, label)
    } finally {
      await server.close()
    }
  })

  it('gives summing up, Ask, Talk and first drafts their own, each the chat model’s unless given one', async () => {
    const server = await modelServer()
    try {
      const { inference, settings } = await setUp()
      await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${server.url}/v1` }, admin)
      await inference.addModel('lab', { name: 'tiny-1b', api: 'openai-chat' }, admin)
      await settings.set({ models: { chat: 'lab/qwen3-32b', summarize: 'lab/tiny-1b' } })
      assert.match((await settings.model('summarize')!.answer('Sum it up', [])).text, /tiny-1b/)
      for (const slot of ['ask', 'talk', 'first'] as const) assert.match((await settings.model(slot)!.answer('Hi', [])).text, /qwen3-32b/, slot)
      // Given back to the chat model.
      await settings.set({ models: { summarize: '' } })
      assert.match((await settings.model('summarize')!.answer('Sum it up', [])).text, /qwen3-32b/)
      assert.deepEqual(settings.get().models, { chat: 'lab/qwen3-32b' })
    } finally {
      await server.close()
    }
  })

  it('reaches Azure’s deployments at its OpenAI and Anthropic routes', async () => {
    const server = await modelServer()
    try {
      const { inference, settings } = await setUp()
      await inference.add('root', { kind: 'azure', name: 'Foundry', baseUrl: server.url, key: 'az-key', models: [{ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' }, { name: 'claude-sonnet-5-5', api: 'anthropic' }] }, admin)
      await settings.set({ models: { chat: 'foundry/DeepSeek-V4.1-Flash-1017' } })
      await settings.model()!.answer('Hi', [])
      assert.deepEqual([server.asked.at(-1)!.path, server.asked.at(-1)!.auth], ['/openai/v1/chat/completions', 'Bearer az-key'])
      const resolved = inference.resolve('foundry/claude-sonnet-5-5')
      assert.ok(typeof resolved !== 'string')
      assert.deepEqual([resolved.api, resolved.baseURL, resolved.native], ['anthropic', `${server.url}/anthropic`, undefined])
    } finally {
      await server.close()
    }
  })

  it('refuses a model it can’t use for the job, one Binder’s own, and none it has', async () => {
    const server = await modelServer()
    try {
      const { inference, settings } = await setUp()
      await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${server.url}/v1` }, admin)
      await assert.rejects(settings.set({ models: { chat: 'lab/bge-m3-embed' } }), /isn’t a model for chat/)
      await assert.rejects(settings.set({ models: { chat: 'lab/gone' } }), /Lab has no gone/)
      await assert.rejects(settings.set({ models: { chat: 'nowhere/x' } }), /no nowhere on this hub/)
      await assert.rejects(settings.set({ models: { chat: 'not-an-id' } }), /<provider>\/<model>/)
      await inference.add('ana', { kind: 'compatible', name: 'Theirs', baseUrl: 'https://llm.example/v1' }, { admin: false, binder: 'acme', manager: true })
      await inference.addModel('theirs', { name: 'm1' }, { admin: false, binder: 'acme', manager: true })
      await assert.rejects(settings.set({ models: { chat: 'theirs/m1' } }), /one Binder’s own: a hub admin shares it/)
      // In Ask, a Binder may use its own, and no other Binder may.
      assert.equal(settings.modelFor('theirs/m1', 'acme').label, 'm1 (llm.example)')
      assert.throws(() => settings.modelFor('theirs/m1', 'side'), /another Binder’s/)
      assert.throws(() => settings.modelFor('lab/bge-m3-embed', 'acme'), /isn’t a model for chat/)
    } finally {
      await server.close()
    }
  })

  it('keeps to Local AI only: a cloud model is refused, and one chosen before says what it needs', async () => {
    const { inference, settings } = await setUp()
    await inference.add('root', { kind: 'compatible', name: 'Cloud', baseUrl: 'https://llm.example/v1' }, admin)
    await inference.addModel('cloud', { name: 'big' }, admin)
    await settings.set({ models: { ask: 'cloud/big' } })
    assert.equal(settings.view().modelsInUse?.ask, 'big (llm.example)')
    const view = await settings.set({ localOnly: true })
    assert.match(view.modelsNeeds?.ask ?? '', /Local AI only is on, and big runs outside the hub’s own network/)
    assert.equal(settings.model('ask'), undefined, 'not used, and nothing else is set')
    await assert.rejects(settings.set({ models: { chat: 'cloud/big' } }), /Local AI only/)
    assert.throws(() => settings.modelFor('cloud/big', 'acme'), /Local AI only/)
  })

  it('leaves a job given a catalogue model to the admin, and hands it back to the hub when asked', async () => {
    const server = await modelServer()
    try {
      const { inference, settings } = await setUp()
      await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${server.url}/v1` }, admin)
      await settings.set({ models: { embeddings: 'lab/bge-m3-embed' } })
      assert.equal(settings.openJobs().includes('embeddings'), false)
      assert.equal(settings.view().embeddingsInUse, `bge-m3-embed (${server.url.slice('http://'.length)})`)
      await settings.letHubChoose(['embeddings'])
      assert.deepEqual([settings.get().models, settings.openJobs().includes('embeddings')], [{}, true])
      // A provider removed: the job says what it needs, and nothing breaks.
      await settings.set({ models: { chat: 'lab/qwen3-32b' } })
      await inference.remove('lab', admin)
      assert.match(settings.view().modelsNeeds?.chat ?? '', /no lab on this hub/)
    } finally {
      await server.close()
    }
  })
})
