import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { stepFrom, type ChatAnswer } from '../../shared/openaiStep.ts'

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
