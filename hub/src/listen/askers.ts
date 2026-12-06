import { createHash } from 'node:crypto'
import { eitherWay, type Listener } from '../../../shared/listen.ts'
import type { KV } from '../kv.ts'
import { log } from '../logger.ts'
import type { Inbox } from './inbox.ts'
import { sources, type Line, type Visit } from './sources.ts'

// Asking, for the sources a hub hears by asking (a Slack line, a mailbox, a Twilio number): a Binder's lines kept open
// to the services that keep one, and the rest read when they're due, from where each last got to. Brought in step with
// the listeners on the hub's timer, and at once when one changes. The first read of a source only says where it starts:
// what was there already was there before anyone was listening.

const cursorKey = (listener: string) => `ask-cursor:${listener}`

interface Cursor {
  /** When it was last read, in milliseconds. */
  asked: number
  /** Where the source says it got to. */
  at?: string
}

export class Askers {
  private inbox: Inbox
  private kv: KV
  private now: () => number
  /** The lines open, each with what it was opened with: when that changes, it's opened again. */
  private lines = new Map<string, { line: Line; print: string }>()
  private reading = new Set<string>()
  private stopped = false

  constructor(options: { inbox: Inbox; kv: KV; now?: () => number }) {
    this.inbox = options.inbox
    this.kv = options.kv
    this.now = options.now ?? (() => Date.now())
  }

  /** Whether a listener is one the hub asks, and is listening. */
  private asking(listener: Listener) {
    return eitherWay.includes(listener.kind) && listener.hearing === 'asked' && listener.mode !== 'off'
  }

  /** Brings the lines in step with the listeners, and reads every source that's due. Nothing is waited on long. */
  async tick() {
    if (this.stopped) return
    const wanted = new Set<string>()
    for (const listener of this.inbox.listeners()) {
      const source = sources[listener.kind]
      if (!source || !this.asking(listener)) continue
      wanted.add(listener.id)
      if (source.open) await this.keepOpen(listener).catch((err: unknown) => log.warn({ listener: listener.id, why: err instanceof Error ? err.message : String(err) }, 'Opening a line to a listener’s source failed'))
      else if (source.look && !this.reading.has(listener.id)) void this.read(listener)
    }
    for (const [id, open] of this.lines) {
      if (wanted.has(id)) continue
      open.line.close()
      this.lines.delete(id)
    }
  }

  private async visit(listener: Listener): Promise<Visit> {
    return { listener, keys: await this.inbox.keys(listener.id), inbox: this.inbox, now: this.now }
  }

  private async keepOpen(listener: Listener) {
    const visit = await this.visit(listener)
    // Opened again when anything it was opened with changes: its keys, or how it hears.
    const print = createHash('sha256').update(JSON.stringify([listener.kind, listener.hearing, listener.takes, listener.site, visit.keys])).digest('hex')
    const open = this.lines.get(listener.id)
    if (open?.print === print) return
    open?.line.close()
    const line = sources[listener.kind]!.open!(visit, (heard) => this.inbox.take(listener.id, heard), (failing) => void this.inbox.say(listener.id, { failing }).catch(() => undefined))
    this.lines.set(listener.id, { line, print })
  }

  private async read(listener: Listener) {
    this.reading.add(listener.id)
    try {
      const raw = await this.kv.get(cursorKey(listener.id))
      const cursor = raw ? (JSON.parse(raw) as Cursor) : undefined
      if (cursor && this.now() - cursor.asked < (listener.everyMinutes ?? 5) * 60_000) return
      const keep = (at: string | undefined) => this.kv.set(cursorKey(listener.id), JSON.stringify({ asked: this.now(), ...(at ? { at } : {}) }))
      let found: { heard: import('../../../shared/listen.ts').Heard[]; cursor: string }
      try {
        found = await sources[listener.kind]!.look!(await this.visit(listener), cursor?.at)
      } catch (err) {
        await keep(cursor?.at)
        return this.inbox.say(listener.id, { failing: err instanceof Error ? err.message : 'Couldn’t read it.' })
      }
      // The first read only says where it starts.
      if (cursor?.at !== undefined && found.heard.length) await this.inbox.take(listener.id, found.heard)
      await keep(found.cursor)
      await this.inbox.say(listener.id, {})
    } catch (err) {
      log.warn({ listener: listener.id, why: err instanceof Error ? err.message : String(err) }, 'Reading a listener’s source failed')
    } finally {
      this.reading.delete(listener.id)
    }
  }

  /** Forgets where a source got to, so it starts again from where it is now: when it's pointed somewhere else. */
  async restart(id: string) {
    await this.kv.del(cursorKey(id))
    this.lines.get(id)?.line.close()
    this.lines.delete(id)
  }

  stop() {
    this.stopped = true
    for (const open of this.lines.values()) open.line.close()
    this.lines.clear()
  }
}
