import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket, { WebSocketServer } from 'ws'
import { MachineRelay } from '../../runner/src/relay.ts'
import { Relays, relayAddress, relayAllows, type RelayChannel } from '../src/cloud/relay.ts'
import { until } from './helpers.ts'

// The relay: a machine the hub reaches, but that can't reach the hub, asks the hub what any machine does through a proxy
// of its own, and the hub answers each request through the channel it opened to the machine, as if it had come to it.

const listening = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', () => done()))
  return (server.address() as AddressInfo).port
}

/** A hub standing in: what a machine asks of it, answered, with what it was told of where each request came from. */
async function standInHub() {
  const seen: Array<{ path: string; forwarded?: string; cf?: string; auth?: string }> = []
  const server = createServer(async (request, response) => {
    seen.push({ path: request.url ?? '', forwarded: request.headers['x-forwarded-for'] as string | undefined, cf: request.headers['cf-connecting-ip'] as string | undefined, auth: request.headers.authorization })
    if (request.url === '/api/cloud/run' && request.method === 'GET') {
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': ['a=1', 'b=2'] })
      return response.end(JSON.stringify({ run: 'run-1', auth: request.headers.authorization }))
    }
    if (request.url === '/api/cloud/model/anthropic/v1/messages') {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (let i = 0; i < 5; i++) {
        response.write(`data: ${i}\n\n`)
        await new Promise((done) => setTimeout(done, 80))
      }
      return response.end()
    }
    if (request.url === '/api/cloud/run/session?card=c1' && request.method === 'PUT') {
      const hash = createHash('sha256')
      let size = 0
      for await (const chunk of request) {
        hash.update(chunk as Buffer)
        size += (chunk as Buffer).length
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify({ size, sha: hash.digest('hex') }))
    }
    response.writeHead(404)
    response.end('no')
  })
  const sockets = new WebSocketServer({ server, path: '/api/runner/live' })
  sockets.on('connection', (socket) => socket.on('message', (data, binary) => socket.send(binary ? data : `echo ${String(data)}`, { binary })))
  const port = await listening(server)
  return { seen, port, close: () => new Promise<void>((done) => { sockets.close(); server.closeAllConnections(); server.close(() => done()) }) }
}

/** A machine: the relay's proxy, and its session server's way in for the hub's channel. */
async function standInMachine(key: string) {
  const relay = new MachineRelay({ key, waitMs: 15_000, pollMs: 2_000, lingerMs: 3_000 })
  const local = await relay.listen()
  const server = createServer((request, response) => {
    if (relay.exchange(request, response)) return
    response.writeHead(404)
    response.end()
  })
  server.on('upgrade', (request, socket, head) => {
    if (!relay.upgrade(request, socket, head)) socket.destroy()
  })
  const port = await listening(server)
  return { relay, local, port, server, close: () => { relay.close(); server.closeAllConnections(); server.close() } }
}

const kinds: Array<RelayChannel['kind']> = ['ws', 'exchange']

