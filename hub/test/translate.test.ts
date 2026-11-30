import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { Inference } from '../src/inference/catalogue.ts'
import { anthropicToChat, chatToAnthropic, estimateTokens } from '../src/inference/translate/requests.ts'
import { AnthropicToChatStream, ChatToAnthropicStream, translatedError } from '../src/inference/translate/answers.ts'
import { SseReader, toolId } from '../src/inference/translate/sse.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { defaultRunner, type Agent } from '../../shared/work.ts'

// The gateway's translation between Anthropic's Messages API and OpenAI's chat API, on what real tools and real models
// said to each other (hub/test/fixtures/inference, recorded with hub/scripts/capture-inference.ts): Claude Code with
// Claude, OpenCode with DeepSeek on Foundry. Each stream is cut at every byte, and what comes out is read by the real
// SDKs (Anthropic's and OpenAI's) through the hub, as a tool would read it.

type Obj = Record<string, unknown>
const fixture = (path: string) => readFileSync(new URL(`./fixtures/inference/${path}`, import.meta.url), 'utf8')
const request = (path: string) => (JSON.parse(fixture(path)) as { body: Obj }).body
/** A recorded answer: its status, its type and its body. */
const answer = (path: string) => {
  const text = fixture(path)
  const line = text.indexOf('\n')
  const [status, ...type] = text.slice(0, line).split(' ')
  return { status: Number(status), type: type.join(' ').trim(), body: text.slice(line + 1) }
}
/** What a stream says, the same however it was cut: ids made from the time aside. */
const same = (text: string) => text.replace(/"created":\d+/g, '"created":0')

describe('reading and translating a stream, cut anywhere', () => {
  const streams = ['opencode/001-response.txt', 'opencode/003-response.txt', 'deepseek/reasoning-response.txt', 'claude-code/004-response.txt', 'claude-code/005-response.txt']

  it('reads the same events whatever byte a chunk ends at', () => {
    for (const path of streams) {
      const text = answer(path).body
      const whole = new SseReader()
      const expected = [...whole.feed(text), ...whole.end()]
      for (let at = 1; at < text.length; at++) {
        const cut = new SseReader()
        assert.deepEqual([...cut.feed(text.slice(0, at)), ...cut.feed(text.slice(at)), ...cut.end()], expected, `${path} cut at ${at}`)
      }
      const bytes = new SseReader()
      const each: unknown[] = []
      for (const ch of text) each.push(...bytes.feed(ch))
      assert.deepEqual([...each, ...bytes.end()], expected, `${path} a character at a time`)
    }
  })

  it('makes the same answer of a stream whatever byte a chunk ends at, in both directions', () => {
    const make = (path: string) => (path.startsWith('claude-code') ? new AnthropicToChatStream('m', { includeUsage: true }) : new ChatToAnthropicStream('m'))
    for (const path of streams) {
      const text = answer(path).body
      const whole = make(path)
      const expected = same(whole.feed(text) + whole.end())
      for (let at = 1; at < text.length; at += 3) {
        const cut = make(path)
        assert.equal(same(cut.feed(text.slice(0, at)) + cut.feed(text.slice(at)) + cut.end()), expected, `${path} cut at ${at}`)
      }
    }
  })
})

describe('a tool’s request in the model’s API', () => {
  it('makes Claude Code’s request one for a model that speaks OpenAI’s chat API', () => {
    const body = request('claude-code/005-request.json')
    const chat = anthropicToChat(body, 'DeepSeek-V4.1-Flash-1017')
    const messages = chat.messages as Obj[]
    assert.deepEqual(messages.map((m) => m.role), ['system', 'user', 'system', 'assistant', 'tool', 'system'])
    const call = (messages[3]!.tool_calls as { id: string; function: { name: string; arguments: string } }[])[0]!
    assert.equal(call.function.name, 'Read')
    assert.deepEqual(JSON.parse(call.function.arguments), { file_path: '/home/someone/notes.txt' })
    assert.equal(messages[4]!.tool_call_id, call.id, 'the result answers its call')
    assert.match(String(messages[4]!.content), /The number is 4817/)
    const tools = (chat.tools as { function: { name: string } }[]).map((t) => t.function.name)
    assert.ok(tools.includes('Read') && tools.includes('mcp__claude_ai_Claude_Docs__batch'), 'its tools, and those it gave as it went')
    assert.deepEqual([chat.max_tokens, chat.stream, chat.stream_options], [32_768, true, { include_usage: true }], 'what Claude asks for, within what other models write')
    for (const left of ['thinking', 'context_management', 'output_config', 'system']) assert.equal(left in chat, false, `${left} doesn’t cross`)
  })

  it('makes OpenCode’s request one for Claude, in turns, its cache marked, its tools as Claude takes them', () => {
    const body = request('opencode/003-request.json')
    const claude = chatToAnthropic(body, 'claude-sonnet-5-5')
    const messages = claude.messages as { role: string; content: Obj[] }[]
    assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user'])
    const use = messages[1]!.content.find((b) => b.type === 'tool_use')!
    assert.equal(use.name, 'read')
    const result = messages[2]!.content.find((b) => b.type === 'tool_result')!
    assert.equal(result.tool_use_id, use.id)
    assert.match(String(result.content), /The number is 2093/)
    assert.equal(messages[1]!.content.some((b) => b.type === 'thinking'), false, 'another model’s thinking doesn’t go to Claude')
    assert.equal(claude.max_tokens, body.max_completion_tokens)
    assert.ok((claude.tools as Obj[]).every((t) => typeof t.name === 'string' && typeof t.input_schema === 'object'))
    const marks = JSON.stringify(claude).match(/"cache_control"/g) ?? []
    assert.ok(marks.length >= 2 && marks.length <= 4, `cache marks: ${marks.length}`)
    assert.equal((claude.system as Obj[]).length, 1)
  })
})

