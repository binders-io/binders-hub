import { randomUUID } from 'node:crypto'
import { anthropicEvent, chatEvent, SseReader, toolId } from './sse.ts'

// A model's answer in its API made into the tool's (requests.ts makes the request): OpenAI's chat API into Anthropic's
// Messages API, and back, whole or as it streams. A streamed answer is passed on as it comes, one block open at a time
// on Anthropic's side; tool calls, whose arguments OpenAI's servers may stream for several calls at once, are kept until
// the answer ends and then passed on whole, each its own block. Errors go in the tool's API's words, said so that its
// own recovery starts: a conversation too long for the model reads as Claude's "prompt is too long", so Claude Code
// compacts it.

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value)
const num = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

const chatStop: Record<string, string> = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'refusal' }
const anthropicStop: Record<string, string> = { end_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls', stop_sequence: 'stop', refusal: 'content_filter', pause_turn: 'stop' }

/** OpenAI's usage as Anthropic says it: what was read from a cache apart from the rest of what was read. */
const anthropicUsage = (usage: unknown) => {
  const u = isObj(usage) ? usage : {}
  const cached = num(isObj(u.prompt_tokens_details) ? u.prompt_tokens_details.cached_tokens : 0)
  return { input_tokens: Math.max(0, num(u.prompt_tokens) - cached), output_tokens: num(u.completion_tokens), cache_read_input_tokens: cached, cache_creation_input_tokens: 0 }
}

/** Anthropic's usage as OpenAI says it: everything read, with what came from a cache said within it. */
const chatUsage = (usage: Obj) => {
  const cached = num(usage.cache_read_input_tokens)
  const prompt = num(usage.input_tokens) + cached + num(usage.cache_creation_input_tokens)
  const completion = num(usage.output_tokens)
  return { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cached } }
}

/** What a model thought, as each server says it in OpenAI's chat API: DeepSeek's reasoning_content, others' reasoning. */
const thoughtOf = (delta: Obj) => (typeof delta.reasoning_content === 'string' ? delta.reasoning_content : typeof delta.reasoning === 'string' ? delta.reasoning : '')

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

// OpenAI's chat API → Anthropic's Messages API ----------------------------------------------------------------------

/** A whole chat completion as an Anthropic message. */
export function chatToAnthropicMessage(answer: Obj, model: string): Obj {
  const choice = Array.isArray(answer.choices) && isObj(answer.choices[0]) ? answer.choices[0] : {}
  const message = isObj(choice.message) ? choice.message : {}
  const thought = thoughtOf(message)
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls.filter(isObj) : []
  const content: Obj[] = [
    ...(thought ? [{ type: 'thinking', thinking: thought, signature: '' }] : []),
    ...(typeof message.content === 'string' && message.content ? [{ type: 'text', text: message.content }] : []),
    ...calls.map((call, i) => {
      const fn = isObj(call.function) ? call.function : {}
      return { type: 'tool_use', id: toolId(call.id, `call_${i}`), name: String(fn.name ?? 'tool'), input: parseInput(fn.arguments) }
    }),
  ]
  const stop = calls.length ? 'tool_use' : chatStop[String(choice.finish_reason)] ?? 'end_turn'
  return { id: `msg_${String(answer.id ?? randomUUID()).replace(/[^\w-]/g, '')}`, type: 'message', role: 'assistant', model, content, stop_reason: stop, stop_sequence: null, usage: anthropicUsage(answer.usage) }
}

const parseInput = (value: unknown): Obj => {
  if (isObj(value)) return value
  const parsed = parse(String(value ?? '') || '{}')
  return isObj(parsed) ? parsed : {}
}

/** A streamed chat completion, as Anthropic's events, as it comes. */
export class ChatToAnthropicStream {
  private reader = new SseReader()
  private started = false
  private index = -1
  private open: 'thinking' | 'text' | undefined
  private calls = new Map<number, { id?: string; name?: string; args: string }>()
  private finish?: string
  private usage: unknown
  private ended = false
  private model: string

  constructor(model: string) {
    this.model = model
  }

