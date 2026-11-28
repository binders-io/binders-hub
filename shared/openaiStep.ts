import type { LoopTurn, Step, ToolSpec } from './agent.ts'

// One step of the loop (agent.ts) as OpenAI's chat API takes it, and as the servers that speak it do: Azure's and
// Foundry's, vLLM, Ollama, LM Studio, a proxy in front of any of them. Only the shapes are here, what's sent and what
// comes back, so the hub and a runner each ask their own way, with their own key, and read the answer the same.

/** What's sent for a step: the conversation so far as messages, and the tools as functions. */
export function chatBody(model: string, { system, turns, tools }: { system: string; turns: LoopTurn[]; tools: ToolSpec[] }) {
  const messages: Record<string, unknown>[] = [{ role: 'system', content: system }]
  for (const turn of turns) {
    if (turn.role === 'user') messages.push({ role: 'user', content: turn.text })
    else if (turn.role === 'assistant') messages.push({ role: 'assistant', content: turn.text || null, ...(turn.calls.length ? { tool_calls: turn.calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) } })) } : {}) })
    else for (const result of turn.results) messages.push({ role: 'tool', tool_call_id: result.id, content: result.failed ? `It failed: ${result.text}` : result.text })
  }
  return { model, stream: false, messages, ...(tools.length ? { tools: tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input } })) } : {}) }
}

/** What such a server answers with, as far as a step reads it. */
export interface ChatAnswer {
  choices?: { message?: { content?: string | null; tool_calls?: { id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
  model?: string
}

/**
 * Tool calls a model wrote in its answer's text, in its own format, when the server in front of it didn't read them out
 * into tool_calls (one serving GLM without its tool parser, say): GLM's `<tool_call>name<arg_key>k</arg_key><arg_value>v
 * </arg_value></tool_call>` and Hermes' or Qwen's `<tool_call>{"name": …, "arguments": {…}}</tool_call>`. Only names of
 * the tools it was given; a value that reads as JSON is taken as that, else as text. What's left is what it said.
 */
export function callsInText(text: string, tools: string[]): { text: string; calls: { name: string; input: Record<string, unknown> }[] } {
  const calls: { name: string; input: Record<string, unknown> }[] = []
  const value = (v: string) => { try { return JSON.parse(v) as unknown } catch { return v } }
  const rest = text.replace(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g, (whole, body: string) => {
    const inside = body.trim()
    if (inside.startsWith('{')) {
      try {
        const said = JSON.parse(inside) as { name?: unknown; arguments?: unknown; parameters?: unknown }
        const input = typeof said.arguments === 'string' ? value(said.arguments) : said.arguments ?? said.parameters ?? {}
        if (typeof said.name === 'string' && tools.includes(said.name) && input && typeof input === 'object') {
          calls.push({ name: said.name, input: input as Record<string, unknown> })
          return ''
        }
      } catch { /* not JSON after all: left as it was said */ }
      return whole
    }
    const name = /^[^<\s]+/.exec(inside)?.[0] ?? ''
    if (!tools.includes(name)) return whole
    const input: Record<string, unknown> = {}
    for (const m of inside.matchAll(/<arg_key>([\s\S]*?)<\/arg_key>\s*<arg_value>([\s\S]*?)(?:<\/arg_value>|$)/g)) input[m[1].trim()] = value(m[2].trim())
    calls.push({ name, input })
    return ''
  })
  return { text: rest.trim(), calls }
}

/** The step in an answer: what the model said, without its thinking, and the tools it wants run. */
export function stepFrom(answer: ChatAnswer | undefined, tools: string[] = []): Step {
  const choice = answer?.choices?.[0]
  const said = (choice?.message?.content ?? '').replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*?<\/think>/, '').trim()
  const read = (choice?.message?.tool_calls ?? []).flatMap((call, n) => {
    if (!call.function?.name) return []
    let input: unknown = {}
    // What a model wrote for a tool's arguments may not be JSON: the tool is then called with them as they are, and says so.
    try { input = call.function.arguments ? JSON.parse(call.function.arguments) : {} } catch { input = { unreadable: call.function.arguments } }
    return [{ id: call.id || `call-${n}`, name: call.function.name, input }]
  })
  // None read out by its server: the ones it wrote in its text, in its own format.
  const written = read.length || !said.includes('<tool_call>') ? undefined : callsInText(said, tools)
  const calls = written ? written.calls.map((call, n) => ({ id: `call-text-${n}`, ...call })) : read
  const text = written ? written.text : said
  const stop: Step['stop'] = choice?.finish_reason === 'content_filter' ? 'refused' : choice?.finish_reason === 'length' ? 'length' : calls.length ? 'tools' : 'end'
  return { text, calls, stop, ...(answer?.usage ? { usage: { in: answer.usage.prompt_tokens ?? 0, out: answer.usage.completion_tokens ?? 0 } } : {}) }
}
