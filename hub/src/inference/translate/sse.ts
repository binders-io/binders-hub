import { createHash } from 'node:crypto'

// Server-sent events as both APIs stream them, read a piece at a time (a chunk may end anywhere: mid-line, mid-event,
// mid-character, between a CR and its LF) and written whole.

export interface SseEvent {
  event?: string
  data: string
}

/** Reads events as text arrives, in whatever pieces it comes. */
export class SseReader {
  private buffer = ''

  /** The events whole in what's come so far; the rest waits for more. */
  feed(text: string): SseEvent[] {
    this.buffer += text
    const events: SseEvent[] = []
    for (;;) {
      // An event ends at a blank line: LF LF, CR LF CR LF, or CR CR.
      const match = /\r\n\r\n|\n\n|\r\r/.exec(this.buffer)
      if (!match) break
      const raw = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      const event = parse(raw)
      if (event) events.push(event)
    }
    return events
  }

  /** What's left when the stream ends: a last event with no blank line after it. */
  end(): SseEvent[] {
    const rest = this.buffer
    this.buffer = ''
    const event = rest.trim() ? parse(rest) : undefined
    return event ? [event] : []
  }
}

function parse(raw: string): SseEvent | undefined {
  let event: string | undefined
  const data: string[] = []
  for (const line of raw.split(/\r\n|\n|\r/)) {
    if (!line || line.startsWith(':')) continue
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }
  if (!data.length && !event) return undefined
  return { ...(event ? { event } : {}), data: data.join('\n') }
}

/** One event, written as Anthropic's API writes them: its name, then its data. */
export const anthropicEvent = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`

/** One chunk, written as OpenAI's API writes them: data alone. */
export const chatEvent = (data: unknown) => `data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`

/**
 * A tool call's id as Anthropic's API takes one (letters, digits, _ and -, as Claude Code checks): one already so is
 * kept; another (Kimi's functions.read:0) is made so the same way every time, so a tool result names the call it
 * answers, with a little of a hash so two ids that differ only by what's taken out stay apart.
 */
export function toolId(id: unknown, fallback: string): string {
  const given = typeof id === 'string' && id ? id : fallback
  if (/^[a-zA-Z0-9_-]{1,64}$/.test(given)) return given
  const hash = createHash('sha256').update(given).digest('hex').slice(0, 8)
  return `${given.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50)}_${hash}`
}