  private start(id: unknown) {
    if (this.started) return ''
    this.started = true
    return anthropicEvent('message_start', { message: { id: `msg_${String(id ?? randomUUID()).replace(/[^\w-]/g, '')}`, type: 'message', role: 'assistant', model: this.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })
  }

  private close() {
    if (!this.open) return ''
    const out = (this.open === 'thinking' ? anthropicEvent('content_block_delta', { index: this.index, delta: { type: 'signature_delta', signature: '' } }) : '') + anthropicEvent('content_block_stop', { index: this.index })
    this.open = undefined
    return out
  }

  private into(kind: 'thinking' | 'text') {
    if (this.open === kind) return ''
    const out = this.close()
    this.index++
    this.open = kind
    return out + anthropicEvent('content_block_start', { index: this.index, content_block: kind === 'thinking' ? { type: 'thinking', thinking: '', signature: '' } : { type: 'text', text: '' } })
  }

  /** What's come of the answer so far, as Anthropic's events. */
  feed(text: string): string {
    let out = ''
    for (const event of this.reader.feed(text)) out += this.event(event.data)
    return out
  }

  private event(data: string): string {
    if (this.ended) return ''
    if (data === '[DONE]') return this.end()
    const chunk = parse(data)
    if (!isObj(chunk)) return ''
    if (isObj(chunk.error)) {
      this.ended = true
      return this.start(chunk.id) + this.close() + anthropicEvent('error', { error: { type: 'api_error', message: String(chunk.error.message ?? 'The model stopped.') } })
    }
    let out = this.start(chunk.id)
    if (chunk.usage) this.usage = chunk.usage
    const choice = Array.isArray(chunk.choices) && isObj(chunk.choices[0]) ? chunk.choices[0] : undefined
    if (!choice) return out
    const delta = isObj(choice.delta) ? choice.delta : {}
    const thought = thoughtOf(delta)
    if (thought) out += this.into('thinking') + anthropicEvent('content_block_delta', { index: this.index, delta: { type: 'thinking_delta', thinking: thought } })
    if (typeof delta.content === 'string' && delta.content) out += this.into('text') + anthropicEvent('content_block_delta', { index: this.index, delta: { type: 'text_delta', text: delta.content } })
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls.filter(isObj) : []) {
      const at = num(call.index)
      const kept = this.calls.get(at) ?? { args: '' }
      const fn = isObj(call.function) ? call.function : {}
      if (typeof call.id === 'string' && call.id) kept.id = call.id
      if (typeof fn.name === 'string' && fn.name) kept.name = fn.name
      if (typeof fn.arguments === 'string') kept.args += fn.arguments
      this.calls.set(at, kept)
    }
    if (typeof choice.finish_reason === 'string') this.finish = choice.finish_reason
    return out
  }

