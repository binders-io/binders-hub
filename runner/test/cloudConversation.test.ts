import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runner } from '../src/runner.ts'
import { sessionFile } from '../src/harness.ts'

// A cloud run's machine goes away with the run. A card it leaves unfinished (its agent asked a person, or its time ran
// out) has its agent's conversation kept on the hub, and the next run, on another machine, carries on from it. Claude
// Code's was kept; Binders' own agent's now is too.

type Stubbed = {
  sessions: Map<string, string>
  call: (tool: string, args: object) => Promise<unknown>
  keepCloudWork: (card: object, dir: string, env: object, settings: object) => Promise<void>
  restoreCloudSession: (card: object, dir: string, tool: string) => Promise<void>
  log: (line: string) => void
}

const card = { id: 'c1', title: 'Make the header green', stage: 'working' }
const was = { home: process.env.BINDERS_HOME, fetch: globalThis.fetch }
let folder = ''

afterEach(async () => {
  if (was.home === undefined) delete process.env.BINDERS_HOME
  else process.env.BINDERS_HOME = was.home
  globalThis.fetch = was.fetch
  if (folder) await rm(folder, { recursive: true, force: true })
})

async function setUp() {
  folder = await mkdtemp(join(tmpdir(), 'cloud-conversation-'))
  process.env.BINDERS_HOME = join(folder, 'home')
  await mkdir(join(folder, 'work'))
  const r = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_run', workspace: join(folder, 'work'), cloud: true } as never) as unknown as Stubbed
  r.call = async () => card
  r.log = () => {}
  const hub: { method: string; url: string; body?: string }[] = []
  let kept: string | undefined
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    hub.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body as string | undefined })
    if (init?.method === 'PUT') {
      kept = init.body as string
      return new Response(null, { status: 204 })
    }
    return kept ? new Response(kept, { status: 200, headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: 404 })
  }) as typeof fetch
  return { r, hub }
}

describe('Binders’ own agent on a cloud run', () => {
  it('keeps its conversation on the hub for the next run, which carries on from it on another machine', async () => {
    const { r, hub } = await setUp()
    const session = '7f9c2b1e-1111-4222-8333-944455556666'
    const conversation = JSON.stringify({ turns: [{ role: 'user', text: 'Make the header green' }, { role: 'assistant', text: 'Which green?' }] })
    await mkdir(join(process.env.BINDERS_HOME!, 'sessions'), { recursive: true })
    await writeFile(sessionFile(session), conversation)
    r.sessions.set('c1', session)

    await r.keepCloudWork(card, join(folder, 'work'), {}, { tool: 'binders' })
    const put = hub.find((h) => h.method === 'PUT')
    assert.equal(put?.url, 'http://hub.test/api/cloud/run/session?card=c1')
    assert.equal(JSON.parse(put!.body!).session, session)

    // The next run's machine has nothing of it, until the hub gives it back.
    await rm(join(process.env.BINDERS_HOME!, 'sessions'), { recursive: true })
    r.sessions.clear()
    await r.restoreCloudSession(card, join(folder, 'work'), 'binders')
    assert.equal(r.sessions.get('c1'), session)
    assert.equal(await readFile(sessionFile(session), 'utf8'), conversation)
  })

  it('keeps nothing when its agent kept no conversation', async () => {
    const { r, hub } = await setUp()
    r.sessions.set('c1', 'no-such-session-1234')
    await r.keepCloudWork(card, join(folder, 'work'), {}, { tool: 'binders' })
    assert.equal(hub.some((h) => h.method === 'PUT'), false)
  })
})
