import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { execFileSync } from 'node:child_process'
import WebSocket from 'ws'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Webhooks } from '../src/webhooks.ts'
import { IssuesSaver } from '../src/savers/issues.ts'
import { Terminals } from '../../runner/src/terminal.ts'
import { Terminals as Relay } from '../src/terminals.ts'
import { EventEmitter } from 'node:events'
import type { MachineTerminals, ToMux, ToViewer } from '../../shared/terminal.ts'
import { oneSpace, seed, tempDir, until } from './helpers.ts'

async function setUp() {
  const hub = new Hub(new MemoryLog())
  await hub.start(seed())
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, {})
  const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const actions = new Actions(hub, github)
  const issues = new IssuesSaver(hub, github, { quietMs: 20 })
  const app = await buildServer(oneSpace(kv, { hub, actions, webhooks: new Webhooks(hub, actions, issues), github, issues }), { auth }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const signIn = async (login: string) => {
    const response = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
    return /binders_session=[^;]+/.exec(response.headers.get('set-cookie') ?? '')![0]
  }
  return { url, signIn, close: () => app.close() }
}

/** The web app's side of a terminal: what the hub sent, as one screen of text, and each message. */
function viewer(url: string, cookie: string, query: string, origin = 'http://hub.test') {
  const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/api/terminal?${query}`, { headers: { cookie, origin } })
  const got: ToViewer[] = []
  socket.on('message', (raw) => got.push(JSON.parse(String(raw)) as ToViewer))
  const screen = () => got.map((m) => (m.type === 'output' || m.type === 'replay' ? m.data : '')).join('')
  const send = (message: unknown) => socket.send(JSON.stringify(message))
  return { socket, got, screen, send, opened: new Promise((done) => socket.once('open', done)) }
}

// The runner's terminals need python3 on its machine; without it here, there's nothing to try.
const python = (() => {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

describe('a runner’s live link', () => {
  it('keeps the terminals a runner lists straight after its hello, while the hub is still checking whose token it is', async () => {
    const relay = new Relay()
    const socket = Object.assign(new EventEmitter(), { OPEN: 1, readyState: 1, ping() {}, send() {}, close() {} })
    relay.runner(socket as never, async () => {
      await new Promise((done) => setTimeout(done, 30))
      return 'b1/a1'
    })
    try {
      socket.emit('message', JSON.stringify({ type: 'hello', token: 't' }))
      socket.emit('message', JSON.stringify({ type: 'sessions', sessions: [{ sid: 'run-abc123', tool: 'Claude Code', by: 'Builder', startedAt: new Date().toISOString(), dir: '/work' }] }))
      await until(() => relay.list('b1/a1').online)
      await new Promise((done) => setTimeout(done, 50))
      assert.deepEqual(relay.list('b1/a1').sessions.map((s) => s.sid), ['run-abc123'])
    } finally {
      // Its ping and hello timers go with the link.
      socket.emit('close')
    }
  })
})

describe('the multiplexer', () => {
  /** The web app's multiplexer: one socket, each message for a pane. */
  function mux(url: string, cookie: string, origin = 'http://hub.test') {
    const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/api/me/terminals/mux`, { headers: { cookie, origin } })
    const got: ToMux[] = []
    socket.on('message', (raw) => got.push(JSON.parse(String(raw)) as ToMux))
    const screen = (pane: string) => got.map((m) => ('pane' in m && m.pane === pane && (m.type === 'output' || m.type === 'replay') ? m.data : '')).join('')
    const send = (message: unknown) => socket.send(JSON.stringify(message))
    return { socket, got, screen, send, opened: new Promise((done) => socket.once('open', done)) }
  }

  it('carries every pane of a person’s on one socket, lists their machines, and opens only their own agents', { skip: python ? false : 'no python3 here' }, async () => {
    const { url, signIn, close } = await setUp()
    const you = await signIn('you')
    const made = await (await fetch(`${url}/api/agents`, { method: 'POST', headers: { cookie: you, 'x-binders': '1', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Builder' }) })).json() as { agent: { id: string }; token: string }
    const id = made.agent.id
    const dir = await tempDir('mux')
    const runner = new Terminals({
      hubUrl: url, token: made.token, version: 'test', log: () => {},
      start: async () => ({ command: 'sh', args: ['-c', 'printf "ready\\n"; while read line; do echo "got $line"; done'], cwd: dir, env: {}, tool: 'Stand-in' }),
    })
    runner.start()
    const machines = async (cookie = you) => (await fetch(`${url}/api/me/terminals`, { headers: { cookie } })).json() as Promise<MachineTerminals[]>
    await until(async () => (await machines())[0]?.online === true)
    const [mine] = await machines()
    assert.deepEqual([mine.agentName, mine.sessions.length], ['Builder', 0])
    const space = mine.space

    const m = mux(url, you)
    await m.opened
    await until(() => m.got.some((x) => x.type === 'machines'))
    // Two new terminals, each in a pane of its own, on the one socket: what's typed in one shows in that one alone.
    m.send({ type: 'open', pane: 'left', space, agent: id, cols: 80, rows: 20 })
    m.send({ type: 'open', pane: 'right', space, agent: id, cols: 80, rows: 20 })
    await until(() => m.screen('left').includes('ready') && m.screen('right').includes('ready'))
    m.send({ type: 'input', pane: 'left', data: 'one\r' })
    m.send({ type: 'input', pane: 'right', data: 'two\r' })
    await until(() => m.screen('left').includes('got one') && m.screen('right').includes('got two'))
    assert.ok(!m.screen('left').includes('got two') && !m.screen('right').includes('got one'))
    // The list follows: both are there, on the socket and the route.
    await until(() => m.got.some((x) => x.type === 'machines' && x.machines[0]?.sessions.length === 2))
    const left = m.got.find((x) => x.type === 'ready' && x.pane === 'left')
    const sid = left && left.type === 'ready' ? left.session.sid : ''
    // A third pane opens the left one again: what it wrote so far. Detached, the terminal goes on.
    m.send({ type: 'open', pane: 'again', space, agent: id, sid })
    await until(() => m.got.some((x) => x.type === 'replay' && x.pane === 'again' && x.data.includes('got one')))
    m.send({ type: 'detach', pane: 'left' })
    await until(() => m.got.some((x) => x.type === 'closed' && x.pane === 'left'))
    m.send({ type: 'input', pane: 'again', data: 'three\r' })
    await until(() => m.screen('again').includes('got three'))

    // Someone else's socket: their list is empty, and opening this agent is refused, pane by pane.
    const other = await signIn('other')
    assert.deepEqual(await machines(other), [])
    const theirs = mux(url, other)
    await theirs.opened
    theirs.send({ type: 'open', pane: 'p', space, agent: id, sid })
    await until(() => theirs.got.some((x) => x.type === 'closed' && x.pane === 'p' && /only an agent’s owner/.test(x.why ?? '')))
    assert.equal(theirs.screen('p'), '')
    // Not from the hub's own pages: refused outright.
    const elsewhere = mux(url, you, 'https://evil.test')
    await until(() => elsewhere.got.some((x) => x.type === 'closed' && /own pages/.test(x.why ?? '')))
    for (const s of [m, theirs, elsewhere]) s.socket.close()
    runner.stop()
    await close()
  })
})

describe('a person’s terminal layout', () => {
  it('is kept for them on the hub, theirs alone, and not past what the hub keeps', async () => {
    const { url, signIn, close } = await setUp()
    const you = await signIn('you')
    const other = await signIn('other')
    const get = async (cookie: string) => (await (await fetch(`${url}/api/me/layouts`, { headers: { cookie } })).json() as { layouts: unknown }).layouts
    const put = (cookie: string, layouts: unknown) => fetch(`${url}/api/me/layouts`, { method: 'PUT', headers: { cookie, 'x-binders': '1', 'content-type': 'application/json' }, body: JSON.stringify({ layouts }) })
    assert.equal(await get(you), null)
    const layout = { workspaces: [{ name: 'Flags', root: { pane: 'p1', kind: 'terminal', space: 'main', agent: 'a1', sid: 't1' } }] }
    assert.equal((await put(you, layout)).status, 200)
    assert.deepEqual(await get(you), layout)
    assert.equal(await get(other), null)
    assert.equal((await put(you, { big: 'x'.repeat(120_000) })).status, 422)
    assert.deepEqual(await get(you), layout)
    await close()
  })
})

describe('agents’ terminals', () => {
  it('opens the agent’s tool on its runner for its owner alone, passes typing both ways, and opens it again as it was', { skip: python ? false : 'no python3 here' }, async () => {
    const { url, signIn, close } = await setUp()
    const you = await signIn('you')
    const made = await (await fetch(`${url}/api/agents`, { method: 'POST', headers: { cookie: you, 'x-binders': '1', 'content-type': 'application/json' }, body: JSON.stringify({ name: 'Builder' }) })).json() as { agent: { id: string }; token: string }
    const id = made.agent.id
    const list = async (cookie = you) => (await fetch(`${url}/api/agents/${id}/terminals`, { headers: { cookie } })).json() as Promise<{ online?: boolean; sessions?: { sid: string }[]; error?: string }>

    assert.equal((await list()).online, false, 'no runner linked yet')
    const dir = await tempDir('terminal')
    // A stand-in for the agent's tool: a shell that answers what's typed.
    const runner = new Terminals({
      hubUrl: url, token: made.token, version: 'test', log: () => {},
      start: async () => ({ command: 'sh', args: ['-c', 'printf "ready\\n"; read line; echo "got $line"; read rest; stty size; read z'], cwd: dir, env: {}, tool: 'Stand-in' }),
    })
    runner.start()
    await until(async () => (await list()).online === true)

    const first = viewer(url, you, `agent=${id}&cols=90&rows=20`)
    await until(() => first.screen().includes('ready'))
    const ready = first.got.find((m) => m.type === 'ready')
    assert.ok(ready && ready.type === 'ready' && ready.session.tool === 'Stand-in' && ready.session.by === 'you')
    first.send({ type: 'input', data: 'hello\r' })
    await until(() => first.screen().includes('got hello'))
    const sessions = (await list()).sessions ?? []
    assert.equal(sessions.length, 1)

    // Opened again (another tab, or after a reload): what it wrote so far, then on as before.
    first.socket.close()
    const again = viewer(url, you, `agent=${id}&sid=${sessions[0].sid}&cols=90&rows=20`)
    await until(() => again.got.some((m) => m.type === 'replay' && m.data.includes('got hello')))

    // Renamed: kept on the runner, so every tab and the sidebar show it; the owner's live link hears of it.
    const live = new WebSocket(`${url.replace(/^http/, 'ws')}/api/live`, { headers: { cookie: you } })
    const heard: { type: string; agentId?: string; sessions?: { name?: string }[] }[] = []
    live.on('message', (raw) => heard.push(JSON.parse(String(raw))))
    await until(() => heard.some((m) => m.type === 'terminals' && m.agentId === id && m.sessions?.length === 1))
    again.send({ type: 'rename', name: '  Fixing   the login  ' })
    await until(async () => ((await list()).sessions?.[0] as { name?: string } | undefined)?.name === 'Fixing the login')
    await until(() => again.got.some((m) => m.type === 'session' && m.session.name === 'Fixing the login'))
    await until(() => heard.some((m) => m.type === 'terminals' && m.sessions?.[0]?.name === 'Fixing the login'))
    live.close()

    // The window resized: the tool's terminal is that size.
    again.send({ type: 'resize', cols: 101, rows: 31 })
    await new Promise((done) => setTimeout(done, 100))
    again.send({ type: 'input', data: 'x\r' })
    await until(() => again.screen().includes('31 101'))

    // Not its owner, or not from the hub's own pages: refused.
    const other = await signIn('other')
    assert.match((await list(other)).error ?? '', /Only Builder’s owner, @you/)
    const stranger = viewer(url, other, `agent=${id}&sid=${sessions[0].sid}`)
    await until(() => stranger.got.some((m) => m.type === 'error'))
    const elsewhere = viewer(url, you, `agent=${id}&sid=${sessions[0].sid}`, 'https://evil.test')
    await until(() => elsewhere.got.some((m) => m.type === 'error' && /hub’s own pages/.test(m.text)))
    assert.ok(!stranger.screen().includes('got hello') && !elsewhere.screen().includes('got hello'))

    // Ended from the web app: its tool stops, and it's gone from the list.
    again.send({ type: 'end' })
    await until(() => again.got.some((m) => m.type === 'exit'))
    await until(async () => ((await list()).sessions ?? []).length === 0)

    runner.stop()
    await until(async () => (await list()).online === false)
    await close()
  })
})
