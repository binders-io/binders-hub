import { createHash } from 'node:crypto'
import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import WebSocket from 'ws'
import { log } from '../logger.ts'
import { isRelayFrame, relayBacklog, relayChunk, relayHeaders, relayResponseHeaders, type RelayFrame } from '../../../shared/relay.ts'

// The hub's end of the relay (shared/relay.ts): for a machine the hub reaches but that can't reach the hub, the hub opens
// a channel to it and keeps it open while its run lives, and answers what comes through it as if it had come to the hub
// directly, by asking itself on its own loopback. Only what a machine asks of the hub comes through (relayAllows), and
// what a request says of where it came from is the relay's to say: one address of its own for each channel, so rate
// limits count each run apart, and nothing a machine wrote passes as a proxy's word.

/** A channel to a machine: a WebSocket, or an exchange of POSTs, with the headers its cloud's way in wants. */
export type RelayChannel =
  /** `ca`: the one certificate trusted for it, a run's own (a machine on a public address), whatever its address. */
  | { kind: 'ws'; url: string; headers: Record<string, string>; ca?: string }
  | { kind: 'exchange'; url: string; headers: Record<string, string> }

/** The paths a machine asks of the hub: the runner it fetches, its run's own, its models, its MCP, its live links. */
const exact = ['/mcp', '/api/runner/live', '/api/agent/step', '/api/cloud/run', '/api/brain/machine', '/api/brain/machine/me', '/api/brain/machines/join', '/api/machines/join']
const under = ['/runner/', '/api/cloud/run/', '/api/cloud/model/', '/mcp/']

export function relayAllows(path: string) {
  const at = path.split('?')[0]!
  if (at.includes('/../') || at.endsWith('/..') || at.includes('%2e') || at.includes('%2E')) return false
  return exact.includes(at) || under.some((prefix) => at.startsWith(prefix))
}

/** What says where a request came from: written only by the relay, never carried from the machine. */
const sayWhere = new Set(['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-forwarded-port', 'forwarded', 'x-real-ip', 'cf-connecting-ip', 'x-binders-relay'])

/** One address for a channel, from its id: in the shared address space (100.64.0.0/10), never one of a proxy's. */
export function relayAddress(id: string) {
  const h = createHash('sha256').update(id).digest()
  return `100.${64 + (h[0]! & 63)}.${h[1]}.${h[2]}`
}

type HubStream = { kind: 'http'; request: ClientRequest; response?: IncomingMessage } | { kind: 'ws'; socket: WebSocket; open: boolean; queue: Array<{ data: string | Buffer; binary: boolean }> }

/** What comes through one channel, answered by the hub on its own loopback. */
export class RelaySession {
  private streams = new Map<string, HubStream>()
  private address: string
  private target: { host: string; port: number }
  private out: (frame: RelayFrame) => void
  private backlog: () => number

  constructor(id: string, target: { host: string; port: number }, out: (frame: RelayFrame) => void, backlog: () => number) {
    this.address = relayAddress(id)
    this.target = target
    this.out = out
    this.backlog = backlog
  }

  /** Every request still going ends: the channel it came through is gone. */
  closeAll() {
    for (const [id, stream] of this.streams) {
      this.streams.delete(id)
      if (stream.kind === 'http') stream.request.destroy()
      else stream.socket.terminate()
    }
  }

  private headersFor(given: Record<string, string>) {
    const headers: Record<string, string> = {}
    for (const [name, value] of Object.entries(relayHeaders(given))) if (!sayWhere.has(name)) headers[name] = value
    headers['x-forwarded-for'] = this.address
    return headers
  }

  private async room() {
    while (this.backlog() > relayBacklog) await new Promise((done) => setTimeout(done, 25))
  }

  receive(frame: RelayFrame) {
    switch (frame.t) {
      case 'req':
        return this.open(frame)
      case 'ws':
        return this.openSocket(frame)
      case 'body': {
        const stream = this.streams.get(frame.id)
        if (stream?.kind === 'http') stream.request.write(Buffer.from(frame.data, 'base64'))
        return
      }
      case 'end': {
        const stream = this.streams.get(frame.id)
        if (stream?.kind === 'http') stream.request.end()
        return
      }
      case 'abort': {
        const stream = this.streams.get(frame.id)
        this.streams.delete(frame.id)
        if (stream?.kind === 'http') stream.request.destroy()
        else stream?.socket.terminate()
        return
      }
      case 'msg': {
        const stream = this.streams.get(frame.id)
        if (stream?.kind !== 'ws') return
        const data = frame.binary ? Buffer.from(frame.data, 'base64') : frame.data
        if (stream.open) stream.socket.send(data, { binary: !!frame.binary })
        else stream.queue.push({ data, binary: !!frame.binary })
        return
      }
      case 'close': {
        const stream = this.streams.get(frame.id)
        this.streams.delete(frame.id)
        if (stream?.kind === 'ws') stream.socket.close(validClose(frame.code), frame.reason?.slice(0, 120))
        return
      }
      default:
        return
    }
  }

