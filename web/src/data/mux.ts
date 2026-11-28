import type { FromMux, MachineTerminals, ToMux, ToViewer } from '../../../shared/terminal.ts'

// The multiplexer's one socket to the hub, shared by every pane on the page: each pane is a terminal on one of the
// person's machines, in any binder of theirs. It connects when the first pane or list of machines wants it, comes back
// after the hub restarts or the network drops, and opens every pane again as it was, by its terminal's sid.

/** What a pane hears: its terminal's messages, and that it was let go (`closed`). */
export type PaneMessage = ToViewer | { type: 'closed'; why?: string; again?: boolean }
export type PaneListener = (message: PaneMessage) => void

/** The terminal a pane wants: one already open (sid), or a new one on that agent's machine. */
export interface PaneWant {
  space: string
  agent: string
  sid?: string
  cols?: number
  rows?: number
}

interface Joined {
  /** The pane's name on the wire: new for each opening, so a late word for an earlier one is never taken for this one's. */
  wire: string
  want: PaneWant
  listener: PaneListener
}

const firstRetry = 1000
const lastRetry = 15_000
/** How long the socket stays up with nothing on it: a screen opened again soon after needn't wait for it. */
const idleFor = 10_000

export function muxUrl() {
  const url = new URL('/api/me/terminals/mux', window.location.href)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  return String(url)
}

export class MuxConnection {
  private socket?: WebSocket
  /** Up: the socket opened and hasn't closed. */
  private live = false
  private panes = new Map<string, Joined>()
  private wires = new Map<string, string>()
  private watchers = new Set<(machines: MachineTerminals[]) => void>()
  private retry = firstRetry
  private timer?: number
  private idle?: number
  private made = 0
  /** The hub refused the whole socket, and why: it isn't tried again. */
  refused?: string
  /** Every terminal of the person's, as the hub last said. */
  machines?: MachineTerminals[]

  private url: () => string

  constructor(url: () => string = muxUrl) {
    this.url = url
  }

  /** A terminal in this pane: the one it had is let go first. */
  open(pane: string, want: PaneWant, listener: PaneListener) {
    if (this.panes.has(pane)) this.detach(pane)
    const joined: Joined = { wire: this.wireFor(pane), want: { ...want }, listener }
    this.panes.set(pane, joined)
    if (this.refused) {
      this.forget(pane)
      listener({ type: 'closed', why: this.refused })
      return
    }
    this.connect()
    this.sendOpen(joined)
  }

  /** The pane closes; its terminal goes on. */
  detach(pane: string) {
    const joined = this.panes.get(pane)
    if (!joined) return
    this.send({ type: 'detach', pane: joined.wire })
    this.forget(pane)
    this.idleSoon()
  }

  input(pane: string, data: string) {
    const joined = this.panes.get(pane)
    if (joined) this.send({ type: 'input', pane: joined.wire, data })
  }

  resize(pane: string, cols: number, rows: number) {
    const joined = this.panes.get(pane)
    if (!joined) return
    joined.want.cols = cols
    joined.want.rows = rows
    this.send({ type: 'resize', pane: joined.wire, cols, rows })
  }

  rename(pane: string, name: string) {
    const joined = this.panes.get(pane)
    if (joined) this.send({ type: 'rename', pane: joined.wire, name })
  }

  /** Ends the pane's terminal: its tool is stopped. */
  end(pane: string) {
    const joined = this.panes.get(pane)
    if (joined) this.send({ type: 'end', pane: joined.wire })
  }

  /** The terminal a pane has now, once the hub said it's ready. */
  sidOf(pane: string) {
    return this.panes.get(pane)?.want.sid
  }

  /** Every terminal of the person's, now and as it changes. */
  onMachines(watcher: (machines: MachineTerminals[]) => void) {
    this.watchers.add(watcher)
    if (this.machines) watcher(this.machines)
    if (!this.refused) this.connect()
    return () => {
      this.watchers.delete(watcher)
      this.idleSoon()
    }
  }

