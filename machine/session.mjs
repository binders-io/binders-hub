#!/usr/bin/env node
// A cloud run's machine on a cloud that starts it before saying what it's for (Azure Container Apps sessions, Lambda
// MicroVMs, Cloudflare Containers): it waits here for the hub's start, with the run's variables in its body, then boots
// the runner for that one job (binders-boot) and, once it's done, ends, and the machine with it.
//
//   BINDERS_SESSION_PORT=8080 binders-session
//
// GET /health: up. POST /start {"env":{"BINDERS_URL":…,"BINDERS_TOKEN":…,"BINDERS_RUN":…}}: boots, once.
// GET /status: idle, running or ended (with its exit code). POST /stop: ends the run.
//
// A hub this machine can't reach reaches it instead: its start carries BINDERS_RELAY_KEY, and the run is booted with a
// proxy on this machine as its hub (relay.mjs, shared/relay.ts). The hub opens the relay's channel to it here, at
// /relay, with that key: a WebSocket, or POSTs where its cloud's way in passes only those.
//
// On a cloud that gives it a public address of its own (Azure Container Instances), the hub gives it what keeps that
// address its alone: a certificate the hub made and pins (BINDERS_SESSION_TLS_CERT and _KEY), served as HTTPS, and a
// key every request but /health must carry (BINDERS_SESSION_KEY, as x-binders-session).

import { spawn } from 'node:child_process'
import { timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createSecureServer } from 'node:https'

const port = Number(process.env.BINDERS_SESSION_PORT || process.env.PORT || 8080)
const boot = process.env.BINDERS_BOOT || '/usr/local/bin/binders-boot'
const relayModule = process.env.BINDERS_RELAY_MODULE || '/usr/local/lib/binders/relay.mjs'
/** How long it waits for a start before it ends anyway: a machine nobody starts shouldn't run on. */
const waitMs = Number(process.env.BINDERS_SESSION_WAIT_SECONDS || 900) * 1000
/** How long it stays to say how the run ended, for the hub to hear, before it ends. */
const lingerMs = Number(process.env.BINDERS_SESSION_LINGER_SECONDS || 60) * 1000
const sessionKey = process.env.BINDERS_SESSION_KEY || ''
const tls = process.env.BINDERS_SESSION_TLS_CERT && process.env.BINDERS_SESSION_TLS_KEY ? { cert: process.env.BINDERS_SESSION_TLS_CERT, key: process.env.BINDERS_SESSION_TLS_KEY } : undefined
// What it was started with stays its own: the run never sees the session's key or the certificate's.
for (const name of ['BINDERS_SESSION_KEY', 'BINDERS_SESSION_TLS_CERT', 'BINDERS_SESSION_TLS_KEY']) delete process.env[name]

/** Whether a request carries the session's key, where it has one. */
const keyed = (request) => {
  if (!sessionKey) return true
  const given = Buffer.from(String(request.headers['x-binders-session'] || ''))
  const want = Buffer.from(sessionKey)
  return given.length === want.length && timingSafeEqual(given, want)
}

let state = 'idle'
let code = null
let child
/** The relay, for a run the hub reaches this machine for. */
let relay

const answer = (response, status, value) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}

const leave = (after) => setTimeout(() => process.exit(0), after).unref()

async function bodyOf(request) {
  let text = ''
  for await (const chunk of request) {
    text += chunk
    if (text.length > 64 * 1024) throw new Error('That is more than a start is.')
  }
  return JSON.parse(text || '{}')
}

const waiting = setTimeout(() => {
  if (state === 'idle') {
    console.log('No run was started here: ending.')
    process.exit(0)
  }
}, waitMs)

const handle = async (request, response) => {
  const path = new URL(request.url || '/', 'http://machine').pathname
  try {
    if (path !== '/health' && !keyed(request)) return answer(response, 401, { error: 'Not this machine’s hub.' })
    if (path === '/relay') {
      if (relay && relay.exchange(request, response)) return
      return answer(response, 404, { error: 'This machine isn’t relaying.' })
    }
    if (request.method === 'GET' && (path === '/health' || path === '/')) return answer(response, 200, { ok: true, state })
    if (request.method === 'GET' && path === '/status') return answer(response, 200, { state, ...(code === null ? {} : { code }) })
    if (request.method === 'POST' && path === '/start') {
      if (state !== 'idle') return answer(response, 409, { error: `This machine is ${state} already: a machine is one run.` })
      const env = (await bodyOf(request)).env || {}
      if (typeof env.BINDERS_URL !== 'string' || !/^https?:\/\//.test(env.BINDERS_URL) || typeof env.BINDERS_TOKEN !== 'string' || !env.BINDERS_TOKEN.startsWith('bnr_')) {
        return answer(response, 422, { error: 'A start needs the hub’s address and the run’s token (BINDERS_URL, BINDERS_TOKEN).' })
      }
      clearTimeout(waiting)
      state = 'running'
      const passed = Object.fromEntries(Object.entries(env).filter(([name, value]) => /^BINDERS_[A-Z_]+$/.test(name) && typeof value === 'string'))
      if (typeof passed.BINDERS_RELAY_KEY === 'string' && passed.BINDERS_RELAY_KEY.length >= 16) {
        // The hub reaches this machine: the run's hub is the relay's proxy, here, and the key is the relay's alone.
        const { MachineRelay } = await import(relayModule)
        relay = new MachineRelay({ key: passed.BINDERS_RELAY_KEY })
        passed.BINDERS_URL = await relay.listen('127.0.0.1', 0)
        delete passed.BINDERS_RELAY_KEY
      }
      child = spawn(boot, [], { stdio: 'inherit', env: { ...process.env, ...passed } })
      child.on('close', (exit) => {
        state = 'ended'
        code = exit
        console.log(`The run ended (${exit}).`)
        leave(lingerMs)
      })
      child.on('error', (error) => {
        state = 'ended'
        code = 1
        console.error(`The run didn’t start: ${error.message}`)
        leave(lingerMs)
      })
      return answer(response, 202, { state })
    }
    if (request.method === 'POST' && path === '/stop') {
      if (child && child.exitCode === null) child.kill('SIGTERM')
      else leave(1000)
      return answer(response, 202, { state })
    }
    return answer(response, 404, { error: 'Nothing here.' })
  } catch (error) {
    return answer(response, 400, { error: error instanceof Error ? error.message : 'That didn’t work.' })
  }
}
const server = tls ? createSecureServer(tls, handle) : createServer(handle)
server.on('upgrade', (request, socket, head) => {
  if (!keyed(request)) return socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
  if (relay && relay.upgrade(request, socket, head)) return
  socket.end('HTTP/1.1 404 Not Found\r\n\r\n')
})
server.listen(port, '0.0.0.0', () => console.log(`Waiting for the hub’s start on ${port}.`))

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  if (child && child.exitCode === null) child.kill('SIGTERM')
  leave(5000)
})