  /** The rest, when the answer ends: its tool calls, each whole, then why it stopped and what it used. */
  end(): string {
    if (this.ended) return ''
    let out = ''
    for (const event of this.reader.end()) if (event.data !== '[DONE]') out += this.event(event.data)
    this.ended = true
    out += this.start(undefined) + this.close()
    for (const [at, call] of [...this.calls.entries()].sort(([a], [b]) => a - b)) {
      this.index++
      out += anthropicEvent('content_block_start', { index: this.index, content_block: { type: 'tool_use', id: toolId(call.id, `call_${at}`), name: call.name ?? 'tool', input: {} } })
      const input = parseInput(call.args)
      out += anthropicEvent('content_block_delta', { index: this.index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
      out += anthropicEvent('content_block_stop', { index: this.index })
    }
    const stop = this.calls.size ? 'tool_use' : chatStop[String(this.finish)] ?? 'end_turn'
    out += anthropicEvent('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: anthropicUsage(this.usage) })
    return out + anthropicEvent('message_stop', {})
  }
}

// Anthropic's Messages API → OpenAI's chat API ----------------------------------------------------------------------

/** A whole Anthropic message as a chat completion. */
export function anthropicToChatCompletion(answer: Obj, model: string): Obj {
  const blocks = Array.isArray(answer.content) ? answer.content.filter(isObj) : []
  const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('')
  const thought = blocks.filter((b) => b.type === 'thinking').map((b) => String(b.thinking ?? '')).join('')
  const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({ id: String(b.id), type: 'function', function: { name: String(b.name), arguments: JSON.stringify(b.input ?? {}) } }))
  return {
    id: `chatcmpl-${String(answer.id ?? randomUUID())}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}), ...(thought ? { reasoning_content: thought } : {}) }, finish_reason: anthropicStop[String(answer.stop_reason)] ?? 'stop', logprobs: null }],
    usage: chatUsage(isObj(answer.usage) ? answer.usage : {}),
  }
}

/** A streamed Anthropic message, as chat completion chunks, as it comes. */
export class AnthropicToChatStream {
  private reader = new SseReader()
  private id = `chatcmpl-${randomUUID()}`
  private created = Math.floor(Date.now() / 1000)
  private usage: Obj = {}
  private stop?: string
  /** Each tool_use block's index among the message's tool calls. */
  private calls = new Map<number, number>()
  private ended = false
  private model: string
  private includeUsage: boolean

  constructor(model: string, options: { includeUsage?: boolean } = {}) {
    this.model = model
    this.includeUsage = !!options.includeUsage
  }

  private chunk(delta: Obj, finish: string | null = null) {
    return chatEvent({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [{ index: 0, delta, finish_reason: finish, logprobs: null }] })
  }

  feed(text: string): string {
    let out = ''
    for (const event of this.reader.feed(text)) out += this.event(event.data)
    return out
  }

  private event(data: string): string {
    if (this.ended) return ''
    const event = parse(data)
    if (!isObj(event)) return ''
    switch (event.type) {
      case 'message_start': {
        const message = isObj(event.message) ? event.message : {}
        if (message.id) this.id = `chatcmpl-${String(message.id)}`
        if (isObj(message.usage)) this.usage = { ...this.usage, ...message.usage }
        return this.chunk({ role: 'assistant', content: '' })
      }
      case 'content_block_start': {
        const block = isObj(event.content_block) ? event.content_block : {}
        if (block.type !== 'tool_use') return ''
        const at = this.calls.size
        this.calls.set(num(event.index), at)
        return this.chunk({ tool_calls: [{ index: at, id: String(block.id), type: 'function', function: { name: String(block.name), arguments: '' } }] })
      }
      case 'content_block_delta': {
        const delta = isObj(event.delta) ? event.delta : {}
        if (delta.type === 'text_delta') return this.chunk({ content: String(delta.text ?? '') })
        if (delta.type === 'thinking_delta') return this.chunk({ reasoning_content: String(delta.thinking ?? '') })
        if (delta.type === 'input_json_delta') {
          const at = this.calls.get(num(event.index))
          return at === undefined ? '' : this.chunk({ tool_calls: [{ index: at, function: { arguments: String(delta.partial_json ?? '') } }] })
        }
        return ''
      }
      case 'message_delta': {
        const delta = isObj(event.delta) ? event.delta : {}
        if (typeof delta.stop_reason === 'string') this.stop = delta.stop_reason
        if (isObj(event.usage)) this.usage = { ...this.usage, ...Object.fromEntries(Object.entries(event.usage).filter(([, v]) => v !== null)) }
        return ''
      }
      case 'message_stop':
        return this.end()
      case 'error': {
        this.ended = true
        const error = isObj(event.error) ? event.error : {}
        return chatEvent({ error: { message: String(error.message ?? 'The model stopped.'), type: String(error.type ?? 'api_error') } }) + chatEvent('[DONE]')
      }
      default:
        return ''
    }
  }

  /** Why it stopped, what it used when asked, and the end. */
  end(): string {
    if (this.ended) return ''
    let out = ''
    for (const event of this.reader.end()) out += this.event(event.data)
    if (this.ended) return out
    this.ended = true
    out += this.chunk({}, anthropicStop[String(this.stop)] ?? 'stop')
    if (this.includeUsage) out += chatEvent({ id: this.id, object: 'chat.completion.chunk', created: this.created, model: this.model, choices: [], usage: chatUsage(this.usage) })
    return out + chatEvent('[DONE]')
  }
}

// Errors ------------------------------------------------------------------------------------------------------------

/** A model's error, from either API, in its words. */
const messageOf = (text: string) => {
  const body = parse(text)
  if (isObj(body) && isObj(body.error) && typeof body.error.message === 'string') return { message: body.error.message, code: typeof body.error.code === 'string' ? body.error.code : undefined }
  if (isObj(body) && typeof body.message === 'string') return { message: body.message, code: undefined }
  return { message: text.trim().slice(0, 500) || 'The model refused it.', code: undefined }
}

/** Whether an error says the conversation is longer than the model reads. */
const tooLong = (message: string, code?: string) => code === 'context_length_exceeded' || /context length|context window|maximum context|too many tokens|prompt is too long|input is too long|reduce the length/i.test(message)

/**
 * A model's error, in the tool's API, with its status kept: what Claude Code and OpenCode each do something about
 * (a context too long, too many requests, overloaded) said as their own API says it.
 */
export function translatedError(tool: 'anthropic' | 'openai', status: number, text: string): Obj {
  const { message, code } = messageOf(text)
  const long = tooLong(message, code)
  if (tool === 'anthropic') {
    const type = long ? 'invalid_request_error' : status === 401 ? 'authentication_error' : status === 403 ? 'permission_error' : status === 404 ? 'not_found_error' : status === 413 ? 'request_too_large'
      : status === 429 ? 'rate_limit_error' : status === 529 || status === 503 ? 'overloaded_error' : status >= 500 ? 'api_error' : 'invalid_request_error'
    return { type: 'error', error: { type, message: long && !/prompt is too long/i.test(message) ? `prompt is too long: ${message}` : message } }
  }
  return { error: { message, type: status === 429 ? 'rate_limit_exceeded' : status >= 500 ? 'server_error' : 'invalid_request_error', ...(long ? { code: 'context_length_exceeded' } : code ? { code } : {}) } }
}