  private refuse(id: string, status: number, text: string) {
    this.out({ t: 'res', id, status, headers: { 'content-type': 'text/plain; charset=utf-8' } })
    this.out({ t: 'body', id, data: Buffer.from(text).toString('base64') })
    this.out({ t: 'end', id })
  }

  private open(frame: Extract<RelayFrame, { t: 'req' }>) {
    if (!relayAllows(frame.path)) return this.refuse(frame.id, 403, 'Only what a machine asks of the hub comes through its relay.')
    const request = httpRequest({ host: this.target.host, port: this.target.port, method: frame.method, path: frame.path, headers: this.headersFor(frame.headers) })
    this.streams.set(frame.id, { kind: 'http', request })
    request.on('response', (response) => {
      const stream = this.streams.get(frame.id)
      if (stream?.kind !== 'http') return response.destroy()
      stream.response = response
      this.out({ t: 'res', id: frame.id, status: response.statusCode ?? 502, headers: relayResponseHeaders(response.headers) })
      void (async () => {
        try {
          for await (const chunk of response) {
            const buffer = chunk as Buffer
            for (let at = 0; at < buffer.length; at += relayChunk) {
              if (!this.streams.has(frame.id)) return
              this.out({ t: 'body', id: frame.id, data: buffer.subarray(at, at + relayChunk).toString('base64') })
              await this.room()
            }
          }
          if (this.streams.delete(frame.id)) this.out({ t: 'end', id: frame.id })
        } catch {
          if (this.streams.delete(frame.id)) this.out({ t: 'abort', id: frame.id, why: 'The hub’s answer broke off.' })
        }
      })()
    })
    request.on('error', (error) => {
      if (this.streams.delete(frame.id)) this.out({ t: 'abort', id: frame.id, why: error.message })
    })
  }

  private openSocket(frame: Extract<RelayFrame, { t: 'ws' }>) {
    if (!relayAllows(frame.path)) return this.out({ t: 'close', id: frame.id, code: 1008, reason: 'Not through the relay.' })
    const socket = new WebSocket(`ws://${this.target.host.includes(':') ? `[${this.target.host}]` : this.target.host}:${this.target.port}${frame.path}`, frame.protocols ?? [], { headers: this.headersFor(frame.headers), maxPayload: 64 * 1024 * 1024 })
    const stream: HubStream = { kind: 'ws', socket, open: false, queue: [] }
    this.streams.set(frame.id, stream)
    socket.on('open', () => {
      stream.open = true
      this.out({ t: 'wsopen', id: frame.id, ...(socket.protocol ? { protocol: socket.protocol } : {}) })
      for (const queued of stream.queue.splice(0)) socket.send(queued.data, { binary: queued.binary })
    })
    socket.on('message', (data: WebSocket.RawData, binary: boolean) => {
      const buffer = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer)
      this.out({ t: 'msg', id: frame.id, data: binary ? buffer.toString('base64') : buffer.toString('utf8'), ...(binary ? { binary: true } : {}) })
    })
    socket.on('close', (code: number, reason: Buffer) => {
      if (this.streams.delete(frame.id)) this.out({ t: 'close', id: frame.id, code: validClose(code), reason: String(reason).slice(0, 120) })
    })
    socket.on('error', () => {
      if (!stream.open && this.streams.delete(frame.id)) this.out({ t: 'close', id: frame.id, code: 1011, reason: 'The hub didn’t open it.' })
    })
  }
}

function validClose(code?: number) {
  if (!code || code === 1005 || code === 1006 || code === 1015 || code < 1000 || code > 4999 || (code >= 1016 && code < 3000)) return 1000
  return code
}

export interface RelaysOptions {
  /** Where the hub itself listens, for what comes through to ask it. */
  target: { host: string; port: number }
  fetch?: typeof fetch
  /** How long a poll of an exchange may take before it's tried again. */
  pollTimeoutMs?: number
}

/** A channel the hub keeps open to one machine, while its run lives: reopened when it drops. */
class Keeper {
  private stopped = false
  private socket?: WebSocket
  private session?: RelaySession
  private outbox: RelayFrame[] = []
  private outboxBytes = 0
  private sending = false
  private wake?: () => void
  /** When it was last open, for whoever asks how it's doing. */
  openAt = 0
  private id: string
  private channel: () => Promise<RelayChannel>
  private o: RelaysOptions

  constructor(id: string, channel: () => Promise<RelayChannel>, options: RelaysOptions) {
    this.id = id
    this.channel = channel
    this.o = options
    void this.run()
  }

  stop() {
    this.stopped = true
    this.socket?.close()
    this.session?.closeAll()
    this.wake?.()
  }

  get open() {
    return !!this.session && (this.socket ? this.socket.readyState === WebSocket.OPEN : true)
  }

