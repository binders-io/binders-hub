import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import Fastify from 'fastify'
import { compressAnswers, compressAtLeast, encodingFor } from '../src/compress.ts'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Webhooks } from '../src/webhooks.ts'
import { oneSpace } from './helpers.ts'

// Answers compressed for a client that takes it: a Binder's state is tens of megabytes of JSON, a tenth of that
// compressed. Brotli where it's taken, gzip otherwise; small answers, streams, files and what's compressed already go
// as they are.

const big = { cards: Array.from({ length: 400 }, (_, n) => ({ id: `card-${n}`, title: `Card number ${n}`, brief: 'What to build, and why. '.repeat(10) })) }

async function app() {
  const server = Fastify()
  compressAnswers(server)
  server.get('/big', async () => big)
  server.get('/small', async () => ({ ok: true }))
  server.get('/events', async (_request, reply) => reply.type('text/event-stream').send('data: one\n\n'.repeat(500)))
  server.get('/stream', async (_request, reply) => reply.type('application/json').send(Readable.from([JSON.stringify(big)])))
  server.get('/packed', async (_request, reply) => reply.type('application/json').header('content-encoding', 'gzip').send(Buffer.from('already')))
  server.get('/text', async (_request, reply) => reply.type('text/plain; charset=utf-8').send('words '.repeat(1000)))
  server.get('/vary', async (_request, reply) => reply.header('vary', 'Origin').send(big))
  return server
}

describe('answers compressed for a client that takes it', () => {
  it('picks brotli where it’s taken, gzip otherwise, and nothing for a client that takes neither', () => {
    assert.equal(encodingFor('gzip, deflate, br, zstd'), 'br')
    assert.equal(encodingFor('gzip, deflate'), 'gzip')
    assert.equal(encodingFor('br;q=0, gzip;q=0.8'), 'gzip')
    assert.equal(encodingFor('gzip;q=0, br;q=0'), undefined)
    assert.equal(encodingFor('*'), 'br')
    assert.equal(encodingFor('*;q=0, gzip'), 'gzip')
    assert.equal(encodingFor('identity'), undefined)
    assert.equal(encodingFor(undefined), undefined)
    assert.equal(encodingFor(''), undefined)
    assert.equal(encodingFor(['deflate', 'gzip']), 'gzip')
  })

  it('sends a big JSON answer as brotli to a browser, and the same answer comes out of it', async () => {
    const server = await app()
    const answer = await server.inject({ url: '/big', headers: { 'accept-encoding': 'gzip, deflate, br, zstd' } })
    assert.equal(answer.statusCode, 200)
    assert.equal(answer.headers['content-encoding'], 'br')
    assert.match(String(answer.headers.vary), /Accept-Encoding/)
    assert.deepEqual(JSON.parse(brotliDecompressSync(answer.rawPayload).toString()), big)
    assert.ok(answer.rawPayload.length * 5 < JSON.stringify(big).length, `much smaller (${answer.rawPayload.length} of ${JSON.stringify(big).length})`)
    if (answer.headers['content-length']) assert.equal(Number(answer.headers['content-length']), answer.rawPayload.length, 'its length is the compressed one')
    await server.close()
  })

  it('sends gzip to a client that takes only that, and plain JSON to one that takes neither', async () => {
    const server = await app()
    const gz = await server.inject({ url: '/big', headers: { 'accept-encoding': 'gzip' } })
    assert.equal(gz.headers['content-encoding'], 'gzip')
    assert.deepEqual(JSON.parse(gunzipSync(gz.rawPayload).toString()), big)
    const plain = await server.inject({ url: '/big' })
    assert.equal(plain.headers['content-encoding'], undefined)
    assert.deepEqual(plain.json(), big)
    assert.match(String(plain.headers.vary), /Accept-Encoding/, 'a cache in between still knows it depends on the client')
    await server.close()
  })

  it('leaves small answers, event streams, streamed answers and what’s compressed already as they are', async () => {
    const server = await app()
    const headers = { 'accept-encoding': 'br, gzip' }
    const small = await server.inject({ url: '/small', headers })
    assert.equal(small.headers['content-encoding'], undefined)
    assert.ok(small.rawPayload.length < compressAtLeast)
    const events = await server.inject({ url: '/events', headers })
    assert.equal(events.headers['content-encoding'], undefined, 'a live feed goes as it comes')
    const stream = await server.inject({ url: '/stream', headers })
    assert.equal(stream.headers['content-encoding'], undefined)
    assert.deepEqual(stream.json(), big)
    const packed = await server.inject({ url: '/packed', headers })
    assert.equal(packed.headers['content-encoding'], 'gzip')
    assert.equal(packed.rawPayload.toString(), 'already', 'not compressed twice')
    const head = await server.inject({ method: 'HEAD', url: '/big', headers })
    assert.equal(head.headers['content-encoding'], undefined)
    await server.close()
  })

  it('compresses text too, and keeps a Vary the route set', async () => {
    const server = await app()
    const text = await server.inject({ url: '/text', headers: { 'accept-encoding': 'gzip' } })
    assert.equal(text.headers['content-encoding'], 'gzip')
    assert.equal(gunzipSync(text.rawPayload).toString(), 'words '.repeat(1000))
    const vary = await server.inject({ url: '/vary', headers: { 'accept-encoding': 'br' } })
    assert.equal(vary.headers.vary, 'Origin, Accept-Encoding')
    await server.close()
  })

  it('is on in the hub: a Binder’s state comes compressed to a browser', async () => {
    const kv = new MemoryKV()
    const sealer = new Sealer('test-secret')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'acme', name: 'Acme' } }, ...Array.from({ length: 60 }, (_, n) => ({ type: 'note.put' as const, note: { id: `n${n}`, binderId: 'acme', title: `Note ${n}`, text: 'Words about what to build. '.repeat(40), editedAt: '2026-11-30T00:00:00.000Z', editors: ['ana'] } }))])
    const actions = new Actions(hub, github)
    const server = await buildServer(oneSpace(kv, { hub, actions, github, webhooks: new Webhooks(hub, actions) }), { auth }, { publicUrl: 'http://hub.test' })
    const signedIn = await server.inject({ method: 'POST', url: '/auth/dev', headers: { 'content-type': 'application/json', 'x-binders': '1' }, payload: { login: 'ana' } })
    const cookie = /binders_session=[^;]+/.exec(String(signedIn.headers['set-cookie']))![0]
    const state = await server.inject({ url: '/api/state', headers: { cookie, 'x-binders': '1', 'accept-encoding': 'gzip, deflate, br' } })
    assert.equal(state.statusCode, 200, state.body)
    assert.equal(state.headers['content-encoding'], 'br')
    const whole = JSON.parse(brotliDecompressSync(state.rawPayload).toString()) as { state: { notes: unknown[] } }
    assert.equal(whole.state.notes.length, 60)
    await server.close()
  })
})
