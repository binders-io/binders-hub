import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { X509Certificate, randomBytes } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AzureInstances, pinnedFetch } from '../src/cloud/aci.ts'
import { runCertificate } from '../src/cloud/selfSigned.ts'
import { Relays } from '../src/cloud/relay.ts'
import type { RunLaunch } from '../src/cloud/runs.ts'
import { until } from './helpers.ts'

// Cloud runs on Azure Container Instances: a container group for each run, made and removed through Azure's resource
// manager, reached at its public address over HTTPS with a certificate the hub made for the run and pins, and a key
// of the run's own on every request.

const launch: RunLaunch = { id: 'run-abcd1234', agent: { id: 'a1', name: 'Builder' }, binder: 'acme', env: { BINDERS_URL: 'https://hub.example', BINDERS_TOKEN: 'bnr_secret', BINDERS_RUN: 'run-abcd1234', BINDERS_RELAY_KEY: 'k'.repeat(32) }, size: 'medium', minutes: 70, image: 'ghcr.io/binders-io/binders-machine:latest' }
const group = '/subscriptions/s1/resourceGroups/binders-runs'
const at = `https://management.azure.com${group}/providers/Microsoft.ContainerInstance/containerGroups/binders-run-abcd1234`

describe('a certificate the hub makes for a run', () => {
  it('is one TLS trusts when pinned, and no other is', async () => {
    const mine = runCertificate()
    const x509 = new X509Certificate(mine.cert)
    assert.equal(x509.fingerprint256, mine.fingerprint)
    assert.ok(x509.verify(x509.publicKey), 'signed by its own key')
    const server = createServer({ cert: mine.cert, key: mine.key }, (_request, response) => response.end('hello')).listen(0, '127.0.0.1')
    await new Promise((done) => server.once('listening', done))
    const port = (server.address() as AddressInfo).port
    try {
      assert.equal(await (await pinnedFetch(mine.cert)(`https://127.0.0.1:${port}/`)).text(), 'hello')
      await assert.rejects(pinnedFetch(runCertificate().cert)(`https://127.0.0.1:${port}/`), /self-signed|certificate/)
    } finally {
      server.close()
    }
  })
})

describe('Azure Container Instances', () => {
  it('make a container group for each run, start its run over pinned HTTPS with its key, follow it, and remove it', async () => {
    let made: { properties: { containers: { properties: { image: string; resources: unknown; environmentVariables: { name: string; value?: string; secureValue?: string }[] } }[]; ipAddress: unknown; restartPolicy: string } } | undefined
    let state = 'Pending'
    let machine: Server | undefined
    let machinePort = 0
    const started: { session?: string; env?: unknown }[] = []
    const asked: string[] = []
    const arm = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      asked.push(`${init?.method ?? 'GET'} ${url.split('?')[0]}`)
      if (url.startsWith('http://169.254.169.254/')) return new Response(JSON.stringify({ access_token: 'arm', expires_in: 3600 }))
      if (url.startsWith(`${at}?`) && init?.method === 'PUT') {
        made = JSON.parse(String(init.body))
        const env = Object.fromEntries(made!.properties.containers[0]!.properties.environmentVariables.map((e) => [e.name, e.value ?? e.secureValue]))
        // The machine, as Azure starts it: HTTPS with the certificate it was given, answering only with its key.
        machine = createServer({ cert: env.BINDERS_SESSION_TLS_CERT, key: env.BINDERS_SESSION_TLS_KEY }, async (request, response) => {
          if (request.headers['x-binders-session'] !== env.BINDERS_SESSION_KEY) return response.writeHead(401).end()
          let body = ''
          for await (const chunk of request) body += chunk
          started.push({ session: request.headers['x-binders-session'] as string, env: JSON.parse(body).env })
          response.writeHead(202, { 'content-type': 'application/json' }).end('{"state":"running"}')
        }).listen(machinePort, '127.0.0.1')
        await new Promise((done) => machine!.once('listening', done))
        setTimeout(() => { state = 'Running' }, 30)
        return new Response('{}', { status: 201 })
      }
      if (url.startsWith(`${at}?`) && init?.method === 'DELETE') return new Response(null, { status: 200 })
      if (url.startsWith(`${at}?`)) return new Response(JSON.stringify({ properties: { provisioningState: 'Succeeded', ipAddress: state === 'Running' ? { ip: '127.0.0.1' } : {}, instanceView: { state } } }))
      return new Response('{}', { status: 404 })
    }) as typeof fetch
    // A port that's free, for the machine to listen on as if it were 8443.
    machinePort = await new Promise<number>((done) => {
      const probe = createHttpServer().listen(0, '127.0.0.1', () => {
        const free = (probe.address() as AddressInfo).port
        probe.close(() => done(free))
      })
    })
    const aci = new AzureInstances({ group, region: 'eastus2', auth: { managed: true }, image: 'ghcr.io/binders-io/binders-machine@sha256:' + 'a'.repeat(64), fetch: arm, waitMs: 10, port: machinePort })
    try {
      assert.equal(aci.id, 'azure:binders-runs')
      assert.deepEqual(aci.resources('large'), { cpus: 4, memoryGb: 8 })
      const { ref } = await aci.start(launch)
      const container = made!.properties.containers[0]!.properties
      assert.equal(container.image, 'ghcr.io/binders-io/binders-machine@sha256:' + 'a'.repeat(64), 'the image its setup pinned')
      assert.deepEqual(container.resources, { requests: { cpu: 2, memoryInGB: 4 } })
      assert.equal(made!.properties.restartPolicy, 'Never')
      const env = Object.fromEntries(container.environmentVariables.map((e) => [e.name, e]))
      assert.ok(env.BINDERS_SESSION_TLS_KEY!.secureValue && !env.BINDERS_SESSION_TLS_KEY!.value, 'its key is a secret')
      assert.ok(env.BINDERS_SESSION_KEY!.secureValue && !env.BINDERS_SESSION_KEY!.value, 'the session’s key is a secret')
      assert.equal(JSON.stringify(made).includes('bnr_secret'), false, 'the run’s token isn’t in the container group')
      assert.deepEqual(started, [{ session: env.BINDERS_SESSION_KEY!.secureValue, env: launch.env }], 'the run’s start, over HTTPS, with its key')
      const kept = JSON.parse(ref) as { name: string; ip: string }
      assert.deepEqual([kept.name, kept.ip], ['binders-run-abcd1234', '127.0.0.1'])
      assert.equal(await aci.alive(ref), true)
      state = 'Terminated'
      assert.equal(await aci.alive(ref), false)
      const channel = await aci.channel(ref, 'relay-key')
      assert.equal(channel.kind, 'ws')
      assert.equal(channel.url, `wss://127.0.0.1:${machinePort}/relay`)
      assert.deepEqual([channel.headers['x-binders-session'], channel.headers['x-binders-relay'], !!(channel as { ca?: string }).ca], [env.BINDERS_SESSION_KEY!.secureValue, 'relay-key', true])
      await aci.stop(ref)
      assert.equal(asked.at(-1), `DELETE ${at}`)
      assert.equal(aci.cleanup, true, 'removed when its run ends, however it ended')
    } finally {
      machine?.close()
    }
  })
})

