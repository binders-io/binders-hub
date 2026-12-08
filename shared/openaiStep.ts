import type { LoopTurn, Step, ToolSpec } from './agent.ts'
import { efforts, type Effort } from './changeSet.ts'

// One step of the loop (agent.ts) as OpenAI's chat API takes it, and as the servers that speak it do: Azure's and
// Foundry's, vLLM, Ollama, LM Studio, a proxy in front of any of them. Only the shapes are here, what's sent and what
// comes back, so the hub and a runner each ask their own way, with their own key, and read the answer the same.

/**
 * How long a step's reply may be. Without one a server uses its own, which can be short (inferd's is 4,096 tokens), and
 * a thinking model runs past it before it calls a tool; Claude Code asks for 32,000.
 */
export const replyMost = 32_000

/**
 * Which field says it: most servers take max_tokens, OpenAI's newer models only max_completion_tokens, and a server
 * that refuses both is sent neither. A server that refuses one is asked with the next (`lengthFieldAfter`).
 */
export type LengthField = 'max_tokens' | 'max_completion_tokens' | 'none'

/**
 * What a step sends besides the conversation, as far as a server takes it: the reply's length in one field or another,
 * and the model's earlier reasoning back with what it said. A server that refuses one of them is asked again without
 * it (`sentAfter`), and the rest of the run keeps to that.
 */
export interface Sent {
  length: LengthField
  reasoning: boolean
  /** Asked for as it's written (server-sent events), with its usage at the end; a server that refuses it, all at once. */
  stream: boolean
  /**
   * Its tools in the request's own field. A server that refuses them (vLLM started without its tool parser, llama.cpp
   * without --jinja, an Ollama model that has no tool calling) gets them described in the instructions instead, and the
   * model writes each call in its reply, where it's read out (`callsInText`).
   */
  tools: boolean
  /** The effort it's asked to think with (`reasoning_effort`), when one is given; a server that refuses it, none. */
  effort: boolean
  /** Levels it refused while taking others (inferd takes low and high, not medium): those are left to its default. */
  effortsRefused?: Effort[]
  /**
   * What its server put on its calls and replies besides OpenAI's fields (`extras`), sent back with them: Gemini's
   * thought signatures, which a Gemini 3 model refuses the next step without, and OpenRouter's reasoning blocks. A
   * server that refuses them, none.
   */
  extras?: boolean
}
export const sendAll: Sent = { length: 'max_tokens', reasoning: true, stream: true, tools: true, effort: true }