/** The hub, with a stand-in provider that answers with a recorded answer, cut into small pieces. */
async function hubWith(model: { name: string; api: 'anthropic' | 'openai-chat' }) {
  let next: { status: number; type: string; body: string } = { status: 200, type: 'application/json', body: '{}' }
  const seen: { path: string; body: Obj }[] = []
  const provider = createServer((req: IncomingMessage, res) => {
    let text = ''
    req.on('data', (chunk: Buffer) => { text += chunk })
    req.on('end', async () => {
      seen.push({ path: req.url ?? '', body: JSON.parse(text || '{}') as Obj })
      res.writeHead(next.status, { 'content-type': next.type })
      const bytes = Buffer.from(next.body)
      for (let at = 0; at < bytes.length; at += 7) {
        res.write(bytes.subarray(at, at + 7))
        if (at % 700 === 0) await new Promise((done) => setImmediate(done))
      }
      res.end()
    })
  })
  await new Promise<void>((done) => provider.listen(0, '127.0.0.1', done))
  const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`
  const kv = new MemoryKV()
  const sealer = new Sealer('x')
  const inference = await new Inference({ kv, sealer }).load()
  await inference.add('root', { kind: 'compatible', name: 'Lab', baseUrl: `${providerUrl}/v1`, key: 'lab-key' }, { admin: true, binder: 'test', manager: true })
  await inference.addModel('lab', model, { admin: true, binder: 'test', manager: true })
  const brain = await new BrainSettingsStore(kv, sealer, {}).load()
  brain.useInference(inference)
  const hub = new Hub(new MemoryLog())
  const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: new Date().toISOString(), runner: { ...defaultRunner, tool: 'claude' }, model: `lab/${model.name}` }
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent }])
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const actions = new Actions(hub, github)
  const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), cloud: { run: () => undefined } }
  const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space: space as never }]), { auth, brain, inference }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const token = await auth.issueAgentToken('a1', 'test')
  return {
    url, token, seen,
    answers: (recorded: { status: number; type: string; body: string }) => { next = recorded },
    claude: () => new Anthropic({ baseURL: `${url}/api/model/anthropic`, apiKey: token, maxRetries: 0 }),
    openai: () => new OpenAI({ baseURL: `${url}/api/model/openai/v1`, apiKey: token, maxRetries: 0 }),
    close: async () => { await app.close(); await new Promise<void>((done) => provider.close(() => done())) },
  }
}

describe('Claude Code on a model that speaks OpenAI’s chat API, through the hub', () => {
  it('gets DeepSeek’s tool call, read by Anthropic’s SDK, from Claude Code’s own request', async () => {
    const set = await hubWith({ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' })
    try {
      set.answers(answer('opencode/001-response.txt'))
      const message = await set.claude().messages.stream(request('claude-code/004-request.json') as never).finalMessage()
      const use = message.content.find((b) => b.type === 'tool_use')
      assert.ok(use && use.type === 'tool_use')
      assert.deepEqual([use.name, use.input], ['read', { path: 'notes.txt' }])
      assert.deepEqual([message.stop_reason, message.usage.input_tokens, message.usage.output_tokens], ['tool_use', 11393, 38])
      const asked = set.seen.at(-1)!
      assert.equal(asked.path, '/v1/chat/completions')
      assert.equal(asked.body.model, 'DeepSeek-V4.1-Flash-1017')
      assert.ok((asked.body.tools as unknown[]).length >= 12)
    } finally {
      await set.close()
    }
  })

  it('gets what DeepSeek thought as Claude’s thinking, and its answer as text', async () => {
    const set = await hubWith({ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' })
    try {
      set.answers(answer('deepseek/reasoning-response.txt'))
      const message = await set.claude().messages.stream({ model: 'claude-haiku-5-5', max_tokens: 2000, messages: [{ role: 'user', content: 'What is 17 times 23?' }] }).finalMessage()
      const kinds = message.content.map((b) => b.type)
      assert.deepEqual(kinds, ['thinking', 'text'])
      assert.ok(message.content[0]!.type === 'thinking' && message.content[0]!.thinking.length > 10)
      assert.ok(message.content[1]!.type === 'text' && /391/.test(message.content[1]!.text))
    } finally {
      await set.close()
    }
  })

  it('gets a whole answer whole, and a guess at count_tokens without asking the model', async () => {
    const set = await hubWith({ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' })
    try {
      set.answers(answer('deepseek/whole-response.txt'))
      const message = await set.claude().messages.create({ model: 'x', max_tokens: 500, messages: [{ role: 'user', content: 'Read notes.txt.' }], tools: [{ name: 'read', description: 'Reads a file.', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }] })
      assert.deepEqual(message.content.map((b) => b.type), ['text', 'tool_use'])
      assert.equal(message.stop_reason, 'tool_use')
      const before = set.seen.length
      const counted = await set.claude().messages.countTokens(request('claude-code/005-request.json') as never)
      assert.ok(counted.input_tokens > 1000)
      assert.equal(set.seen.length, before, 'the model wasn’t asked')
    } finally {
      await set.close()
    }
  })

  it('says a conversation too long for the model as Claude’s “prompt is too long”, and too many requests as a rate limit', async () => {
    const set = await hubWith({ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' })
    try {
      set.answers({ status: 400, type: 'application/json', body: JSON.stringify({ error: { message: 'This model’s maximum context length is 131072 tokens. However, you requested 150000 tokens.', type: 'invalid_request_error', code: 'context_length_exceeded' } }) })
      await assert.rejects(set.claude().messages.create({ model: 'x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }), (error: Error & { status?: number }) => error.status === 400 && /prompt is too long: This model’s maximum context length/.test(error.message))
      set.answers({ status: 429, type: 'application/json', body: JSON.stringify({ error: { message: 'Requests to this deployment have exceeded its rate limit.' } }) })
      await assert.rejects(set.claude().messages.create({ model: 'x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }), (error: Error) => error instanceof Anthropic.RateLimitError)
    } finally {
      await set.close()
    }
  })
})

describe('OpenCode on Claude, through the hub', () => {
  it('gets Claude’s tool call, read by OpenAI’s SDK, from OpenCode’s own request', async () => {
    const set = await hubWith({ name: 'claude-sonnet-5-5', api: 'anthropic' })
    try {
      set.answers(answer('claude-code/004-response.txt'))
      const completion = await set.openai().chat.completions.stream(request('opencode/003-request.json') as never).finalChatCompletion()
      const call = completion.choices[0]!.message.tool_calls![0]!
      assert.ok(call.type === 'function')
      assert.equal(call.function.name, 'Read')
      assert.match(String((JSON.parse(call.function.arguments) as { file_path: string }).file_path), /notes\.txt$/)
      assert.equal(completion.choices[0]!.finish_reason, 'tool_calls')
      const asked = set.seen.at(-1)!
      assert.equal(asked.path, '/v1/messages')
      assert.equal(asked.body.model, 'claude-sonnet-5-5')
      assert.ok(Array.isArray(asked.body.system))
    } finally {
      await set.close()
    }
  })

  it('gets Claude’s answer as text, with what it used', async () => {
    const set = await hubWith({ name: 'claude-sonnet-5-5', api: 'anthropic' })
    try {
      set.answers(answer('claude-code/005-response.txt'))
      const chunks: { usage?: { prompt_tokens: number } | null }[] = []
      const stream = await set.openai().chat.completions.create({ model: 'x', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'Say the number.' }] })
      let text = ''
      for await (const chunk of stream) {
        chunks.push(chunk)
        text += chunk.choices[0]?.delta.content ?? ''
      }
      assert.equal(text, '4817')
      assert.ok((chunks.at(-1)?.usage?.prompt_tokens ?? 0) > 0)
    } finally {
      await set.close()
    }
  })
})

describe('what translation keeps the same', () => {
  it('makes a tool call’s id one Claude Code takes, the same every time, and keeps one that is already', () => {
    assert.equal(toolId('toolu_016JqrccaPbKBCBPXvPSGja7', 'x'), 'toolu_016JqrccaPbKBCBPXvPSGja7')
    const kimi = toolId('functions.read:0', 'x')
    assert.match(kimi, /^functions_read_0_[0-9a-f]{8}$/)
    assert.equal(toolId('functions.read:0', 'x'), kimi)
    assert.notEqual(toolId('functions.read:1', 'x'), kimi)
  })

  it('says each kind of error as each tool’s API does', () => {
    assert.deepEqual(translatedError('openai', 400, '{"type":"error","error":{"type":"invalid_request_error","message":"prompt is too long: 210000 tokens > 200000 maximum"}}'), { error: { message: 'prompt is too long: 210000 tokens > 200000 maximum', type: 'invalid_request_error', code: 'context_length_exceeded' } })
    assert.equal((translatedError('anthropic', 529, 'Overloaded') as { error: { type: string } }).error.type, 'overloaded_error')
    assert.ok(estimateTokens({ messages: [{ role: 'user', content: 'x'.repeat(400) }] }) >= 100)
  })
})
