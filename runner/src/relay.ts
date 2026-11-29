import { randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { isRelayFrame, relayBacklog, relayChunk, relayHeaders, relayKeyHeader, type RelayFrame } from '../../shared/relay.ts'

// The machine's end of the relay (shared/relay.ts): a proxy on the machine that everything there calls as the hub (its
// BINDERS_URL), and the way in for the channel the hub opens to carry it all: a WebSocket, or an exchange of POSTs
// where the cloud's way in passes only plain requests (Azure's session pools). A request made while the hub's channel
// isn't open waits for it a while, as one made while the hub restarts would.

/** Where frames for the hub go now: the open WebSocket, or the exchange's outbox. */
interface Link {
  send(frame: RelayFrame): void
  /** How much is waiting to go out on it. */
  backlog(): number
  close(): void
}

type Stream =
  | { kind: 'http'; response: ServerResponse; started: boolean }
  | { kind: 'opening'; request: IncomingMessage; socket: Duplex; head: Buffer }
  | { kind: 'ws'; client: WebSocket }

export interface MachineRelayOptions {
  /** The key the hub opens its channel with, for this run. */
  key: string
  /** How long a request waits for the hub's channel before it's turned away. */
  waitMs?: number
  /** How long the hub's poll is held when there's nothing for it. */
  pollMs?: number
  /** How long the exchange stays open after the hub's last poll. */
  lingerMs?: number
}

/** The most an exchange's answer carries, so a cloud's way in takes it. */
const exchangeMost = 2 * 1024 * 1024

export class MachineRelay {
  private key: Buffer
  private o: Required<Omit<MachineRelayOptions, 'key'>>
  private link?: Link
  private waiting: Array<() => void> = []
  private streams = new Map<string, Stream>()
  /** The local clients' WebSockets, opened once the hub has opened its end. */
  private locals = new WebSocketServer({ noServer: true, handleProtocols: (_offered, request) => chosen.get(request) ?? false })
  /** The hub's channel, when it comes as a WebSocket. */
  private channels = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
  private servers: Server[] = []
  // The exchange: frames for the hub, kept until its next poll takes them.
  private outbox: RelayFrame[] = []
  private outboxBytes = 0
  private polls: Array<(frames: RelayFrame[]) => void> = []
  private lastPoll = 0
  private watch?: NodeJS.Timeout

  constructor(options: MachineRelayOptions) {
    this.key = Buffer.from(options.key)
    this.o = { waitMs: options.waitMs ?? 60_000, pollMs: options.pollMs ?? 25_000, lingerMs: options.lingerMs ?? 60_000 }
    this.watch = setInterval(() => this.lapse(), 5_000)
    this.watch.unref?.()
  }

  /** Whether the hub's channel is open now. */
  get linked() {
    return !!this.link
  }

  /** The proxy everything on this machine calls as the hub: listening here, its address given back. */
  async listen(host = '127.0.0.1', port = 0): Promise<string> {
    const server = createServer((request, response) => void this.proxy(request, response))
    server.on('upgrade', (request, socket, head) => void this.proxyUpgrade(request, socket, head))
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(port, host, () => done())
    })
    this.servers.push(server)
    const at = server.address() as AddressInfo
    return `http://${host.includes(':') ? `[${host}]` : host}:${at.port}`
  }

  /** Whether a request is the hub's channel, with this run's key. */
  private keyed(request: IncomingMessage) {
    const given = Buffer.from(String(request.headers[relayKeyHeader] ?? ''))
    return given.length === this.key.length && timingSafeEqual(given, this.key)
  }

  private static isChannel(request: IncomingMessage) {
    return new URL(request.url ?? '/', 'http://machine').pathname === '/relay'
  }

  /** The hub's channel as a WebSocket, on a server of the machine's own: true when it was one (taken, or turned away). */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (!MachineRelay.isChannel(request)) return false
    if (!this.keyed(request)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      return true
    }
    this.channels.handleUpgrade(request, socket, head, (channel) => this.attach(channel))
    return true
  }

  /** The hub's channel as an exchange (POST /relay): true when the request was one, answered. */
  exchange(request: IncomingMessage, response: ServerResponse): boolean {
    if (!MachineRelay.isChannel(request) || request.method !== 'POST') return false
    void this.answerExchange(request, response)
    return true
  }

  /** Ends it all: the proxy, the channel, every request through it. */
  close() {
    clearInterval(this.watch)
    this.drop()
    for (const server of this.servers) server.close()
    this.servers = []
  }

  // The channel ------------------------------------------------------------------------------------------------------

  private attach(channel: WebSocket) {
    this.drop()
    const link: Link = { send: (frame) => channel.send(JSON.stringify(frame)), backlog: () => channel.bufferedAmount, close: () => channel.close() }
    this.link = link
    channel.on('message', (data: RawData) => {
      try {
        const frame = JSON.parse(String(data)) as unknown
        if (isRelayFrame(frame)) this.receive(frame)
      } catch {
        // Not a frame: nothing to do with it.
      }
    })
    channel.on('close', () => {
      if (this.link === link) this.drop()
    })
    channel.on('error', () => undefined)
    this.linkedNow()
  }

  private exchangeLink(): Link {
    return {
      send: (frame) => {
        this.outbox.push(frame)
        this.outboxBytes += 'data' in frame ? frame.data.length : 64
        if (this.polls.length) setImmediate(() => this.flush())
      },
      backlog: () => this.outboxBytes,
      close: () => this.flush(),
    }
  }

  private async answerExchange(request: IncomingMessage, response: ServerResponse) {
    const answer = (status: number, value: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(JSON.stringify(value))
    }
    if (!this.keyed(request)) return answer(401, { error: 'Not this run’s hub.' })
    let body: { frames?: unknown[] }
    try {
      const chunks: Buffer[] = []
      let size = 0
      for await (const chunk of request) {
        size += (chunk as Buffer).length
        if (size > 16 * 1024 * 1024) return answer(413, { error: 'More than an exchange carries.' })
        chunks.push(chunk as Buffer)
      }
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as { frames?: unknown[] }
    } catch {
      return answer(400, { error: 'That isn’t an exchange.' })
    }
    this.lastPoll = Date.now()
    if (!this.link) {
      this.link = Object.assign(this.exchangeLink(), { exchange: true })
      this.linkedNow()
    }
    const frames = (body.frames ?? []).filter(isRelayFrame)
    // Frames from the hub: taken, and answered at once. Its poll for frames of the machine's comes on its own.
    if (frames.length) {
      for (const frame of frames) this.receive(frame)
      return answer(200, { frames: [] })
    }
    if (this.outbox.length) return answer(200, { frames: this.take() })
    const timer = setTimeout(() => {
      this.polls = this.polls.filter((p) => p !== give)
      answer(200, { frames: this.take() })
    }, this.o.pollMs)
    const give = (out: RelayFrame[]) => {
      clearTimeout(timer)
      answer(200, { frames: out })
    }
    this.polls.push(give)
    response.on('close', () => {
      clearTimeout(timer)
      this.polls = this.polls.filter((p) => p !== give)
    })
  }

  /** Frames for the hub, as many as one answer carries. */
  private take(): RelayFrame[] {
    const out: RelayFrame[] = []
    let size = 0
    while (this.outbox.length && (out.length === 0 || size < exchangeMost)) {
      const frame = this.outbox.shift()!
      const weight = 'data' in frame ? frame.data.length : 64
      size += weight
      this.outboxBytes -= weight
      out.push(frame)
    }
    return out
  }

  private flush() {
    while (this.polls.length && this.outbox.length) this.polls.shift()!(this.take())
  }

  /** The exchange is over when the hub hasn't polled for a while: what went through it ends. */
  private lapse() {
    const link = this.link as (Link & { exchange?: boolean }) | undefined
    if (link?.exchange && !this.polls.length && Date.now() - this.lastPoll > this.o.lingerMs) this.drop()
  }

  private linkedNow() {
    const waiting = this.waiting
    this.waiting = []
    for (const go of waiting) go()
  }

  /** The channel's gone: everything that went through it ends, and what comes next waits for the next one. */
  private drop() {
    const link = this.link
    this.link = undefined
    this.outbox = []
    this.outboxBytes = 0
    for (const give of this.polls.splice(0)) give([])
    link?.close()
    for (const [id, stream] of this.streams) {
      this.streams.delete(id)
      if (stream.kind === 'http') stream.response.destroy()
      else if (stream.kind === 'opening') stream.socket.destroy()
      else stream.client.close(1012, 'The hub’s channel closed.')
    }
  }

  /** The channel, open now or once the hub opens it. */
  private ready(): Promise<Link> {
    if (this.link) return Promise.resolve(this.link)
    return new Promise((done, fail) => {
      const timer = setTimeout(() => {
        this.waiting = this.waiting.filter((w) => w !== go)
        fail(new Error('The hub hasn’t reached this machine.'))
      }, this.o.waitMs)
      const go = () => {
        clearTimeout(timer)
        if (this.link) done(this.link)
        else fail(new Error('The hub hasn’t reached this machine.'))
      }
      this.waiting.push(go)
    })
  }

  private send(frame: RelayFrame) {
    this.link?.send(frame)
  }

  /** Waits while too much is waiting to go out. */
  private async room() {
    while (this.link && this.link.backlog() > relayBacklog) await new Promise((done) => setTimeout(done, 25))
  }

  // What the hub sends -----------------------------------------------------------------------------------------------

  private receive(frame: RelayFrame) {
    const stream = this.streams.get(frame.id)
    if (!stream) return
    switch (frame.t) {
      case 'res':
        if (stream.kind !== 'http' || stream.started) return
        stream.started = true
        stream.response.writeHead(frame.status, frame.headers)
        return
      case 'body':
        if (stream.kind === 'http') stream.response.write(Buffer.from(frame.data, 'base64'))
        return
      case 'end':
        if (stream.kind !== 'http') return
        this.streams.delete(frame.id)
        stream.response.end()
        return
      case 'abort':
        this.streams.delete(frame.id)
        if (stream.kind === 'http') stream.response.destroy()
        else if (stream.kind === 'opening') stream.socket.destroy()
        else stream.client.terminate()
        return
      case 'wsopen':
        if (stream.kind !== 'opening') return
        if (frame.protocol) chosen.set(stream.request, frame.protocol)
        this.locals.handleUpgrade(stream.request, stream.socket, stream.head, (client) => {
          if (!this.streams.has(frame.id)) return client.terminate()
          this.streams.set(frame.id, { kind: 'ws', client })
          client.on('message', (data: RawData, binary: boolean) => this.send({ t: 'msg', id: frame.id, data: binary ? toBuffer(data).toString('base64') : String(data), ...(binary ? { binary: true } : {}) }))
          client.on('close', (code: number, reason: Buffer) => {
            if (this.streams.delete(frame.id)) this.send({ t: 'close', id: frame.id, code: closeCode(code), reason: String(reason).slice(0, 120) })
          })
          client.on('error', () => undefined)
        })
        return
      case 'msg':
        if (stream.kind === 'ws') stream.client.send(frame.binary ? Buffer.from(frame.data, 'base64') : frame.data, { binary: !!frame.binary })
        return
      case 'close':
        this.streams.delete(frame.id)
        if (stream.kind === 'opening') {
          stream.socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        } else if (stream.kind === 'ws') stream.client.close(closeCode(frame.code), frame.reason?.slice(0, 120))
        return
      default:
        return
    }
  }

  // What this machine asks of the hub --------------------------------------------------------------------------------

  private async proxy(request: IncomingMessage, response: ServerResponse) {
    if (MachineRelay.isChannel(request) && this.exchange(request, response)) return
    try {
      await this.ready()
    } catch (error) {
      response.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
      response.end(error instanceof Error ? error.message : 'The hub isn’t reachable.')
      return
    }
    const id = randomUUID()
    this.streams.set(id, { kind: 'http', response, started: false })
    response.on('close', () => {
      if (this.streams.delete(id)) this.send({ t: 'abort', id, why: 'The machine stopped waiting.' })
    })
    this.send({ t: 'req', id, method: request.method ?? 'GET', path: request.url ?? '/', headers: relayHeaders(request.headers) })
    try {
      for await (const chunk of request) {
        const buffer = chunk as Buffer
        for (let at = 0; at < buffer.length; at += relayChunk) {
          if (!this.streams.has(id)) return
          this.send({ t: 'body', id, data: buffer.subarray(at, at + relayChunk).toString('base64') })
          await this.room()
        }
      }
      if (this.streams.has(id)) this.send({ t: 'end', id })
    } catch {
      if (this.streams.delete(id)) this.send({ t: 'abort', id, why: 'The machine’s request broke off.' })
    }
  }

  private async proxyUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    if (MachineRelay.isChannel(request) && this.upgrade(request, socket, head)) return
    try {
      await this.ready()
    } catch {
      socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
      return
    }
    const id = randomUUID()
    this.streams.set(id, { kind: 'opening', request, socket, head })
    socket.on('close', () => {
      const stream = this.streams.get(id)
      if (stream?.kind === 'opening' && this.streams.delete(id)) this.send({ t: 'abort', id })
    })
    const protocols = String(request.headers['sec-websocket-protocol'] ?? '').split(',').map((p) => p.trim()).filter(Boolean)
    this.send({ t: 'ws', id, path: request.url ?? '/', headers: relayHeaders(request.headers), ...(protocols.length ? { protocols } : {}) })
  }
}

/** The subprotocol the hub's end chose, for the local client's handshake. */
const chosen = new WeakMap<IncomingMessage, string>()

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data
  if (Array.isArray(data)) return Buffer.concat(data)
  return Buffer.from(data as ArrayBuffer)
}

/** A close code a WebSocket may be closed with by its end (1005, 1006 and 1015 are said, never sent). */
export function closeCode(code?: number) {
  if (!code || code === 1005 || code === 1006 || code === 1015 || code < 1000 || code > 4999 || (code >= 1016 && code < 3000)) return 1000
  return code
}