/** What a server says when it won't take tools in the request: vLLM's, llama.cpp's, Ollama's, and others' words for it. */
const toolsRefused = /tool[ _-]?choice|tool[ _-]?call[ _-]?parser|--jinja|does(?:n['’]t| not) support (?:tools|tool[ _-]?(?:calls?|use|calling)|function[ _-]?call(?:s|ing)?)|(?:tools|tool[ _-]?calls?|tool use|tool calling|function[ _-]?calling) (?:is |are )?(?:not supported|unsupported|not enabled|not available)/i

/** The field to try next when a server refused this one, or undefined when there's none left. */
export function lengthFieldAfter(field: LengthField, refusal: string): LengthField | undefined {
  if (!/max_(completion_)?tokens/i.test(refusal)) return undefined
  return field === 'max_tokens' ? 'max_completion_tokens' : field === 'max_completion_tokens' ? 'none' : undefined
}

/** What to send next after a server refused a request for something in it, or undefined when it was something else. */
export function sentAfter(sent: Sent, refusal: string, asked?: Effort): Sent | undefined {
  if (sent.extras !== false && /extra_content|reasoning_details/i.test(refusal)) return { ...sent, extras: false }
  // Before reasoning: "reasoning_effort" names both. A refusal naming other levels is of the one asked for, which isn't
  // asked again; one naming none, of the field.
  if (sent.effort && /reasoning[_ .-]?effort/i.test(refusal)) {
    const others = asked && !sent.effortsRefused?.includes(asked) && efforts.some((e) => e !== asked && new RegExp(`\\b${e}\\b`, 'i').test(refusal))
    return others ? { ...sent, effortsRefused: [...(sent.effortsRefused ?? []), asked] } : { ...sent, effort: false }
  }
  if (sent.reasoning && /reasoning/i.test(refusal)) return { ...sent, reasoning: false }
  if (sent.stream && /stream/i.test(refusal)) return { ...sent, stream: false }
  if (sent.tools && toolsRefused.test(refusal)) return { ...sent, tools: false }
  const length = lengthFieldAfter(sent.length, refusal)
  return length ? { ...sent, length } : undefined
}

/**
 * A thinking model's reasoning, kept with what it said (`raw`, as the loop keeps a model's own message). Models such as
 * Qwen's and DeepSeek's are trained to see it again on the steps after: without it each step starts from what it did
 * with no memory of why, and the server's cache of the conversation so far stops at its last reply.
 */
export const reasoningOf = (raw: unknown) => (raw && typeof raw === 'object' && !Array.isArray(raw) && typeof (raw as { reasoning?: unknown }).reasoning === 'string' ? (raw as { reasoning: string }).reasoning : undefined)

/**
 * What a server put on a reply besides OpenAI's own fields, kept with it (`raw`) to go back as it came: on each call by
 * its id (Gemini's thought signature is on the first call of a step, in `extra_content.google.thought_signature`), and
 * on the message itself, by field: Gemini's `extra_content`, and OpenRouter's `reasoning_details`, the model's reasoning
 * blocks as it gave them (a Claude's signed thinking, a Gemini's encrypted thoughts), which go back unchanged.
 */
export interface Extras {
  calls?: Record<string, unknown>
  message?: { extra_content?: unknown; reasoning_details?: unknown[] }
}
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
export const extrasOf = (raw: unknown): Extras | undefined => {
  if (!isObject(raw)) return undefined
  const calls = isObject(raw.calls) && Object.keys(raw.calls).length ? raw.calls : undefined
  const given = isObject(raw.message) ? raw.message : {}
  const message = { ...(given.extra_content !== undefined ? { extra_content: given.extra_content } : {}), ...(Array.isArray(given.reasoning_details) && given.reasoning_details.length ? { reasoning_details: given.reasoning_details } : {}) }
  const onMessage = Object.keys(message).length ? message : undefined
  return calls || onMessage ? { ...(calls ? { calls } : {}), ...(onMessage ? { message: onMessage } : {}) } : undefined
}

/**
 * The extras of an older turn when its reasoning is cut to make room: Gemini's signatures stay (on its calls, and its
 * encrypted reasoning blocks), the reasoning it wrote out doesn't.
 */
export function extrasCut(raw: unknown): Extras | undefined {
  const extras = extrasOf(raw)
  if (!extras?.message?.reasoning_details) return extras
  const kept = extras.message.reasoning_details.filter((d) => isObject(d) && d.type === 'reasoning.encrypted')
  const message = { ...extras.message, ...(kept.length ? { reasoning_details: kept } : {}) }
  if (!kept.length) delete message.reasoning_details
  return extrasOf({ ...extras, message })
}

/**
 * A reasoning block as it streams in, joined to the ones before it: pieces of one block (the same index and kind) are
 * one block, their text joined and their other fields as the latest piece has them; another block follows them.
 */
function joinedDetails(details: Record<string, unknown>[], piece: unknown) {
  if (!isObject(piece)) return
  const same = typeof piece.index === 'number' ? details.find((d) => d.index === piece.index && d.type === piece.type) : undefined
  if (!same) {
    details.push({ ...piece })
    return
  }
  for (const [key, value] of Object.entries(piece)) {
    if (value === undefined || value === null) continue
    same[key] = ['text', 'summary', 'data'].includes(key) && typeof same[key] === 'string' && typeof value === 'string' ? same[key] + value : value
  }
}

/**
 * Its tools in words, for a model whose server won't take them in the request: how to call one, written in its reply,
 * and what each one takes.
 */
export function toolsInWords(tools: ToolSpec[]): string {
  return [
    'You have tools you call by writing a block in your reply, on lines of its own, with its arguments as JSON:',
    '<tool_call>',
    '{"name": "the_tool_name", "arguments": {"an_argument": "its value"}}',
    '</tool_call>',
    'Write one block for each call; one reply may have several. Then stop: what each returned comes back to you in the next message. When you need no more tools, write no block.',
    '',
    'Your tools:',
    ...tools.map((tool) => `- ${tool.name}: ${tool.description}\n  Its arguments (JSON Schema): ${JSON.stringify(tool.input)}`),
  ].join('\n')
}

/** Calls a model made, as it writes them when its tools are in words. */
const callsInWords = (calls: { name: string; input: unknown }[]) => calls.map((call) => `<tool_call>\n${JSON.stringify({ name: call.name, arguments: call.input ?? {} })}\n</tool_call>`).join('\n')

/**
 * What's sent for a step: the conversation so far as messages, and the tools as functions. Sent without its tools in
 * the request (`sent.tools` false), they're in its instructions, its calls are in what it said, what they returned comes
 * as a person's message, and a person's messages next to each other go as one (some models' templates take no two).
 */
export function chatBody(model: string, { system, turns, tools, effort }: { system: string; turns: LoopTurn[]; tools: ToolSpec[]; effort?: Effort }, sent: Sent = sendAll) {
  const { length } = sent
  const native = sent.tools !== false
  const messages: Record<string, unknown>[] = [{ role: 'system', content: native || !tools.length ? system : `${system}\n\n${toolsInWords(tools)}` }]
  const person = (content: string) => {
    const last = messages[messages.length - 1]
    if (!native && last.role === 'user' && typeof last.content === 'string') last.content = `${last.content}\n\n${content}`
    else messages.push({ role: 'user', content })
  }
  for (const turn of turns) {
    const reasoning = turn.role === 'assistant' && sent.reasoning ? reasoningOf(turn.raw) : undefined
    const extras = turn.role === 'assistant' && native && sent.extras !== false ? extrasOf(turn.raw) : undefined
    // Its reasoning blocks go back in place of its reasoning in words: they're the same reasoning.
    const words = extras?.message?.reasoning_details ? undefined : reasoning
    if (turn.role === 'user') person(turn.text)
    else if (turn.role === 'assistant' && !native) messages.push({ role: 'assistant', content: [turn.text, callsInWords(turn.calls)].filter(Boolean).join('\n\n') || null, ...(reasoning ? { reasoning_content: reasoning } : {}) })
    else if (turn.role === 'assistant') messages.push({ role: 'assistant', content: turn.text || null, ...(words ? { reasoning_content: words } : {}), ...(extras?.message ?? {}), ...(turn.calls.length ? { tool_calls: turn.calls.map((call) => ({ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) }, ...(extras?.calls?.[call.id] !== undefined ? { extra_content: extras.calls[call.id] } : {}) })) } : {}) })
    else if (!native) person(turn.results.map((result) => (result.failed ? `${result.name} failed: ${result.text}` : `What ${result.name} returned:\n${result.text}`)).join('\n\n'))
    else for (const result of turn.results) messages.push({ role: 'tool', tool_call_id: result.id, content: result.failed ? `It failed: ${result.text}` : result.text })
  }
  return { model, ...(sent.stream ? { stream: true, stream_options: { include_usage: true } } : { stream: false }), messages, ...(length === 'none' ? {} : { [length]: replyMost }), ...(effort && sent.effort !== false && !sent.effortsRefused?.includes(effort) ? { reasoning_effort: effort } : {}), ...(native && tools.length ? { tools: tools.map((tool) => ({ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.input } })) } : {}) }
}

