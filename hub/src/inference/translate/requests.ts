import { toolId } from './sse.ts'

// A tool's request in its API made into the model's (docs/DESIGN.md, Inference providers): Anthropic's Messages API
// (Claude Code) into OpenAI's chat API (DeepSeek on Foundry, vLLM, Ollama), and OpenAI's chat API (OpenCode, Binders'
// own agent) into Anthropic's (Claude). What one API has and the other doesn't is left out, never guessed: server-side
// tools, context management, effort and signatures don't cross; text, pictures, tool calls and their results, the
// system prompt, limits and stops do. What a model thought crosses as reasoning where the other side takes it back.

type Obj = Record<string, unknown>
const isObj = (value: unknown): value is Obj => !!value && typeof value === 'object' && !Array.isArray(value)
const list = (value: unknown): Obj[] => (Array.isArray(value) ? value.filter(isObj) : typeof value === 'string' ? [{ type: 'text', text: value }] : [])
const textOf = (value: unknown) => list(value).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text as string).join('\n\n')

/** The most a translated request asks a model to write, when nothing says what it can: models that aren't Claude refuse more than theirs. */
export const defaultMaxOutput = 32_768

// Anthropic's Messages API → OpenAI's chat API ----------------------------------------------------------------------

/** A tool as OpenAI's chat API takes one. */
const chatTool = (tool: Obj) => ({ type: 'function', function: { name: tool.name, ...(tool.description ? { description: tool.description } : {}), parameters: isObj(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} } } })

/** A tool result's words: its text, and a picture said as one (OpenAI's tool messages hold text alone). */
const resultText = (block: Obj) => {
  const parts = typeof block.content === 'string' ? [{ type: 'text', text: block.content }] : list(block.content)
  const text = parts.map((p) => (p.type === 'text' ? String(p.text ?? '') : p.type === 'image' ? '[a picture]' : '')).filter(Boolean).join('\n')
  return block.is_error ? `Error: ${text}` : text
}

/** One part of a person's message, as OpenAI's chat API takes it. */
const chatPart = (block: Obj): Obj[] => {
  if (block.type === 'text' && typeof block.text === 'string' && block.text) return [{ type: 'text', text: block.text }]
  if (block.type === 'image' && isObj(block.source)) {
    const source = block.source
    if (source.type === 'base64') return [{ type: 'image_url', image_url: { url: `data:${source.media_type};base64,${source.data}` } }]
    if (source.type === 'url') return [{ type: 'image_url', image_url: { url: source.url } }]
  }
  if (block.type === 'document') return [{ type: 'text', text: `[a document${isObj(block.source) && block.source.type === 'text' ? `: ${String(block.source.data ?? '')}` : ''}]` }]
  return []
}

export function anthropicToChat(body: Obj, model: string, options: { maxOutput?: number } = {}): Obj {
  const messages: Obj[] = []
  const tools: Obj[] = (Array.isArray(body.tools) ? body.tools.filter(isObj) : []).filter((t) => isObj(t.input_schema)).map(chatTool)
  const system = textOf(body.system)
  if (system) messages.push({ role: 'system', content: system })
  for (const message of Array.isArray(body.messages) ? body.messages.filter(isObj) : []) {
    const blocks = list(message.content)
    if (message.role === 'system') {
      // Claude Code says more in the middle of a conversation (what's now in reach), and gives tools as it goes.
      const text = textOf(blocks)
      if (text) messages.push({ role: 'system', content: text })
      for (const block of blocks) {
        const definition = isObj(block.tool) && isObj(block.tool.definition) ? block.tool.definition : undefined
        if (block.type === 'tool_addition' && definition && isObj(definition.input_schema) && !tools.some((t) => (t.function as Obj).name === definition.name)) tools.push(chatTool(definition))
      }
      continue
    }
    if (message.role === 'user') {
      // Each tool result is a message of its own, right after the call it answers; what the person said comes after.
      for (const block of blocks) if (block.type === 'tool_result') messages.push({ role: 'tool', tool_call_id: toolId(block.tool_use_id, 'call'), content: resultText(block) })
      const parts = blocks.filter((b) => b.type !== 'tool_result').flatMap(chatPart)
      if (parts.length) messages.push({ role: 'user', content: parts.every((p) => p.type === 'text') ? parts.map((p) => p.text).join('\n\n') : parts })
      continue
    }
    const text = blocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('')
    const calls = blocks.filter((b) => b.type === 'tool_use').map((b, i) => ({ id: toolId(b.id, `call_${i}`), type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }))
    const thought = blocks.filter((b) => b.type === 'thinking').map((b) => String(b.thinking ?? '')).join('')
    messages.push({ role: 'assistant', content: text || null, ...(calls.length ? { tool_calls: calls } : {}), ...(thought ? { reasoning_content: thought } : {}) })
  }
  const choice = isObj(body.tool_choice) ? body.tool_choice : undefined
  const toolChoice = !choice ? undefined : choice.type === 'any' ? 'required' : choice.type === 'none' ? 'none' : choice.type === 'tool' ? { type: 'function', function: { name: choice.name } } : 'auto'
  const most = Math.min(typeof body.max_tokens === 'number' ? body.max_tokens : defaultMaxOutput, options.maxOutput ?? defaultMaxOutput)
  const stream = body.stream === true
  return {
    model,
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && toolChoice ? { tool_choice: toolChoice } : {}),
    ...(tools.length && choice?.disable_parallel_tool_use ? { parallel_tool_calls: false } : {}),
    max_tokens: most,
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === 'number' ? { top_p: body.top_p } : {}),
    ...(Array.isArray(body.stop_sequences) && body.stop_sequences.length ? { stop: body.stop_sequences.slice(0, 4) } : {}),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  }
}

