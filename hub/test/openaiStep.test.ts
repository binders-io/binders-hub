import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chatBody, sendAll, sentAfter, stepFrom, type ChatAnswer } from '../../shared/openaiStep.ts'

// A step read from an OpenAI-style answer: its tool calls, or, when the server in front of the model didn't read them
// out of its text (GLM served without its tool parser), the ones it wrote in its own format.

const said = (content: string, tool_calls?: NonNullable<NonNullable<ChatAnswer['choices']>[number]['message']>['tool_calls']): ChatAnswer => ({ choices: [{ message: { content, tool_calls }, finish_reason: 'stop' }] })
const tools = ['send_challenge', 'get_task']

describe('tool calls a model wrote in its text', () => {
  it('reads GLM’s, as GLM5.3 on a Spark wrote one, each value as JSON when it reads as JSON', () => {
    const step = stepFrom(said('<tool_call>send_challenge<arg_key>card</arg_key><arg_value>set-4</arg_value><arg_key>failed</arg_key><arg_value>false</arg_value><arg_key>findings_summary</arg_key><arg_value>Partial review: acme-provider PR (#9) read file-by-file</arg_value><arg_key>findings</arg_key><arg_value>[{"kind":"bug"}]</arg_value></tool_call>'), tools)
    assert.equal(step.stop, 'tools')
    assert.equal(step.text, '')
    assert.deepEqual(step.calls.map((c) => [c.name, c.input]), [['send_challenge', { card: 'set-4', failed: false, findings_summary: 'Partial review: acme-provider PR (#9) read file-by-file', findings: [{ kind: 'bug' }] }]])
  })

  it('reads one cut off before its end, and Hermes’ or Qwen’s JSON, keeping what was said around them', () => {
    assert.deepEqual(stepFrom(said('<tool_call>get_task\n<arg_key>id</arg_key>\n<arg_value>card-1'), tools).calls.map((c) => c.input), [{ id: 'card-1' }])
    const step = stepFrom(said('Let me look.\n<tool_call>\n{"name": "get_task", "arguments": {"id": "c1"}}\n</tool_call>'), tools)
    assert.deepEqual([step.text, step.stop, step.calls.map((c) => [c.name, c.input])], ['Let me look.', 'tools', [['get_task', { id: 'c1' }]]])
  })

  it('leaves a call to a tool it wasn’t given as what it said, and takes the server’s own tool calls over its text', () => {
    const unknown = stepFrom(said('<tool_call>rm_everything<arg_key>path</arg_key><arg_value>/</arg_value></tool_call>'), tools)
    assert.deepEqual([unknown.calls, unknown.stop], [[], 'end'])
    assert.match(unknown.text, /rm_everything/)
    const both = stepFrom(said('<tool_call>get_task<arg_key>id</arg_key><arg_value>x</arg_value></tool_call>', [{ id: 'k1', function: { name: 'get_task', arguments: '{"id":"real"}' } }]), tools)
    assert.deepEqual(both.calls, [{ id: 'k1', name: 'get_task', input: { id: 'real' } }])
  })
})

describe('a server that won’t take tools in the request', () => {
  it('is told by its own words: vLLM’s without its tool parser, llama.cpp’s without --jinja, Ollama’s for a model with none', () => {
    for (const said of [
      'The model server answered 400. It said: "auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set',
      'tools param requires --jinja flag',
      'registry.ollama.ai/library/gemma:2b does not support tools',
      'This model doesn’t support function calling.',
      'Tool calling is not supported for this model',
    ]) assert.equal(sentAfter(sendAll, said)?.tools, false, said)
    // A conversation the server reads wrong isn't a server without tools.
    assert.equal(sentAfter(sendAll, "messages with role 'tool' must be a response to a preceeding message with 'tool_calls'"), undefined)
    assert.equal(sentAfter({ ...sendAll, tools: false }, 'tools param requires --jinja flag'), undefined, 'asked without them already')
  })

  it('has them in its instructions, its calls in what it said, and what they returned as a message', () => {
    const tools = [{ name: 'get_task', description: 'Reads a card.', input: { type: 'object', properties: { id: { type: 'string' } } } }]
    const body = chatBody('m', { system: 'Work.', tools, turns: [
      { role: 'user', text: 'Go.' },
      { role: 'assistant', text: '', calls: [{ id: 'call-text-0', name: 'get_task', input: { id: 'c1' } }] },
      { role: 'tool', results: [{ id: 'call-text-0', name: 'get_task', text: 'No such card.', failed: true }] },
    ] }, { ...sendAll, tools: false }) as unknown as { tools?: unknown; messages: { role: string; content: string | null }[] }
    assert.equal(body.tools, undefined)
    assert.match(body.messages[0].content!, /^Work\.\n\nYou have tools you call by writing a block/)
    assert.match(body.messages[0].content!, /- get_task: Reads a card\.\n  Its arguments \(JSON Schema\): \{"type":"object"/)
    assert.deepEqual(body.messages.slice(1).map((m) => [m.role, m.content]), [['user', 'Go.'], ['assistant', '<tool_call>\n{"name":"get_task","arguments":{"id":"c1"}}\n</tool_call>'], ['user', 'get_task failed: No such card.']])
    // What it wrote that way is read back as the call it was.
    assert.deepEqual(stepFrom(said(body.messages[2].content!), ['get_task']).calls.map((c) => [c.name, c.input]), [['get_task', { id: 'c1' }]])
  })
})

describe('how hard a model thinks, when its job says', () => {
  const turns = [{ role: 'user' as const, text: 'Go.' }]
  const effortOf = (body: unknown) => (body as { reasoning_effort?: string }).reasoning_effort

  it('asks for it as reasoning_effort, and leaves it out when no job says', () => {
    assert.equal(effortOf(chatBody('m', { system: 'Work.', turns, tools: [], effort: 'low' })), 'low')
    assert.equal('reasoning_effort' in chatBody('m', { system: 'Work.', turns, tools: [] }), false)
  })

  it('leaves a level the server refuses to its default, and asks for the others still: inferd takes low and high, not medium', () => {
    const inferd = 'The model server at 127.0.0.1:8300 answered 400. Unexpected reasoning effort medium. Supported efforts are xhigh, high, low and off.'
    const after = sentAfter(sendAll, inferd, 'medium')!
    assert.deepEqual(after.effortsRefused, ['medium'])
    assert.equal(effortOf(chatBody('m', { system: 'Work.', turns, tools: [], effort: 'medium' }, after)), undefined)
    assert.equal(effortOf(chatBody('m', { system: 'Work.', turns, tools: [], effort: 'low' }, after)), 'low')
    // Refused again for the same level: something else was wrong, and the field goes.
    assert.equal(sentAfter(after, inferd, 'medium')!.effort, false)
  })

  it('leaves it out for good when the server takes no effort at all', () => {
    const after = sentAfter(sendAll, 'Unrecognized request argument supplied: reasoning_effort', 'high')!
    assert.equal(after.effort, false)
    assert.equal(after.reasoning, true, 'its reasoning still goes back')
    assert.equal(effortOf(chatBody('m', { system: 'Work.', turns, tools: [], effort: 'high' }, after)), undefined)
  })
})