/** A piece of a reply as it's written: what it says, or its reasoning. */
export interface Delta {
  kind: 'text' | 'reasoning'
  text: string
}

/**
 * A server's answer to a step, whole: read from its events as they come when it streams (each piece of text or
 * reasoning given to `onDelta` on the way), or as one JSON answer when it doesn't.
 */
export async function readChat(response: Response, onDelta?: (delta: Delta) => void): Promise<ChatAnswer> {
  if (!/text\/event-stream/i.test(response.headers.get('content-type') ?? '') || !response.body) return await response.json() as ChatAnswer
  let content = ''
  let reasoning = ''
  let finish: string | undefined
  let usage: ChatAnswer['usage']
  let model: string | undefined
  const calls: { id?: string; function: { name?: string; arguments: string }; extra_content?: unknown }[] = []
  let extra: unknown
  const details: Record<string, unknown>[] = []
  const decoder = new TextDecoder()
  let buffer = ''
  const take = (line: string) => {
    if (!line.startsWith('data:')) return
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') return
    let chunk: { model?: string; usage?: ChatAnswer['usage']; choices?: { delta?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; extra_content?: unknown; reasoning_details?: unknown[]; tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }[] }; finish_reason?: string | null }[] }
    try { chunk = JSON.parse(data) } catch { return }
    model ??= chunk.model
    if (chunk.usage) usage = chunk.usage
    const choice = chunk.choices?.[0]
    if (!choice) return
    if (choice.finish_reason) finish = choice.finish_reason
    const delta = choice.delta ?? {}
    const thought = delta.reasoning_content ?? delta.reasoning
    if (thought) {
      reasoning += thought
      onDelta?.({ kind: 'reasoning', text: thought })
    }
    if (delta.content) {
      content += delta.content
      onDelta?.({ kind: 'text', text: delta.content })
    }
    if (delta.extra_content !== undefined && delta.extra_content !== null) extra = merged(extra, delta.extra_content)
    if (Array.isArray(delta.reasoning_details)) for (const piece of delta.reasoning_details) joinedDetails(details, piece)
    for (const call of delta.tool_calls ?? []) {
      const at = call.index ?? calls.length
      calls[at] ??= { function: { arguments: '' } }
      if (call.id) calls[at].id = call.id
      if (call.function?.name) calls[at].function.name = (calls[at].function.name ?? '') + call.function.name
      if (call.function?.arguments) calls[at].function.arguments += call.function.arguments
      if (call.extra_content !== undefined && call.extra_content !== null) calls[at].extra_content = merged(calls[at].extra_content, call.extra_content)
    }
  }
  for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(piece, { stream: true })
    const lines = buffer.split(/\r?\n/)
    buffer = lines.pop() ?? ''
    lines.forEach(take)
  }
  take(buffer)
  return {
    choices: [{ message: { content, ...(reasoning ? { reasoning_content: reasoning } : {}), ...(extra !== undefined ? { extra_content: extra } : {}), ...(details.length ? { reasoning_details: details } : {}), ...(calls.length ? { tool_calls: calls.filter(Boolean) } : {}) }, finish_reason: finish }],
    ...(usage ? { usage } : {}),
    ...(model ? { model } : {}),
  }
}

