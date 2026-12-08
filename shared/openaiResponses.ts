import type { LoopTurn, Step, ToolSpec } from './agent.ts'
import type { Effort } from './changeSet.ts'
import { replyMost, type Delta } from './openaiStep.ts'

// One step of the loop (agent.ts) as OpenAI's Responses API takes it: the API OpenAI's newer models are asked in (GPT-5
// and its Codex models, the o-series), at OpenAI and in Azure, and that some servers speak besides the chat API. Like
// openaiStep.ts, only the shapes are here: what's sent, and how what comes back is read.
//
// Nothing is kept on the server (store: false). A reasoning model's reasoning comes back encrypted, and goes back with
// the rest of what it said at the next step, as the API wants it, so it carries on from its own thinking.

/** What a step sends besides the conversation, as far as a server takes it (`responsesSentAfter`). */
export interface ResponsesSent {
  /** Its reasoning back, encrypted, to send again with what it said. */
  reasoning: boolean
  /** Asked for as it's written (server-sent events); a server that refuses it, all at once. */
  stream: boolean
  /** The effort it's asked to think with (`reasoning.effort`), when one is given; a server that refuses it, none. */
  effort: boolean
}
export const responsesSendAll: ResponsesSent = { reasoning: true, stream: true, effort: true }

/** What to send next after a server refused a request for something in it, or undefined when it was something else. */
export function responsesSentAfter(sent: ResponsesSent, refusal: string): ResponsesSent | undefined {
  // Before reasoning: "reasoning.effort" names both.
  if (sent.effort && /effort/i.test(refusal)) return { ...sent, effort: false }
  if (sent.reasoning && /include|encrypted|reasoning/i.test(refusal)) return { ...sent, reasoning: false }
  if (sent.stream && /stream/i.test(refusal)) return { ...sent, stream: false }
  return undefined
}

/** One item of a response's output, or of a request's input. */
export interface ResponsesItem {
  type?: string
  id?: string
  role?: string
  call_id?: string
  name?: string
  arguments?: string
  content?: { type?: string; text?: string }[] | string
  [more: string]: unknown
}

/** The items a step of this API kept with what it said (`raw`), to send back as they came. */
export const responsesItems = (raw: unknown): ResponsesItem[] | undefined => {
  const items = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { responses?: unknown }).responses : undefined
  return Array.isArray(items) ? (items as ResponsesItem[]) : undefined
}

/** What's sent for a step: its instructions, the conversation so far as items, and the tools as functions. */
export function responsesBody(model: string, { system, turns, tools, effort }: { system: string; turns: LoopTurn[]; tools: ToolSpec[]; effort?: Effort }, sent: ResponsesSent = responsesSendAll) {
  const input: ResponsesItem[] = []
  for (const turn of turns) {
    if (turn.role === 'user') input.push({ role: 'user', content: turn.text })
    else if (turn.role === 'assistant') {
      // What it said as the API gave it, its reasoning among it; a step another kind of model took, or one sent without
      // its reasoning, as plain words and calls (its own items name the reasoning they came with).
      const own = responsesItems(turn.raw)
      if (own && (sent.reasoning || !own.some((item) => item.type === 'reasoning'))) input.push(...own)
      else {
        if (turn.text) input.push({ role: 'assistant', content: turn.text })
        for (const call of turn.calls) input.push({ type: 'function_call', call_id: call.id, name: call.name, arguments: JSON.stringify(call.input ?? {}) })
      }
    } else for (const result of turn.results) input.push({ type: 'function_call_output', call_id: result.id, output: result.failed ? `It failed: ${result.text}` : result.text })
  }
  return {
    model,
    instructions: system,
    input,
    store: false,
    ...(sent.reasoning ? { include: ['reasoning.encrypted_content'] } : {}),
    max_output_tokens: replyMost,
    ...(effort && sent.effort ? { reasoning: { effort } } : {}),
    stream: sent.stream,
    ...(tools.length ? { tools: tools.map((tool) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input })) } : {}),
  }
}

/** A response, whole. */
export interface ResponsesAnswer {
  status?: string
  incomplete_details?: { reason?: string } | null
  output?: ResponsesItem[]
  usage?: { input_tokens?: number; output_tokens?: number }
  model?: string
  error?: { message?: string } | null
}

/**
 * A server's answer to a step, whole: read from its events as they come when it streams (each piece of text or of its
 * reasoning's summary given to `onDelta` on the way), or as one JSON answer when it doesn't.
 */
export async function readResponses(response: Response, onDelta?: (delta: Delta) => void): Promise<ResponsesAnswer> {
  if (!/text\/event-stream/i.test(response.headers.get('content-type') ?? '') || !response.body) return (await response.json()) as ResponsesAnswer
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let whole: ResponsesAnswer | undefined
  const take = (data: string) => {
    if (!data || data === '[DONE]') return
    let event: { type?: string; delta?: unknown; response?: ResponsesAnswer; message?: string; error?: { message?: string } }
    try {
      event = JSON.parse(data)
    } catch {
      return
    }
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') onDelta?.({ kind: 'text', text: event.delta })
    else if ((event.type === 'response.reasoning_summary_text.delta' || event.type === 'response.reasoning_text.delta') && typeof event.delta === 'string') onDelta?.({ kind: 'reasoning', text: event.delta })
    else if ((event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') && event.response) whole = event.response
    else if (event.type === 'error') throw new Error(event.message ?? event.error?.message ?? 'The server stopped with an error.')
  }
  for (;;) {
    const { done, value } = await reader.read()
    buffer += decoder.decode(value, { stream: !done })
    // Events end with a blank line; each has its data on lines of their own.
    let end: number
    while ((end = buffer.search(/\r?\n\r?\n/)) >= 0) {
      const block = buffer.slice(0, end)
      buffer = buffer.slice(end).replace(/^\r?\n\r?\n/, '')
      take(block.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n'))
    }
    if (done) break
  }
  if (buffer.trim()) take(buffer.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n'))
  if (!whole) throw new Error('The server’s answer ended before it was whole.')
  return whole
}

/** The step in a response: what the model said, the tools it wants run, and all it gave, to send back as it came. */
export function stepFromResponse(answer: ResponsesAnswer | undefined): Step {
  if (answer?.status === 'failed') throw new Error(answer.error?.message ? `The model failed: ${answer.error.message}` : 'The model failed.')
  const output = answer?.output ?? []
  const text = output
    .filter((item) => item.type === 'message')
    .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
    .filter((part) => part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
    .trim()
  const calls = output.flatMap((item, n) => {
    if (item.type !== 'function_call' || !item.name) return []
    let input: unknown = {}
    // What a model wrote for a tool's arguments may not be JSON: the tool is then called with them as they are, and says so.
    try { input = item.arguments ? JSON.parse(item.arguments) : {} } catch { input = { unreadable: item.arguments } }
    return [{ id: item.call_id || item.id || `call-${n}`, name: item.name, input }]
  })
  const why = answer?.status === 'incomplete' ? answer.incomplete_details?.reason : undefined
  const stop: Step['stop'] = why === 'content_filter' ? 'refused' : why === 'max_output_tokens' ? 'length' : calls.length ? 'tools' : 'end'
  return {
    text,
    calls,
    stop,
    ...(answer?.usage ? { usage: { in: answer.usage.input_tokens ?? 0, out: answer.usage.output_tokens ?? 0 } } : {}),
    ...(output.length ? { raw: { responses: output } } : {}),
  }
}