  private async pause(ms: number) {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, ms)
      this.wake = () => {
        clearTimeout(timer)
        done()
      }
    })
    this.wake = undefined
  }

  private async run() {
    let tries = 0
    while (!this.stopped) {
      let channel: RelayChannel
      try {
        channel = await this.channel()
      } catch (error) {
        log.warn({ run: this.id, why: error instanceof Error ? error.message : String(error) }, 'The hub couldn’t find its way to a machine to relay for')
        await this.pause(backoff(tries++))
        continue
      }
      if (channel.kind === 'ws') {
        const lasted = await this.overSocket(channel)
        tries = lasted > 30_000 ? 0 : tries + 1
      } else {
        await this.overExchange(channel)
        tries += 1
      }
      if (!this.stopped) await this.pause(backoff(tries))
    }
  }

  /** The channel as a WebSocket, until it closes: how long it was open. */
  private overSocket(channel: Extract<RelayChannel, { kind: 'ws' }>): Promise<number> {
    return new Promise((done) => {
      const socket = new WebSocket(channel.url, { headers: channel.headers, maxPayload: 64 * 1024 * 1024, handshakeTimeout: 30_000, ...(channel.ca ? { ca: channel.ca, checkServerIdentity: () => undefined } : {}) })
      this.socket = socket
      let opened = 0
      const session = new RelaySession(this.id, this.o.target, (frame) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(frame)), () => socket.bufferedAmount)
      socket.on('open', () => {
        opened = Date.now()
        this.openAt = opened
        this.session = session
      })
      socket.on('message', (data: WebSocket.RawData) => {
        try {
          const frame = JSON.parse(String(data)) as unknown
          if (isRelayFrame(frame)) session.receive(frame)
        } catch {
          // Not a frame.
        }
      })
      const ping = setInterval(() => socket.readyState === WebSocket.OPEN && socket.ping(), 25_000)
      socket.on('close', () => {
        clearInterval(ping)
        session.closeAll()
        if (this.session === session) this.session = undefined
        this.socket = undefined
        done(opened ? Date.now() - opened : 0)
      })
      socket.on('error', () => undefined)
    })
  }

  /** The channel as an exchange: a poll always out for the machine's frames, and the hub's sent in order, one POST at a time. */
  private async overExchange(channel: Extract<RelayChannel, { kind: 'exchange' }>) {
    const fetchImpl = this.o.fetch ?? fetch
    const post = async (body: string, timeout: number) => {
      const fresh = await this.channel().catch(() => channel)
      return fetchImpl(fresh.url, { method: 'POST', headers: { ...fresh.headers, 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(timeout) }).catch(() => undefined)
    }
    const session = new RelaySession(this.id, this.o.target, (frame) => {
      this.outbox.push(frame)
      this.outboxBytes += 'data' in frame ? frame.data.length : 64
      queueMicrotask(() => void sendAll())
    }, () => this.outboxBytes)
    this.session = session
    const sendAll = async () => {
      if (this.sending) return
      this.sending = true
      try {
        while (!this.stopped && this.session === session && this.outbox.length) {
          const batch = this.outbox.splice(0, 64)
          const answer = await post(JSON.stringify({ frames: batch }), 60_000)
          if (!answer?.ok) {
            this.outbox.unshift(...batch)
            await new Promise((done) => setTimeout(done, 1000))
            continue
          }
          this.outboxBytes -= batch.reduce((n, f) => n + ('data' in f ? f.data.length : 64), 0)
        }
      } finally {
        this.sending = false
      }
    }
    let failingSince = 0
    while (!this.stopped) {
      const answer = await post('{"frames":[]}', this.o.pollTimeoutMs ?? 45_000)
      if (!answer?.ok) {
        failingSince ||= Date.now()
        // A machine that isn't there for a minute: what went through it is gone.
        if (Date.now() - failingSince > 60_000) break
        await this.pause(1000)
        continue
      }
      failingSince = 0
      this.openAt = Date.now()
      const body = (await answer.json().catch(() => ({}))) as { frames?: unknown[] }
      for (const frame of body.frames ?? []) if (isRelayFrame(frame)) session.receive(frame)
    }
    session.closeAll()
    if (this.session === session) this.session = undefined
    this.outbox = []
    this.outboxBytes = 0
  }
}

const backoff = (tries: number) => [1, 2, 5, 10, 30][Math.min(tries, 4)]! * 1000

/** The channels the hub keeps open, one for each relayed run. */
export class Relays {
  private kept = new Map<string, Keeper>()
  private o: RelaysOptions

  constructor(options: RelaysOptions) {
    this.o = options
  }

  /** Keeps a channel open to a run's machine, until it's dropped. One already kept stays as it is. */
  keep(id: string, channel: () => Promise<RelayChannel>) {
    if (this.kept.has(id)) return
    this.kept.set(id, new Keeper(id, channel, this.o))
  }

  drop(id: string) {
    this.kept.get(id)?.stop()
    this.kept.delete(id)
  }

  has(id: string) {
    return this.kept.has(id)
  }

  /** Whether the channel to a run's machine is open now. */
  open(id: string) {
    return !!this.kept.get(id)?.open
  }

  stopAll() {
    for (const id of [...this.kept.keys()]) this.drop(id)
  }
}