/**
 * Extra fields as they come in pieces of a streamed reply: objects joined key by key (a later piece's value for a key
 * replaces an earlier one's, unless both are objects), anything else as the later piece has it.
 */
function merged(was: unknown, piece: unknown): unknown {
  if (!isObject(was) || !isObject(piece)) return piece
  const out: Record<string, unknown> = { ...was }
  for (const [key, value] of Object.entries(piece)) out[key] = key in out ? merged(out[key], value) : value
  return out
}

/** What such a server answers with, as far as a step reads it. */
export interface ChatAnswer {
  choices?: { message?: { content?: string | null; reasoning_content?: string | null; reasoning?: string | null; extra_content?: unknown; reasoning_details?: unknown[]; tool_calls?: { id?: string; function?: { name?: string; arguments?: string }; extra_content?: unknown }[] }; finish_reason?: string }[]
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
  const content = choice?.message?.content ?? ''
  // Its reasoning: in a field of its own, or between tags at the start of what it said when its server leaves it there.
  const inline = /^\s*(?:<think>)?([\s\S]*?)<\/think>/.exec(content)?.[1]
  const reasoning = (choice?.message?.reasoning_content || choice?.message?.reasoning || inline || '').trim()
  const said = content.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*?<\/think>/, '').trim()
  const read = (choice?.message?.tool_calls ?? []).flatMap((call, n) => {
    if (!call.function?.name) return []
    let input: unknown = {}
    // What a model wrote for a tool's arguments may not be JSON: the tool is then called with them as they are, and says so.
    try { input = call.function.arguments ? JSON.parse(call.function.arguments) : {} } catch { input = { unreadable: call.function.arguments } }
    return [{ id: call.id || `call-${n}`, name: call.function.name, input, extra: call.extra_content ?? undefined }]
  })
  // None read out by its server: the ones it wrote in its text, in its own format.
  const written = read.length || !said.includes('<tool_call>') ? undefined : callsInText(said, tools)
  const calls = written ? written.calls.map((call, n) => ({ id: `call-text-${n}`, ...call })) : read.map(({ extra: _, ...call }) => call)
  const text = written ? written.text : said
  const stop: Step['stop'] = choice?.finish_reason === 'content_filter' ? 'refused' : choice?.finish_reason === 'length' ? 'length' : calls.length ? 'tools' : 'end'
  // What its server put on its calls and its message besides OpenAI's fields, to go back with them.
  const onCalls = written ? [] : read.filter((call) => call.extra !== undefined).map((call) => [call.id, call.extra] as const)
  const onMessage = extrasOf({ message: { extra_content: choice?.message?.extra_content ?? undefined, reasoning_details: choice?.message?.reasoning_details } })?.message
  const raw = { ...(reasoning ? { reasoning } : {}), ...(onCalls.length ? { calls: Object.fromEntries(onCalls) } : {}), ...(onMessage ? { message: onMessage } : {}) }
  return { text, calls, stop, ...(answer?.usage ? { usage: { in: answer.usage.prompt_tokens ?? 0, out: answer.usage.completion_tokens ?? 0 } } : {}), ...(Object.keys(raw).length ? { raw } : {}) }
}