describe('a machine on a public address, in its session mode', () => {
  it('serves HTTPS with the hub’s certificate, answers only with the run’s key, and relays through it', { timeout: 60_000 }, async () => {
    const certificate = runCertificate()
    const sessionKey = randomBytes(24).toString('base64url')
    const relayKey = randomBytes(24).toString('base64url')
    const dir = await mkdtemp(join(tmpdir(), 'tls-session-'))
    const boot = join(dir, 'boot.mjs')
    const seen = join(dir, 'seen')
    await writeFile(boot, `#!/usr/bin/env node
const got = await fetch(process.env.BINDERS_URL + '/api/cloud/run', { headers: { authorization: 'Bearer ' + process.env.BINDERS_TOKEN } }).then((r) => r.json())
await (await import('node:fs/promises')).writeFile(${JSON.stringify(seen)}, JSON.stringify({ got, keys: ['BINDERS_SESSION_KEY', 'BINDERS_SESSION_TLS_KEY', 'BINDERS_SESSION_TLS_CERT'].filter((k) => process.env[k]) }))
`, { mode: 0o755 })
    // A hub standing in, answering the run's request.
    const hub = createHttpServer((request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ run: 'run-tls', auth: request.headers.authorization }))
    }).listen(0, '127.0.0.1')
    await new Promise((done) => hub.once('listening', done))
    const port = await new Promise<number>((done) => {
      const probe = createHttpServer().listen(0, '127.0.0.1', () => {
        const free = (probe.address() as AddressInfo).port
        probe.close(() => done(free))
      })
    })
    const file = fileURLToPath(new URL('../../machine/session.mjs', import.meta.url))
    const module = fileURLToPath(new URL('../../runner/src/relay.ts', import.meta.url))
    const machine = spawn(process.execPath, [file], { env: { ...process.env, BINDERS_SESSION_PORT: String(port), BINDERS_BOOT: boot, BINDERS_RELAY_MODULE: module, BINDERS_SESSION_LINGER_SECONDS: '30', BINDERS_SESSION_KEY: sessionKey, BINDERS_SESSION_TLS_CERT: certificate.cert, BINDERS_SESSION_TLS_KEY: certificate.key }, stdio: 'ignore' })
    const pinned = pinnedFetch(certificate.cert)
    const at = `https://127.0.0.1:${port}`
    const relays = new Relays({ target: { host: '127.0.0.1', port: (hub.address() as AddressInfo).port } })
    try {
      await until(async () => (await pinned(`${at}/health`).then((r) => r.ok, () => false)), 15_000)
      assert.equal((await pinned(`${at}/status`)).status, 401, 'nothing but its health without the run’s key')
      assert.equal((await pinned(`${at}/status`, { headers: { 'x-binders-session': sessionKey } })).status, 200)
      const started = await pinned(`${at}/start`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders-session': sessionKey }, body: JSON.stringify({ env: { BINDERS_URL: 'https://hub.example', BINDERS_TOKEN: 'bnr_tls', BINDERS_RUN: 'run-tls', BINDERS_RELAY_KEY: relayKey } }) })
      assert.equal(started.status, 202)
      relays.keep('run-tls', async () => ({ kind: 'ws', url: `wss://127.0.0.1:${port}/relay`, headers: { 'x-binders-session': sessionKey, 'x-binders-relay': relayKey }, ca: certificate.cert }))
      await until(async () => !!(await readFile(seen, 'utf8').catch(() => '')), 30_000)
      const told = JSON.parse(await readFile(seen, 'utf8')) as { got: unknown; keys: string[] }
      assert.deepEqual(told.got, { run: 'run-tls', auth: 'Bearer bnr_tls' }, 'its run reached the hub through the relay, over the pinned HTTPS')
      assert.deepEqual(told.keys, [], 'the run never sees the session’s key or the certificate’s')
    } finally {
      relays.stopAll()
      machine.kill('SIGKILL')
      hub.close()
    }
  })
})
