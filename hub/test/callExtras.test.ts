import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { OpenAICompatibleModel } from '../src/brain/models.ts'
import { runLoop, type LoopTurn, type Tool } from '../../shared/agent.ts'
import { fitted } from '../../shared/fitting.ts'
import { chatBody, readChat, sendAll, sentAfter, stepFrom, type ChatAnswer } from '../../shared/openaiStep.ts'

// Gemini, asked in OpenAI's chat API, puts a thought signature on the first tool call of each step
// (`extra_content.google.thought_signature`) and refuses the next step when a call comes back without it: a Gemini 3
// model with "Function call … is missing a thought_signature". An agent's steps dropped it, so its second step failed.

const signature = (sig: string) => ({ google: { thought_signature: sig } })
const tools = [{ name: 'read_file', description: 'Reads a file.', input: { type: 'object', properties: { path: { type: 'string' } } } }]

describe('what a server puts on a call besides OpenAI’s fields', () => {
  const answer: ChatAnswer = {
    choices: [{ message: { content: '', tool_calls: [{ id: 'c1', function: { name: 'read_file', arguments: '{"path":"a.ts"}' }, extra_content: signature('sig-A') }, { id: 'c2', function: { name: 'read_file', arguments: '{"path":"b.ts"}' } }] }, finish_reason: 'tool_calls' }],
  }

  it('is kept with the step and sent back on the same call, as it came', () => {
    const step = stepFrom(answer)
    assert.deepEqual(step.calls, [{ id: 'c1', name: 'read_file', input: { path: 'a.ts' } }, { id: 'c2', name: 'read_file', input: { path: 'b.ts' } }])
    assert.deepEqual(step.raw, { calls: { c1: signature('sig-A') } })
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go.' }, { role: 'assistant', text: '', calls: step.calls, raw: step.raw }, { role: 'tool', results: [{ id: 'c1', name: 'read_file', text: 'x' }, { id: 'c2', name: 'read_file', text: 'y' }] }]
    const sent = chatBody('gemini-3-pro', { system: 'Work.', turns, tools })
    const calls = (sent.messages[2] as { tool_calls: Record<string, unknown>[] }).tool_calls
    assert.deepEqual(calls[0].extra_content, signature('sig-A'))
    assert.equal('extra_content' in calls[1], false, 'a call that came without one goes back without one')
  })

  it('goes with reasoning when both came, and stays when the reasoning is cut to make room', () => {
    const step = stepFrom({ choices: [{ message: { content: '', reasoning_content: 'Look at a.ts first.', tool_calls: answer.choices![0].message!.tool_calls }, finish_reason: 'tool_calls' }] })
    assert.deepEqual(step.raw, { reasoning: 'Look at a.ts first.', calls: { c1: signature('sig-A') } })
    const big = 'x'.repeat(3000)
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go.' }, { role: 'assistant', text: '', calls: step.calls, raw: step.raw }, ...Array.from({ length: 8 }, (_, i): LoopTurn => ({ role: 'tool', results: [{ id: `r${i}`, name: 'read_file', text: big }] }))]
    const cut = fitted(turns, 12_000)
    assert.deepEqual(cut[1], { role: 'assistant', text: '', calls: step.calls, raw: { calls: { c1: signature('sig-A') } } })
  })

  it('is left out where calls are written in words, and for good when a server refuses it', () => {
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go.' }, { role: 'assistant', text: '', calls: [{ id: 'c1', name: 'read_file', input: {} }], raw: { calls: { c1: signature('s') } } }]
    assert.equal(JSON.stringify(chatBody('m', { system: '', turns, tools }, { ...sendAll, tools: false })).includes('extra_content'), false)
    const after = sentAfter(sendAll, 'The model server at x answered 400. Unknown field: messages[1].tool_calls[0].extra_content')
    assert.equal(after?.extras, false)
    assert.equal(JSON.stringify(chatBody('m', { system: '', turns, tools }, after)).includes('extra_content'), false)
  })
})