for (const kind of kinds) {
  describe(`the relay, over ${kind === 'ws' ? 'a WebSocket' : 'an exchange of POSTs'}`, () => {
    const key = randomBytes(24).toString('base64url')
    let hub: Awaited<ReturnType<typeof standInHub>>
    let machine: Awaited<ReturnType<typeof standInMachine>>
    let relays: Relays
    const ready = (async () => {
      hub = await standInHub()
      machine = await standInMachine(key)
      relays = new Relays({ target: { host: '127.0.0.1', port: hub.port }, pollTimeoutMs: 10_000 })
      relays.keep('run-1', async () => ({ kind, url: `${kind === 'ws' ? 'ws' : 'http'}://127.0.0.1:${machine.port}/relay`, headers: { 'x-binders-relay': key } }))
      await until(() => machine.relay.linked, 10_000)
    })()
    after(async () => {
      relays?.stopAll()
      machine?.close()
      await hub?.close()
    })

    it('carries a request to the hub and its answer back, saying it came from the run’s own address and nowhere a machine wrote', async () => {
      await ready
      const answer = await fetch(`${machine.local}/api/cloud/run`, { headers: { authorization: 'Bearer bnr_x', 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '9.9.9.9' } })
      assert.equal(answer.status, 200)
      assert.deepEqual(await answer.json(), { run: 'run-1', auth: 'Bearer bnr_x' })
      assert.deepEqual(answer.headers.getSetCookie(), ['a=1', 'b=2'])
      const seen = hub.seen.find((s) => s.path === '/api/cloud/run')!
      assert.equal(seen.forwarded, relayAddress('run-1'))
      assert.equal(seen.cf, undefined)
    })

    it('streams an answer as it comes, part by part', async () => {
      await ready
      const answer = await fetch(`${machine.local}/api/cloud/model/anthropic/v1/messages`, { method: 'POST', body: '{}' })
      const reader = answer.body!.getReader()
      const started = Date.now()
      const first = await reader.read()
      const firstAt = Date.now() - started
      let text = new TextDecoder().decode(first.value)
      for (;;) {
        const next = await reader.read()
        if (next.done) break
        text += new TextDecoder().decode(next.value)
      }
      assert.equal(text, [0, 1, 2, 3, 4].map((i) => `data: ${i}\n\n`).join(''))
      assert.ok(firstAt < 350, `its first part came before the rest (${firstAt} ms)`)
    })

    it('carries a large body to the hub whole', { timeout: 60_000 }, async () => {
      await ready
      const body = randomBytes(30 * 1024 * 1024)
      const answer = await fetch(`${machine.local}/api/cloud/run/session?card=c1`, { method: 'PUT', body })
      assert.deepEqual(await answer.json(), { size: body.length, sha: createHash('sha256').update(body).digest('hex') })
    })

    it('opens a WebSocket to the hub and carries its messages both ways', async () => {
      await ready
      const socket = new WebSocket(`${machine.local.replace('http', 'ws')}/api/runner/live`)
      const got: string[] = []
      socket.on('message', (data, binary) => got.push(binary ? `bin:${(data as Buffer).toString('hex')}` : String(data)))
      await new Promise((done, fail) => {
        socket.once('open', done)
        socket.once('error', fail)
      })
      socket.send('hello')
      socket.send(Buffer.from([1, 2, 3]))
      await until(() => got.length === 2, 10_000)
      assert.deepEqual(got, ['echo hello', 'bin:010203'])
      socket.close()
    })

    it('turns away what isn’t a machine’s to ask of the hub', async () => {
      await ready
      const answer = await fetch(`${machine.local}/api/state`)
      assert.equal(answer.status, 403)
      assert.equal(hub.seen.some((s) => s.path === '/api/state'), false)
    })
  })
}

describe('the relay’s channel', () => {
  it('opens only with the run’s key', async () => {
    const machine = await standInMachine(randomBytes(24).toString('base64url'))
    try {
      const posted = await fetch(`http://127.0.0.1:${machine.port}/relay`, { method: 'POST', headers: { 'x-binders-relay': 'not-the-key-of-this-run' }, body: '{"frames":[]}' })
      assert.equal(posted.status, 401)
      const refused = await new Promise<number>((done) => {
        const socket = new WebSocket(`ws://127.0.0.1:${machine.port}/relay`, { headers: { 'x-binders-relay': 'nope' } })
        socket.on('unexpected-response', (_request, response) => done(response.statusCode ?? 0))
        socket.on('error', () => undefined)
      })
      assert.equal(refused, 401)
      assert.equal(machine.relay.linked, false)
    } finally {
      machine.close()
    }
  })

  it('carries what a machine asked while it was down once the hub opens it again', { timeout: 30_000 }, async () => {
    const key = randomBytes(24).toString('base64url')
    const hub = await standInHub()
    const machine = await standInMachine(key)
    const relays = new Relays({ target: { host: '127.0.0.1', port: hub.port } })
    try {
      const asked = fetch(`${machine.local}/api/cloud/run`).then((r) => r.json())
      await new Promise((done) => setTimeout(done, 300))
      relays.keep('run-2', async () => ({ kind: 'ws', url: `ws://127.0.0.1:${machine.port}/relay`, headers: { 'x-binders-relay': key } }))
      assert.deepEqual(await asked, { run: 'run-1' })
    } finally {
      relays.stopAll()
      machine.close()
      await hub.close()
    }
  })

  it('lets through only what machines ask of the hub', () => {
    for (const path of ['/runner/binders-runner.mjs', '/api/cloud/run', '/api/cloud/run/end', '/api/cloud/model/openai/v1/responses', '/mcp', '/api/runner/live', '/api/agent/step', '/api/brain/machine']) assert.ok(relayAllows(path), path)
    for (const path of ['/api/state', '/api/cloud/clouds', '/api/brain/machines/command', '/api/cloud/runner', '/runner/../api/state', '/api/cloud/run/%2e%2e/clouds', '/']) assert.equal(relayAllows(path), false, path)
  })
})