/** A guess at a request's tokens, for count_tokens where the model has no such call: four characters a token. */
export function estimateTokens(body: Obj) {
  return Math.max(1, Math.ceil(JSON.stringify([body.system ?? '', body.messages ?? [], body.tools ?? []]).length / 4))
}

// OpenAI's chat API → Anthropic's Messages API ----------------------------------------------------------------------

/** One part of a person's message, as Anthropic's API takes it. */
const anthropicPart = (part: Obj): Obj[] => {
  if (part.type === 'text' && typeof part.text === 'string' && part.text) return [{ type: 'text', text: part.text }]
  if (part.type === 'image_url') {
    const url = String((isObj(part.image_url) ? part.image_url.url : part.image_url) ?? '')
    const data = /^data:([^;]+);base64,(.*)$/s.exec(url)
    if (data) return [{ type: 'image', source: { type: 'base64', media_type: data[1], data: data[2] } }]
    if (/^https?:/.test(url)) return [{ type: 'image', source: { type: 'url', url } }]
  }
  return []
}

const contentParts = (content: unknown): Obj[] => (typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : list(content).flatMap(anthropicPart))

const parseArguments = (value: unknown): Obj => {
  if (isObj(value)) return value
  try {
    const parsed = JSON.parse(String(value ?? '') || '{}') as unknown
    return isObj(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

export function chatToAnthropic(body: Obj, model: string, options: { maxOutput?: number; cache?: boolean } = {}): Obj {
  const system: Obj[] = []
  const messages: { role: 'user' | 'assistant'; content: Obj[] }[] = []
  // Anthropic's API takes turns: a person's, then the model's. What comes twice in a row is one turn.
  const say = (role: 'user' | 'assistant', blocks: Obj[]) => {
    if (!blocks.length) return
    const last = messages.at(-1)
    if (last?.role === role) last.content.push(...blocks)
    else messages.push({ role, content: blocks })
  }
  for (const message of Array.isArray(body.messages) ? body.messages.filter(isObj) : []) {
    if (message.role === 'system' || message.role === 'developer') {
      const text = typeof message.content === 'string' ? message.content : textOf(message.content)
      if (text) system.push({ type: 'text', text })
    } else if (message.role === 'tool') {
      const text = typeof message.content === 'string' ? message.content : textOf(message.content)
      say('user', [{ type: 'tool_result', tool_use_id: toolId(message.tool_call_id, 'call'), content: text || '(nothing)' }])
    } else if (message.role === 'assistant') {
      // What a model that isn't Claude thought can't go to Claude as thinking (it's signed): it's left out.
      const calls = (Array.isArray(message.tool_calls) ? message.tool_calls.filter(isObj) : []).map((call, i) => {
        const fn = isObj(call.function) ? call.function : {}
        return { type: 'tool_use', id: toolId(call.id, `call_${i}`), name: String(fn.name ?? 'tool'), input: parseArguments(fn.arguments) }
      })
      say('assistant', [...contentParts(message.content), ...calls])
    } else say('user', contentParts(message.content))
  }
  if (messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: [{ type: 'text', text: '(The conversation so far.)' }] })
  const tools = (Array.isArray(body.tools) ? body.tools.filter(isObj) : []).map((tool) => (isObj(tool.function) ? tool.function : tool)).filter((fn) => typeof fn.name === 'string').map((fn) => ({
    name: fn.name, ...(fn.description ? { description: fn.description } : {}), input_schema: isObj(fn.parameters) ? fn.parameters : { type: 'object', properties: {} },
  })) as Obj[]
  const choice = body.tool_choice
  const toolChoice: Obj | undefined = choice === 'required' ? { type: 'any' } : choice === 'none' ? { type: 'none' } : choice === 'auto' ? { type: 'auto' }
    : isObj(choice) && isObj(choice.function) ? { type: 'tool', name: choice.function.name } : undefined
  const single = body.parallel_tool_calls === false
  // Claude reads a long, unchanging start from its cache when told where it ends: the system prompt, the tools, and
  // the conversation as far as now (three of the four marks it takes).
  if (options.cache !== false) {
    const mark = (block: Obj | undefined) => {
      if (block && block.type !== 'thinking') block.cache_control = { type: 'ephemeral' }
    }
    mark(system.at(-1))
    mark(tools.at(-1))
    mark(messages.at(-1)?.content.at(-1))
  }
  const most = typeof body.max_completion_tokens === 'number' ? body.max_completion_tokens : typeof body.max_tokens === 'number' ? body.max_tokens : options.maxOutput ?? defaultMaxOutput
  const stop = typeof body.stop === 'string' ? [body.stop] : Array.isArray(body.stop) ? body.stop.filter((s) => typeof s === 'string') : []
  return {
    model,
    ...(system.length ? { system } : {}),
    messages,
    ...(tools.length ? { tools } : {}),
    ...(tools.length && (toolChoice || single) ? { tool_choice: { ...(toolChoice ?? { type: 'auto' }), ...(single ? { disable_parallel_tool_use: true } : {}) } } : {}),
    max_tokens: most,
    // Claude takes a temperature or a top_p, not both.
    ...(typeof body.temperature === 'number' ? { temperature: Math.min(1, body.temperature) } : typeof body.top_p === 'number' ? { top_p: body.top_p } : {}),
    ...(stop.length ? { stop_sequences: stop } : {}),
    ...(body.stream === true ? { stream: true } : {}),
  }
}