/** A stand-in for Gemini's OpenAI-style endpoint: a call, then an answer, refusing a call sent back without its signature. */
async function gemini() {
  const seen: Record<string, unknown>[] = []
  const server: Server = createServer((request, out) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      const body = JSON.parse(raw) as { stream?: boolean; messages: { role: string; tool_calls?: { function: { name: string }; extra_content?: { google?: { thought_signature?: string } } }[] }[] }
      seen.push(body)
      const missing = body.messages.flatMap((m) => m.tool_calls?.slice(0, 1) ?? []).find((call) => call.extra_content?.google?.thought_signature !== 'sig-1')
      if (missing) {
        out.writeHead(400, { 'content-type': 'application/json' })
        out.end(JSON.stringify([{ error: { code: 400, message: `Function call \`${missing.function.name}\` in the 2. content block is missing a \`thought_signature\`.`, status: 'INVALID_ARGUMENT' } }]))
        return
      }
      const first = !body.messages.some((m) => m.role === 'tool')
      const chunks = first
        ? [
          { choices: [{ delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'fn-1', type: 'function', function: { name: 'read_file', arguments: '' }, extra_content: signature('sig-1') }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":"src/header.ts"}' } }] }, finish_reason: 'tool_calls' }] },
        ]
        : [{ choices: [{ delta: { role: 'assistant', content: 'It is red.' }, finish_reason: 'stop' }] }]
      if (body.stream) {
        out.writeHead(200, { 'content-type': 'text/event-stream' })
        out.end(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n')
        return
      }
      const message = first ? { role: 'assistant', content: null, tool_calls: [{ id: 'fn-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/header.ts"}' }, extra_content: signature('sig-1') }] } : { role: 'assistant', content: 'It is red.' }
      out.writeHead(200, { 'content-type': 'application/json' })
      out.end(JSON.stringify({ choices: [{ message, finish_reason: first ? 'tool_calls' : 'stop' }] }))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta/openai`, seen, close: () => new Promise<void>((done) => server.close(() => done())) }
}

const readFile: Tool = { spec: tools[0], run: async () => 'color: red' }

describe('an agent on Gemini through its OpenAI-style endpoint', () => {
  for (const watched of [false, true]) {
    it(`gets past its first tool call, ${watched ? 'its reply streamed to someone watching' : 'its reply whole'}`, async () => {
      const server = await gemini()
      try {
        const model = new OpenAICompatibleModel({ baseURL: server.url, model: 'gemini-3-pro-preview', apiKey: 'test-key' })
        const outcome = await runLoop({ model, system: 'Work.', ask: 'What colour is the header?', tools: [readFile], ...(watched ? { on: () => undefined } : {}), limits: { steps: 4 } })
        assert.equal(outcome.text, 'It is red.')
        assert.equal(server.seen.length, 2, 'no refusal on the way')
        assert.equal(server.seen[0].stream, watched)
      } finally {
        await server.close()
      }
    })
  }
})

// OpenRouter gives a reasoning model's reasoning as blocks (`reasoning_details`: a Claude's signed thinking, a Gemini's
// encrypted thoughts) to be sent back unchanged with the calls they came with. As it streams, a block comes in pieces.

const streamOf = (chunks: unknown[]) => new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })

describe('a reasoning model’s blocks through OpenRouter', () => {
  const pieces = [
    { choices: [{ delta: { reasoning: 'Look ', reasoning_details: [{ type: 'reasoning.text', text: 'Look ', format: 'anthropic-claude-v1', index: 0 }] } }] },
    { choices: [{ delta: { reasoning: 'at a.ts.', reasoning_details: [{ type: 'reasoning.text', text: 'at a.ts.', index: 0 }] } }] },
    { choices: [{ delta: { reasoning_details: [{ type: 'reasoning.text', text: '', signature: 'sig-T', index: 0 }, { type: 'reasoning.encrypted', data: 'enc-1', index: 1 }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'toolu_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }] }, finish_reason: 'tool_calls' }] },
  ]
  const blocks = [{ type: 'reasoning.text', text: 'Look at a.ts.', format: 'anthropic-claude-v1', index: 0, signature: 'sig-T' }, { type: 'reasoning.encrypted', data: 'enc-1', index: 1 }]

  it('joins the pieces of each block as they stream, and sends the blocks back in place of the reasoning in words', async () => {
    const step = stepFrom(await readChat(streamOf(pieces)))
    assert.deepEqual(step.raw, { reasoning: 'Look at a.ts.', message: { reasoning_details: blocks } })
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go.' }, { role: 'assistant', text: step.text, calls: step.calls, raw: step.raw }, { role: 'tool', results: [{ id: 'toolu_1', name: 'read_file', text: 'x' }] }]
    const sent = chatBody('anthropic/claude-sonnet-5', { system: '', turns, tools }).messages[2] as Record<string, unknown>
    assert.deepEqual(sent.reasoning_details, blocks)
    assert.equal('reasoning_content' in sent, false)
    // Whole, the blocks are kept as they came.
    const whole = stepFrom({ choices: [{ message: { content: '', reasoning: 'Look at a.ts.', reasoning_details: blocks, tool_calls: [{ id: 'toolu_1', function: { name: 'read_file', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] })
    assert.deepEqual(whole.raw, { reasoning: 'Look at a.ts.', message: { reasoning_details: blocks } })
  })

  it('keeps only its encrypted blocks on an older turn cut to make room', () => {
    const big = 'x'.repeat(3000)
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go.' }, { role: 'assistant', text: '', calls: [{ id: 'toolu_1', name: 'read_file', input: {} }], raw: { reasoning: 'Look at a.ts.', message: { reasoning_details: blocks } } }, ...Array.from({ length: 8 }, (_, i): LoopTurn => ({ role: 'tool', results: [{ id: `r${i}`, name: 'read_file', text: big }] }))]
    assert.deepEqual((fitted(turns, 12_000)[1] as { raw?: unknown }).raw, { message: { reasoning_details: [blocks[1]] } })
    const onlyText: LoopTurn[] = [turns[0], { ...(turns[1] as Extract<LoopTurn, { role: 'assistant' }>), raw: { message: { reasoning_details: [blocks[0]] } } }, ...turns.slice(2)]
    assert.equal((fitted(onlyText, 12_000)[1] as { raw?: unknown }).raw, undefined)
  })
})