describe('a cloud machine’s session mode, relayed', () => {
  it('boots its run with the relay as its hub, and its run reaches the hub only through the hub’s channel', { timeout: 60_000 }, async () => {
    const hub = await standInHub()
    const dir = await mkdtemp(join(tmpdir(), 'relayed-'))
    const boot = join(dir, 'boot.mjs')
    const seen = join(dir, 'seen')
    await writeFile(boot, `#!/usr/bin/env node
const at = process.env.BINDERS_URL
const got = await fetch(at + '/api/cloud/run', { headers: { authorization: 'Bearer ' + process.env.BINDERS_TOKEN } }).then((r) => r.json())
await (await import('node:fs/promises')).writeFile(${JSON.stringify(seen)}, JSON.stringify({ at, got, key: process.env.BINDERS_RELAY_KEY ?? null }))
`, { mode: 0o755 })
    const port = await new Promise<number>((done) => {
      const server = createServer()
      server.listen(0, '127.0.0.1', () => {
        const free = (server.address() as AddressInfo).port
        server.close(() => done(free))
      })
    })
    const file = fileURLToPath(new URL('../../machine/session.mjs', import.meta.url))
    const module = fileURLToPath(new URL('../../runner/src/relay.ts', import.meta.url))
    const machine = spawn(process.execPath, [file], { env: { ...process.env, BINDERS_SESSION_PORT: String(port), BINDERS_BOOT: boot, BINDERS_RELAY_MODULE: module, BINDERS_SESSION_LINGER_SECONDS: '30' }, stdio: 'ignore' })
    const at = `http://127.0.0.1:${port}`
    const key = randomBytes(24).toString('base64url')
    const relays = new Relays({ target: { host: '127.0.0.1', port: hub.port }, pollTimeoutMs: 10_000 })
    try {
      await until(async () => (await fetch(`${at}/health`).then((r) => r.ok, () => false)), 10_000)
      assert.equal((await fetch(`${at}/relay`, { method: 'POST', headers: { 'x-binders-relay': key }, body: '{}' })).status, 404, 'no relay before its run')
      const started = await fetch(`${at}/start`, { method: 'POST', body: JSON.stringify({ env: { BINDERS_URL: 'https://unreachable.example', BINDERS_TOKEN: 'bnr_run', BINDERS_RUN: 'run-3', BINDERS_RELAY_KEY: key } }) })
      assert.equal(started.status, 202)
      // Azure's way: an exchange of POSTs to the session's /relay.
      relays.keep('run-3', async () => ({ kind: 'exchange', url: `${at}/relay`, headers: { 'x-binders-relay': key } }))
      await until(async () => ((await (await fetch(`${at}/status`)).json()) as { state: string }).state === 'ended', 30_000)
      const told = JSON.parse(await readFile(seen, 'utf8')) as { at: string; got: unknown; key: string | null }
      assert.match(told.at, /^http:\/\/127\.0\.0\.1:\d+$/, 'its hub is the relay’s proxy on the machine')
      assert.deepEqual(told.got, { run: 'run-1', auth: 'Bearer bnr_run' })
      assert.equal(told.key, null, 'the relay’s key stays the relay’s')
      assert.equal(hub.seen.find((s) => s.path === '/api/cloud/run')?.forwarded, relayAddress('run-3'))
    } finally {
      relays.stopAll()
      machine.kill('SIGKILL')
      await hub.close()
    }
  })
})


