import type { KV } from '../kv.ts'

// What agents' requests to models through the hub used (routes/cloudModel.ts): tokens in, out and read from a cache, by
// Binder, agent, model and day, kept 90 days, for telemetry and cost. Read from each answer as it passes, whichever API
// it's in: Anthropic's message_start and message_delta, OpenAI's chat usage (its last chunk, when streamed) and the
// Responses API's response.completed. Nothing of what was said is kept.

/** One day's use by an agent of a model. */
export interface UsageRow {
  agent: string
  model: string
  requests: number
  input: number
  output: number
  cached: number
}

const keepDays = 90
/** The most of an answer's end kept to read its usage from: usage comes in its last events. */
const tailBytes = 64 * 1024
/** The most of an answer's start kept: Anthropic says what it read in message_start. */
const headBytes = 16 * 1024

const dayOf = (at: number) => new Date(at).toISOString().slice(0, 10)
const keyOf = (binder: string, day: string) => `model-usage:${binder}:${day}`

/** The numbers an answer says it used, from its JSON or its events, as far as they can be read. */
export function usageIn(text: string): { input: number; output: number; cached: number } {
  let input = 0
  let output = 0
  let cached = 0
  const take = (u: Record<string, unknown> | undefined) => {
    if (!u || typeof u !== 'object') return
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
    // Anthropic's: input, output, cache read (and written, counted as read in).
    if ('input_tokens' in u || 'output_tokens' in u) {
      input = Math.max(input, n(u.input_tokens) + n(u.cache_creation_input_tokens))
      output = Math.max(output, n(u.output_tokens))
      cached = Math.max(cached, n(u.cache_read_input_tokens), n((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens))
    }
    // OpenAI's chat API.
    if ('prompt_tokens' in u || 'completion_tokens' in u) {
      input = Math.max(input, n(u.prompt_tokens))
      output = Math.max(output, n(u.completion_tokens))
      cached = Math.max(cached, n((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens))
    }
  }
  const visit = (value: unknown, depth = 0) => {
    if (!value || typeof value !== 'object' || depth > 4) return
    const record = value as Record<string, unknown>
    if (record.usage && typeof record.usage === 'object') take(record.usage as Record<string, unknown>)
    for (const key of ['message', 'response']) if (record[key]) visit(record[key], depth + 1)
  }
  const trimmed = text.trim()
  if (trimmed.startsWith('{')) {
    try {
      visit(JSON.parse(trimmed))
    } catch {
      // Cut: what's below reads it event by event.
    }
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue
    const data = line.slice(5).trim()
    if (!data || data === '[DONE]') continue
    try {
      visit(JSON.parse(data))
    } catch {
      // An event cut where the kept start or end of the answer is: skipped.
    }
  }
  return { input, output, cached }
}

export class ModelUsage {
  private kv: KV
  private writing = Promise.resolve()

  constructor(kv: KV) {
    this.kv = kv
  }

  /** What one request used, counted as its answer passes: its start and its end kept, and read when it's over. */
  counter(binder: string, agent: string, model: string) {
    const decoder = new TextDecoder()
    let head = ''
    let tail = ''
    return {
      saw: (chunk: Uint8Array) => {
        const text = decoder.decode(chunk, { stream: true })
        if (head.length < headBytes) head += text.slice(0, headBytes - head.length)
        tail = (tail + text).slice(-tailBytes)
      },
      done: async () => {
        const used = usageIn(head.includes(tail) ? head : `${head}\n${tail}`)
        await this.add(binder, { agent, model, requests: 1, ...used })
      },
    }
  }

  /** A request's use, added to its day's: one at a time, so two at once don't lose one. */
  add(binder: string, row: UsageRow, at = Date.now()) {
    this.writing = this.writing.then(async () => {
      const key = keyOf(binder, dayOf(at))
      const rows = JSON.parse((await this.kv.get(key)) ?? '[]') as UsageRow[]
      const same = rows.find((r) => r.agent === row.agent && r.model === row.model)
      if (same) {
        same.requests += row.requests
        same.input += row.input
        same.output += row.output
        same.cached += row.cached
      } else rows.push({ ...row })
      await this.kv.set(key, JSON.stringify(rows), keepDays * 24 * 3600)
    }).catch(() => undefined)
    return this.writing
  }

  /** A Binder's use from one day to another, each day's rows with its date. */
  async between(binder: string, from: string, to: string): Promise<(UsageRow & { day: string })[]> {
    const out: (UsageRow & { day: string })[] = []
    for (let at = Date.parse(`${from}T00:00:00Z`); at <= Date.parse(`${to}T00:00:00Z`); at += 24 * 3600 * 1000) {
      const day = dayOf(at)
      const rows = JSON.parse((await this.kv.get(keyOf(binder, day))) ?? '[]') as UsageRow[]
      out.push(...rows.map((r) => ({ ...r, day })))
    }
    return out
  }
}