  /** Lets everything go, for a fresh start (sign-out, a test). */
  reset() {
    this.stop()
    this.panes.clear()
    this.wires.clear()
    this.watchers.clear()
    this.retry = firstRetry
    this.refused = undefined
    this.machines = undefined
  }

  private wireFor(pane: string) {
    const wire = `${pane}.${(++this.made).toString(36)}`
    this.wires.set(wire, pane)
    return wire
  }

  private forget(pane: string) {
    const joined = this.panes.get(pane)
    if (joined) this.wires.delete(joined.wire)
    this.panes.delete(pane)
  }

  private send(message: FromMux) {
    if (this.live && this.socket) this.socket.send(JSON.stringify(message))
  }

  private sendOpen(joined: Joined) {
    const { space, agent, sid, cols, rows } = joined.want
    this.send({ type: 'open', pane: joined.wire, space, agent, ...(sid ? { sid } : {}), ...(cols && rows ? { cols, rows } : {}) })
  }

  private connect() {
    window.clearTimeout(this.idle)
    this.idle = undefined
    if (this.socket || this.timer !== undefined) return
    const socket = new WebSocket(this.url())
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.live = true
      // Every pane again, each by the terminal it had: the hub opened none of them on this socket yet.
      for (const [pane, joined] of this.panes) {
        this.wires.delete(joined.wire)
        joined.wire = this.wireFor(pane)
        this.sendOpen(joined)
      }
    }
    socket.onmessage = (event) => {
      if (this.socket !== socket) return
      let message: ToMux
      try {
        message = JSON.parse(String(event.data)) as ToMux
      } catch {
        return
      }
      this.heard(message)
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.socket = undefined
      this.live = false
      if (this.refused || (!this.panes.size && !this.watchers.size)) return
      // The hub restarting, or the network: the same panes again, a little later each time it fails.
      for (const joined of this.panes.values()) joined.listener({ type: 'status', text: 'Reconnecting…' })
      this.timer = window.setTimeout(() => {
        this.timer = undefined
        this.connect()
      }, this.retry)
      this.retry = Math.min(lastRetry, this.retry * 2)
    }
  }

  private heard(message: ToMux) {
    if (message.type === 'machines') {
      // It's taken: the next drop starts again from a second.
      this.retry = firstRetry
      this.machines = message.machines ?? []
      for (const watcher of [...this.watchers]) watcher(this.machines)
      return
    }
    if (message.type === 'closed' && message.pane === '*') {
      this.refused = message.why ?? 'The hub refused the terminals’ connection.'
      for (const [pane, joined] of [...this.panes]) {
        this.forget(pane)
        joined.listener({ type: 'closed', why: this.refused })
      }
      this.stop()
      return
    }
    const pane = this.wires.get(message.pane)
    const joined = pane === undefined ? undefined : this.panes.get(pane)
    if (pane === undefined || !joined) return
    if (message.type === 'ready') joined.want.sid = message.session.sid
    if (message.type === 'closed') {
      if (message.again) {
        // It fell behind and was let go: open it again, which brings what it wrote so far.
        joined.listener({ type: 'status', text: 'Catching up…' })
        this.wires.delete(joined.wire)
        joined.wire = this.wireFor(pane)
        this.sendOpen(joined)
        return
      }
      this.forget(pane)
    }
    joined.listener(message)
  }

  private idleSoon() {
    if (this.panes.size || this.watchers.size || this.idle !== undefined) return
    this.idle = window.setTimeout(() => {
      this.idle = undefined
      if (!this.panes.size && !this.watchers.size) this.stop()
    }, idleFor)
  }

  private stop() {
    window.clearTimeout(this.timer)
    window.clearTimeout(this.idle)
    this.timer = undefined
    this.idle = undefined
    const socket = this.socket
    this.socket = undefined
    this.live = false
    socket?.close()
  }
}

/** The page's one multiplexer. */
export const mux = new MuxConnection()
