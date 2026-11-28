import { randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import { terminalName, termSize, type FromMux, type FromRunner, type FromViewer, type MachineTerminals, type TerminalInfo, type ToMux, type ToRunner, type ToViewer } from '../../shared/terminal.ts'

/** A binder's agent, as terminals know it: "space/agent". */
export type AgentKey = string

/**
 * The agents' terminals: each runner's live link, and who has which of its terminals open. What a terminal writes goes
 * to everyone who has it open; what they type goes to it. The hub keeps nothing of it: the runner has the terminals and
 * what they wrote, so they outlast the hub restarting.
 */
export class Terminals extends EventEmitter<{ change: [AgentKey] }> {
  private runners = new Map<AgentKey, WebSocket>()
  private open = new Map<AgentKey, TerminalInfo[]>()
  /** Each terminal's agent: a runner can only speak for its own. */
  private agentOf = new Map<string, AgentKey>()
  private viewers = new Map<string, Map<string, Watcher>>()
  /** Names given here, kept too: a runner from before names were kept on it doesn't, and shows them anyway. */
  private names = new Map<string, string>()
  private named = (s: TerminalInfo): TerminalInfo => (this.names.has(s.sid) ? { ...s, name: this.names.get(s.sid) || undefined } : s)

  /** Whether the agent's runner is linked, and its terminals open now. */
  list(key: AgentKey) {
    return { online: this.runners.has(key), sessions: (this.open.get(key) ?? []).map(this.named) }
  }

  /** A runner's live link: it says who it is first (its agent's token), then speaks for that agent's terminals alone. */
  runner(socket: WebSocket, who: (token: string) => Promise<AgentKey | undefined>) {
    let key: AgentKey | undefined
    const ping = setInterval(() => socket.readyState === socket.OPEN && socket.ping(), 25_000)
    const hello = setTimeout(() => !key && socket.close(4001, 'Say who you are first.'), 10_000)
    // One message at a time, in order: a runner says hello and its terminals straight after, and the list mustn't be
    // dropped while the hub is still finding out whose token it was.
    let turn: Promise<void> = Promise.resolve()
    socket.on('message', (raw) => {
      turn = turn.then(() => heard(raw), () => heard(raw))
    })
    const heard = async (raw: unknown) => {
      let message: FromRunner
      try {
        message = JSON.parse(String(raw)) as FromRunner
      } catch {
        return
      }
      if (!key) {
        if (message.type !== 'hello') return
        key = await who(String(message.token ?? ''))
        clearTimeout(hello)
        if (!key) return socket.close(4003, 'This hub doesn’t know that token.')
        // A runner linking again (or a second one for the same agent) takes over.
        const before = this.runners.get(key)
        this.runners.set(key, socket)
        if (before && before !== socket) before.close(4000, 'Another runner for this agent linked.')
        for (const [sid, agent] of this.agentOf) if (agent === key) this.toViewers(sid, { type: 'status', text: 'The runner is back.' })
        this.emit('change', key)
        return
      }
      switch (message.type) {
        case 'sessions': {
          const sessions = (message.sessions ?? []).filter((s) => typeof s?.sid === 'string').map(this.named)
          this.open.set(key, sessions)
          for (const s of sessions) if ((this.agentOf.get(s.sid) ?? key) === key) this.agentOf.set(s.sid, key)
          // Each open one as it is now, to whoever has it open (renamed in another tab, say).
          for (const s of sessions) if (this.agentOf.get(s.sid) === key) this.toViewers(s.sid, { type: 'session', session: s })
          this.emit('change', key)
          break
        }
        case 'output':
          if (this.agentOf.get(message.sid) === key) this.toViewers(message.sid, { type: 'output', data: String(message.data) })
          break
        case 'replay': {
          if (this.agentOf.get(message.sid) !== key) break
          const viewer = this.viewers.get(message.sid)?.get(message.viewer)
          const found = this.open.get(key)?.find((s) => s.sid === message.sid)
          const session = found && this.named(found)
          if (viewer) {
            viewer.send({ type: 'replay', data: String(message.data) })
            if (session) viewer.send({ type: 'ready', session })
          }
          break
        }
        case 'exit':
          if (this.agentOf.get(message.sid) !== key) break
          this.toViewers(message.sid, { type: 'exit', code: message.code ?? null, why: message.why })
          for (const viewer of [...(this.viewers.get(message.sid)?.values() ?? [])]) viewer.close()
          this.viewers.delete(message.sid)
          this.agentOf.delete(message.sid)
          this.names.delete(message.sid)
          break
      }
    }
    socket.on('close', () => {
      clearInterval(ping)
      clearTimeout(hello)
      if (!key || this.runners.get(key) !== socket) return
      this.runners.delete(key)
      this.emit('change', key)
      for (const [sid, agent] of this.agentOf) if (agent === key) this.toViewers(sid, { type: 'status', text: 'The runner went away. Its terminal keeps going there, and shows here again once it’s back.' })
    })
  }

  /**
   * Someone with a terminal open in the web app (the hub has checked it's the agent's owner): a terminal of theirs
   * opened again, or a new one, on a socket of its own.
   */
  viewer(socket: WebSocket, key: AgentKey, by: string, want: { sid?: string; cols?: unknown; rows?: unknown }) {
    const joined = this.join({ send: (message) => send(socket, message), close: () => socket.close(1000) }, key, by, want)
    if (!joined) return
    const ping = setInterval(() => socket.readyState === socket.OPEN && socket.ping(), 25_000)
    socket.on('message', (raw) => {
      try {
        joined.heard(JSON.parse(String(raw)) as FromViewer)
      } catch {
        // Not a message.
      }
    })
    socket.on('close', () => {
      clearInterval(ping)
      joined.leave()
    })
  }

  /**
   * The web app's multiplexer: one socket for every pane a person has open, each a terminal on one of their machines.
   * `reach` says which agent a pane may open (the hub has checked the person owns it, in a binder they're in, as for one
   * terminal), and `machines` lists every terminal of theirs: sent on joining, and again when one of theirs changes. A
   * pane that falls too far behind (a slow connection, a terminal pouring out) is let go and told to open again, which
   * brings what it wrote so far.
   */
  mux(socket: WebSocket, by: string, reach: { agent(space: string, agent: string): Promise<AgentKey>; machines(): Promise<{ keys: AgentKey[]; list: () => MachineTerminals[] }> }) {
    const panes = new Map<string, { leave(): void; heard(message: FromViewer): void }>()
    const out = (message: ToMux) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
    }
    let mine: AgentKey[] = []
    let listed: (() => MachineTerminals[]) | undefined
    const tell = async () => {
      const found = await reach.machines().catch(() => undefined)
      if (!found) return
      mine = found.keys
      listed = found.list
      out({ type: 'machines', machines: listed() })
    }
    void tell()
    // One of theirs changed: the list again, once, a moment later.
    let soon: NodeJS.Timeout | undefined
    const changed = (key: AgentKey) => {
      if (!mine.includes(key) || soon) return
      soon = setTimeout(() => {
        soon = undefined
        if (listed) out({ type: 'machines', machines: listed() })
      }, 150)
    }
    this.on('change', changed)
    const ping = setInterval(() => socket.readyState === socket.OPEN && socket.ping(), 25_000)
    const close = (pane: string, why?: string, again?: boolean) => {
      panes.get(pane)?.leave()
      panes.delete(pane)
      out({ type: 'closed', pane, ...(why ? { why } : {}), ...(again ? { again } : {}) })
    }
    socket.on('message', async (raw) => {
      let message: FromMux
      try {
        message = JSON.parse(String(raw)) as FromMux
      } catch {
        return
      }
      const pane = typeof message.pane === 'string' ? message.pane.slice(0, 64) : ''
      if (!pane) return
      if (message.type === 'open') {
        if (panes.has(pane)) close(pane)
        try {
          const key = await reach.agent(String(message.space ?? ''), String(message.agent ?? ''))
          const watcher: Watcher = {
            send: (sent) => {
              // Too far behind: what it would draw is let go, and the pane opens again from what the terminal wrote so far.
              if (socket.bufferedAmount > muxBehindBytes && sent.type === 'output') return close(pane, 'It fell behind: opening it again.', true)
              out({ ...sent, pane })
            },
            close: () => close(pane),
          }
          const joined = this.join(watcher, key, by, { sid: message.sid, cols: message.cols, rows: message.rows })
          if (joined) panes.set(pane, joined)
        } catch (error) {
          out({ type: 'closed', pane, why: (error as Error).message })
        }
        return
      }
      if (message.type === 'detach') return close(pane)
      panes.get(pane)?.heard(message)
    })
    socket.on('close', () => {
      clearInterval(ping)
      clearTimeout(soon)
      this.off('change', changed)
      for (const joined of panes.values()) joined.leave()
      panes.clear()
    })
  }

  /** One viewer joined to a terminal: a new one opened on the agent's runner, or one already open attached to. */
  private join(watcher: Watcher, key: AgentKey, by: string, want: { sid?: string; cols?: unknown; rows?: unknown }) {
    const runner = this.runners.get(key)
    if (!runner) {
      watcher.send({ type: 'error', text: 'The agent’s runner isn’t linked: start it (runner 0.7.2 or newer), then open the terminal again.' })
      watcher.close()
      return undefined
    }
    const size = termSize(want.cols, want.rows)
    const viewer = randomBytes(6).toString('hex')
    const known = want.sid ? (this.open.get(key) ?? []).find((s) => s.sid === want.sid) : undefined
    if (want.sid && !known) {
      watcher.send({ type: 'exit', code: null, why: 'That terminal has ended.' })
      watcher.close()
      return undefined
    }
    const sid = known?.sid ?? `t${randomBytes(6).toString('hex')}`
    this.agentOf.set(sid, key)
    const watching = this.viewers.get(sid) ?? new Map<string, Watcher>()
    watching.set(viewer, watcher)
    this.viewers.set(sid, watching)
    const toRunner = (message: ToRunner) => {
      const now = this.runners.get(key)
      if (now?.readyState === now?.OPEN) now!.send(JSON.stringify(message))
    }
    if (known) {
      toRunner({ type: 'attach', sid, viewer })
      toRunner({ type: 'resize', sid, ...size })
    } else {
      watcher.send({ type: 'status', text: 'Starting it on the agent’s machine…' })
      toRunner({ type: 'open', sid, by, ...size, viewer })
    }
    return {
      heard: (message: FromViewer) => {
        if (message.type === 'input' && typeof message.data === 'string') toRunner({ type: 'input', sid, data: message.data.slice(0, 100_000) })
        else if (message.type === 'resize') toRunner({ type: 'resize', sid, ...termSize(message.cols, message.rows) })
        else if (message.type === 'end') toRunner({ type: 'close', sid })
        else if (message.type === 'rename') {
          const name = terminalName(message.name)
          this.names.set(sid, name)
          toRunner({ type: 'rename', sid, name })
          // Everyone with it open, and the sidebar, at once; a runner that keeps names says so again shortly.
          const session = this.open.get(key)?.find((s) => s.sid === sid)
          if (session) this.toViewers(sid, { type: 'session', session: this.named(session) })
          this.emit('change', key)
        }
      },
      leave: () => {
        this.viewers.get(sid)?.delete(viewer)
      },
    }
  }

  private toViewers(sid: string, message: ToViewer) {
    for (const viewer of [...(this.viewers.get(sid)?.values() ?? [])]) viewer.send(message)
  }
}

/** Where a terminal's output goes: a socket of its own, or a pane of the multiplexer's. */
interface Watcher {
  send(message: ToViewer): void
  close(): void
}

/** How much a multiplexer's socket may have waiting to go before a pane pouring out is let go and opened again. */
export const muxBehindBytes = 8 * 1024 * 1024

const send = (socket: WebSocket, message: ToViewer) => {
  if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message))
}
