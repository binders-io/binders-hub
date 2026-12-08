import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OpenAICompatibleModel } from '../src/brain/models.ts'
import { responsesOnly } from '../src/agent/endpoint.ts'
import { responsesBody, stepFromResponse, type ResponsesAnswer, type ResponsesItem } from '../../shared/openaiResponses.ts'
import type { LoopTurn } from '../../shared/agent.ts'

// OpenAI's newer models (GPT-5's Codex, the o-series) are asked in its Responses API, which the hub's catalogue marks
// them as taking. An agent's step with one was asked in the chat API, which they refuse; now it's asked in theirs, with
// its encrypted reasoning sent back, its reply as it comes, and what a server refuses left out the next time.

const tools = [{ name: 'read_file', description: 'Reads a file.', input: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] } }]

const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'gAAA…' }
const called = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'read_file', arguments: '{"path":"src/header.ts"}', status: 'completed' }
const said = (text: string) => ({ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] })
const response = (output: ResponsesItem[], extra: Record<string, unknown> = {}): ResponsesAnswer => ({ id: 'resp_1', object: 'response', status: 'completed', model: 'gpt-5.5-codex', output, usage: { input_tokens: 120, output_tokens: 30 }, ...extra }) as ResponsesAnswer

/** A stand-in for OpenAI: answers /responses with what `reply` returns, as events when it's asked to stream. */
async function standIn(reply: (body: Record<string, unknown>) => { status?: number; body: unknown }) {
  const seen: { path: string; body: Record<string, unknown> }[] = []
  const server: Server = createServer((request, out) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as Record<string, unknown>
      seen.push({ path: request.url ?? '', body })
      const answer = reply(body)
      if (body.stream === true && (answer.status ?? 200) === 200) {
        const whole = answer.body as { output: { type: string; content?: { text: string }[] }[] }
        const event = (data: Record<string, unknown>) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`
        const pieces = whole.output.filter((item) => item.type === 'message').flatMap((item) => item.content!.map((part) => part.text)).flatMap((text) => [text.slice(0, 4), text.slice(4)])
        out.writeHead(200, { 'content-type': 'text/event-stream' })
        out.end(event({ type: 'response.created', response: { ...whole, status: 'in_progress', output: [] } }) + event({ type: 'response.reasoning_summary_text.delta', delta: 'Looking for the header.' }) + pieces.map((delta) => event({ type: 'response.output_text.delta', delta })).join('') + event({ type: 'response.completed', response: whole }))
        return
      }
      out.writeHead(answer.status ?? 200, { 'content-type': 'application/json' })
      out.end(JSON.stringify(answer.body))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, close: () => new Promise<void>((done) => server.close(() => done())) }
}

describe('a step in OpenAI’s Responses API', () => {
  it('sends the conversation as items, and its own items back as they came, reasoning and all', () => {
    const turns: LoopTurn[] = [
      { role: 'user', text: 'Make the header green.' },
      { role: 'assistant', text: '', calls: [{ id: 'call_1', name: 'read_file', input: { path: 'src/header.ts' } }], raw: { responses: [reasoning, called] } },
      { role: 'tool', results: [{ id: 'call_1', name: 'read_file', text: 'color: red' }] },
      { role: 'user', text: 'People wrote: use the brand green.' },
    ]
    const body = responsesBody('gpt-5.5-codex', { system: 'Work in the repo.', turns, tools })
    assert.equal(body.instructions, 'Work in the repo.')
    assert.equal(body.store, false)
    assert.deepEqual(body.include, ['reasoning.encrypted_content'])
    assert.equal(body.max_output_tokens, 32_000)
    assert.deepEqual(body.input, [
      { role: 'user', content: 'Make the header green.' },
      reasoning,
      called,
      { type: 'function_call_output', call_id: 'call_1', output: 'color: red' },
      { role: 'user', content: 'People wrote: use the brand green.' },
    ])
    assert.deepEqual(body.tools, [{ type: 'function', name: 'read_file', description: 'Reads a file.', parameters: tools[0].input }])
    assert.equal('reasoning' in body, false, 'its effort is the model’s own, when no job says')
    assert.deepEqual(responsesBody('gpt-5.5-codex', { system: 'Work.', turns, tools, effort: 'low' }).reasoning, { effort: 'low' })

    // Sent without reasoning, its step goes as plain words and calls: its own items name the reasoning they came with.
    const plain = responsesBody('gpt-5.5-codex', { system: 'Work.', turns, tools }, { reasoning: false, stream: false, effort: true })
    assert.equal('include' in plain, false)
    assert.deepEqual(plain.input[1], { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"src/header.ts"}' })
  })

  it('reads what the model said, the calls it made, why it stopped, and keeps all it gave', () => {
    const step = stepFromResponse(response([reasoning, said('Reading it.'), called]))
    assert.deepEqual({ text: step.text, calls: step.calls, stop: step.stop, usage: step.usage }, { text: 'Reading it.', calls: [{ id: 'call_1', name: 'read_file', input: { path: 'src/header.ts' } }], stop: 'tools', usage: { in: 120, out: 30 } })
    assert.deepEqual(step.raw, { responses: [reasoning, said('Reading it.'), called] })
    assert.equal(stepFromResponse(response([said('So far')], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } })).stop, 'length')
    assert.equal(stepFromResponse(response([], { status: 'incomplete', incomplete_details: { reason: 'content_filter' } })).stop, 'refused')
    assert.deepEqual(stepFromResponse(response([{ ...called, arguments: '{not json' }])).calls[0].input, { unreadable: '{not json' })
  })

  it('asks a model the catalogue marks as Responses-only in that API, at /responses', async () => {
    const server = await standIn(() => ({ body: response([reasoning, said('Done.')]) }))
    try {
      const model = new OpenAICompatibleModel({ baseURL: server.url, model: 'gpt-5.5-codex', apiKey: 'sk-test', api: 'responses' })
      const step = await model.step!({ system: 'Work.', turns: [{ role: 'user', text: 'Go.' }], tools })
      assert.equal(server.seen[0].path, '/v1/responses')
      assert.equal(server.seen[0].body.stream, false, 'whole, with no one watching')
      assert.deepEqual({ text: step.text, stop: step.stop }, { text: 'Done.', stop: 'end' })
    } finally {
      await server.close()
    }
  })

  it('gives its reply as it comes to someone watching, its reasoning’s summary first', async () => {
    const server = await standIn(() => ({ body: response([reasoning, said('Made it green.')]) }))
    try {
      const model = new OpenAICompatibleModel({ baseURL: server.url, model: 'gpt-5.5-codex', apiKey: 'sk-test', api: 'responses' })
      const pieces: { kind: string; text: string }[] = []
      const step = await model.step!({ system: 'Work.', turns: [{ role: 'user', text: 'Go.' }], tools, onDelta: (piece) => pieces.push(piece) })
      assert.equal(server.seen[0].body.stream, true)
      assert.deepEqual(pieces, [{ kind: 'reasoning', text: 'Looking for the header.' }, { kind: 'text', text: 'Made' }, { kind: 'text', text: ' it green.' }])
      assert.equal(step.text, 'Made it green.')
      assert.deepEqual(step.raw, { responses: [reasoning, said('Made it green.')] })
    } finally {
      await server.close()
    }
  })

  it('asks again without what a server refused, and keeps to that', async () => {
    const server = await standIn((body) => (body.include ? { status: 400, body: { error: { message: 'Unknown parameter: include' } } } : { body: response([said('Fine.')]) }))
    try {
      const model = new OpenAICompatibleModel({ baseURL: server.url, model: 'some-model', api: 'responses' })
      assert.equal((await model.step!({ system: 'Work.', turns: [{ role: 'user', text: 'Go.' }], tools })).text, 'Fine.')
      await model.step!({ system: 'Work.', turns: [{ role: 'user', text: 'Again.' }], tools })
      assert.deepEqual(server.seen.map((s) => 'include' in s.body), [true, false, false])
    } finally {
      await server.close()
    }
  })

  it('answers the Brain’s own questions in that API too', async () => {
    const server = await standIn(() => ({ body: response([said('{"kind":"none","title":""}')]) }))
    try {
      const model = new OpenAICompatibleModel({ baseURL: server.url, model: 'gpt-5.5-codex', apiKey: 'sk-test', api: 'responses' })
      await model.sortMoment('We should ship on Friday.')
      const asked = server.seen.at(-1)!
      assert.equal(asked.path, '/v1/responses')
      assert.equal(typeof asked.body.instructions, 'string')
      assert.deepEqual((asked.body.input as { role: string }[]).map((m) => m.role), ['user'])
    } finally {
      await server.close()
    }
  })

  it('is how an agent’s own endpoint at OpenAI or Azure is asked for those models, and no other server', () => {
    const at = (baseUrl: string, model: string) => responsesOnly({ kind: 'openai', baseUrl, model, takes: { cards: true, chats: true, debriefs: true, challenges: true } })
    assert.equal(at('https://api.openai.com/v1', 'gpt-5.5-codex'), true)
    assert.equal(at('https://acme.openai.azure.com/openai/v1', 'o4-mini'), true)
    assert.equal(at('https://api.openai.com/v1', 'gpt-4.1'), false)
    assert.equal(at('http://127.0.0.1:8300/v1', 'gpt-5.5-codex'), false)
    assert.equal(at('not an address', 'gpt-5.5-codex'), false)
  })
})