describe('a machine of yours the hub dials (binders host --listen)', () => {
  it('joins with its line and links to the hub, all through the channel the hub opened to it', { timeout: 60_000 }, async () => {
    // A hub standing in: a machine joining with its line, then its brain link.
    const hellos: Array<{ token: string; forwarded?: string }> = []
    const server = createServer((request, response) => {
      if (request.url === '/api/brain/machines/join' && request.method === 'POST') {
        response.writeHead(200, { 'content-type': 'application/json' })
        return response.end(JSON.stringify({ id: 'm-1', name: 'Studio', token: 'bnw_joined' }))
      }
      response.writeHead(404)
      response.end()
    })
    const links = new WebSocketServer({ server, path: '/api/brain/machine' })
    links.on('connection', (socket, request) => socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { type: string; token: string }
      if (message.type !== 'hello') return
      hellos.push({ token: message.token, forwarded: request.headers['x-forwarded-for'] as string | undefined })
      socket.send(JSON.stringify({ type: 'welcome', id: 'm-1', name: 'Studio' }))
    }))
    const hubPort = await listening(server)
    const machinePort = await new Promise<number>((done) => {
      const probe = createServer()
      probe.listen(0, '127.0.0.1', () => {
        const free = (probe.address() as AddressInfo).port
        probe.close(() => done(free))
      })
    })
    const key = randomBytes(32).toString('base64url')
    const saved: string[] = []
    const stop = new AbortController()
    const { serve } = await import('../../runner/src/brain.ts')
    void serve({ hub: 'https://hub.unreachable.example', token: 'bnj_the-line', only: true, log: () => undefined, signal: stop.signal, listen: { port: machinePort, on: ['127.0.0.1'], key, saveToken: (token) => void saved.push(token) } })
    // The hub, with the machine's pairing line: it dials it.
    const { DialedMachines } = await import('../src/brain/dialed.ts')
    const { MemoryKV } = await import('../src/kv.ts')
    const { Sealer } = await import('../src/secrets.ts')
    const relays = new Relays({ target: { host: '127.0.0.1', port: hubPort } })
    const dialed = new DialedMachines({ kv: new MemoryKV(), sealer: new Sealer('test-secret'), relays })
    const { pairingLine } = await import('../../runner/src/listen.ts')
    try {
      const machine = await dialed.add('boss', pairingLine({ name: 'Studio', port: machinePort, addresses: ['127.0.0.1'], key }))
      await until(() => hellos.length > 0, 30_000)
      assert.deepEqual(saved, ['bnw_joined'], 'it joined through the relay and kept its own token')
      assert.equal(hellos[0]!.token, 'bnw_joined')
      assert.equal(hellos[0]!.forwarded, relayAddress(`dial:${machine.id}`), 'its link came through the hub’s channel')
      await until(() => dialed.views()[0]!.open, 10_000)
      await dialed.remove(machine.id)
      assert.deepEqual(dialed.views(), [])
    } finally {
      stop.abort()
      relays.stopAll()
      links.close()
      server.closeAllConnections()
      server.close()
    }
  })

  it('takes only a whole pairing line', async () => {
    const { pairingFrom } = await import('../src/brain/dialed.ts')
    const line = (value: unknown) => `binders-host:${Buffer.from(JSON.stringify(value)).toString('base64url')}`
    assert.deepEqual(pairingFrom(line({ v: 1, name: 'Studio', port: 4410, addresses: ['100.64.0.7', 'fd7a::1', 'studio.mesh'], key: 'k'.repeat(43) })), { name: 'Studio', port: 4410, addresses: ['100.64.0.7', 'fd7a::1', 'studio.mesh'], key: 'k'.repeat(43) })
    assert.throws(() => pairingFrom('binders-host:not json'), /paste all of it/)
    assert.throws(() => pairingFrom(line({ v: 1, port: 4410, addresses: ['10.0.0.1'], key: 'short' })), /isn’t whole/)
    assert.throws(() => pairingFrom(line({ v: 1, port: 70000, addresses: ['10.0.0.1'], key: 'k'.repeat(43) })), /isn’t whole/)
    assert.throws(() => pairingFrom(line({ v: 1, port: 4410, addresses: ['not an address; rm -rf'], key: 'k'.repeat(43) })), /isn’t whole/)
  })
})
