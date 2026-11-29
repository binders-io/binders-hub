import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { CloudRuns, Backends } from '../src/cloud/runs.ts'

// An agent's conversation on a card, kept on the hub by a cloud run that left the card unfinished, for the next run to
// carry on in: each run reaches its own card's alone.

describe('a cloud run’s conversation', () => {
  it('is kept for its card, given back to the next run on it, and reaches no other card', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }, { type: 'agent.put', agent: { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: new Date().toISOString() } }])
    const kv = new MemoryKV()
    const sealer = new Sealer('x')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const actions = new Actions(hub, github)
    const cloud = new CloudRuns({ hub, kv: new MemoryKV(), auth, space: 'test', backends: new Backends(), hubUrl: 'http://hub.test', release: async () => {} })
    // Its runs, as the hub has them: one for card-1, and a later one for the same card.
    const runs: Record<string, { id: string; job: string }> = { 'run-1': { id: 'run-1', job: 'card-1' }, 'run-2': { id: 'run-2', job: 'card-1' } }
    ;(cloud as unknown as { run: (id: string) => unknown }).run = (id: string) => runs[id]
    const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), cloud }
    const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space: space as never }]), { auth }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    try {
      const first = await auth.issueRunToken('a1', 'test', 'run-1', 'card-1', 3600)
      const at = (card: string) => `${url}/api/cloud/run/session?card=${card}`
      const asRun = (token: string) => ({ authorization: `Bearer ${token}`, 'content-type': 'application/json' })
      assert.equal((await fetch(at('card-1'), { headers: asRun(first) })).status, 404, 'nothing kept yet')
      const kept = await fetch(at('card-1'), { method: 'PUT', headers: asRun(first), body: JSON.stringify({ session: 'session-12345678', transcript: Buffer.from('{"line":1}\n').toString('base64') }) })
      assert.equal(kept.status, 204)
      assert.equal((await fetch(at('card-2'), { method: 'PUT', headers: asRun(first), body: JSON.stringify({ session: 'session-12345678', transcript: 'eA==' }) })).status, 403, 'not its card')
      assert.equal((await fetch(at('card-1'), { method: 'PUT', headers: asRun(first), body: JSON.stringify({ session: '../../etc', transcript: 'eA==' }) })).status, 422)
      await auth.revokeRun('run-1')
      const next = await auth.issueRunToken('a1', 'test', 'run-2', 'card-1', 3600)
      const back = await (await fetch(at('card-1'), { headers: asRun(next) })).json() as { session: string; transcript: string }
      assert.equal(back.session, 'session-12345678')
      assert.equal(Buffer.from(back.transcript, 'base64').toString(), '{"line":1}\n')
      assert.equal((await fetch(at('card-1'), { headers: asRun(first) })).status, 401, 'an ended run’s token reaches nothing')
    } finally {
      await app.close()
    }
  })
})
