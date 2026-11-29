import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryKV } from '../src/kv.ts'
import { Sealer } from '../src/secrets.ts'
import { Backends } from '../src/cloud/runs.ts'
import { CloudStore, cloudFrom } from '../src/cloud/store.ts'

// Clouds a hub's admins set up from Settings: checked when added, kept with their secrets sealed, and a backend at once.

describe('clouds set up from Settings', () => {
  it('are checked as they’re asked for: whole, and of the right shape', () => {
    assert.throws(() => cloudFrom({ kind: 'gcp' }, 'boss'), /Choose Azure/)
    assert.throws(() => cloudFrom({ kind: 'azure', endpoint: 'https://evil.example.com', identity: 'managed' }, 'boss'), /That isn’t the session pool’s management endpoint/)
    assert.throws(() => cloudFrom({ kind: 'azure', endpoint: 'https://pool.env.eastus2.azurecontainerapps.io', identity: 'principal', tenant: 't' }, 'boss'), /needs its tenant, its client id and a secret/)
    // When it was added is its own: two made a millisecond apart differ there.
    const { addedAt, ...east } = cloudFrom({ kind: 'azure', name: 'East', endpoint: 'https://pool.env.eastus2.azurecontainerapps.io/x', identity: 'managed' }, 'boss').config
    assert.deepEqual(east, { id: 'azure:east', kind: 'azure', name: 'East', endpoint: 'https://pool.env.eastus2.azurecontainerapps.io', identity: 'managed', addedBy: 'boss' })
    assert.ok(!Number.isNaN(Date.parse(addedAt)))
    assert.throws(() => cloudFrom({ kind: 'cloudflare', endpoint: 'http://w.example', secret: 'x'.repeat(20) }, 'boss'), /isn’t your Worker’s address/)
    assert.throws(() => cloudFrom({ kind: 'cloudflare', endpoint: 'https://w.example.workers.dev', secret: 'short' }, 'boss'), /sixteen characters/)
    assert.throws(() => cloudFrom({ kind: 'aws', region: 'mars', image: 'arn:aws:lambda:eu-west-1:1:microvm-image:x', role: 'arn:aws:iam::1:role/r' }, 'boss'), /AWS region/)
    assert.throws(() => cloudFrom({ kind: 'aws', region: 'eu-west-1', image: 'nope', role: 'arn:aws:iam::1:role/r' }, 'boss'), /the MicroVM image: an ARN/)
    const aws = cloudFrom({ kind: 'aws', region: 'eu-west-1', image: 'arn:aws:lambda:eu-west-1:123:microvm-image:binders', role: 'arn:aws:iam::123:role/run', port: '8080' }, 'boss').config
    assert.equal(aws.id, 'aws:aws')
    assert.equal(aws.port, 8080)
  })

  it('are added once the hub reaches them, kept with the secret sealed, come back with the hub, and go when removed', async () => {
    const kv = new MemoryKV()
    const sealer = new Sealer('test-secret')
    const backends = new Backends()
    const seen: string[] = []
    let secretTaken = true
    const worker = (async (url: string | URL, init?: RequestInit) => {
      seen.push(String(url))
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization
      return new Response('Which run?', { status: secretTaken && auth === 'Bearer the-right-secret-123' ? 400 : 401 })
    }) as typeof fetch
    const store = await new CloudStore({ kv, sealer, backends, fetch: worker }).load()
    await assert.rejects(store.add('boss', { kind: 'cloudflare', name: 'Edge', endpoint: 'https://binders.example.workers.dev', secret: 'the-wrong-secret-123' }), /turned the secret away/)
    assert.deepEqual(store.list(), [])
    const added = await store.add('boss', { kind: 'cloudflare', name: 'Edge', endpoint: 'https://binders.example.workers.dev', secret: 'the-right-secret-123' })
    assert.equal(added.id, 'cloudflare:edge')
    assert.equal(seen.at(-1), 'https://binders.example.workers.dev/status?run=x', 'checked with a run id that can’t be one, so no container starts')
    assert.ok(backends.get('cloudflare:edge')?.ready())
    assert.deepEqual(store.list().map((c) => [c.id, c.ready, c.hasSecret]), [['cloudflare:edge', true, true]])
    await assert.rejects(store.add('boss', { kind: 'cloudflare', name: 'Edge', endpoint: 'https://b.example.workers.dev', secret: 'the-right-secret-123' }), /There’s a Edge already/)
    // Nothing of the secret in the store as it's kept.
    for (const key of ['cloud-clouds', 'cloud-cloud-secret:cloudflare:edge']) assert.ok(!(await kv.get(key))!.includes('the-right-secret-123'), key)
    // A hub that starts again has it back, secret and all.
    const again = new Backends()
    await new CloudStore({ kv, sealer, backends: again, fetch: worker }).load()
    const back = again.get('cloudflare:edge')!
    assert.ok(back)
    await back.alive('run-1')
    assert.ok(seen.at(-1)!.startsWith('https://binders.example.workers.dev/status?run=run-1'))
    await store.remove('cloudflare:edge')
    assert.equal(backends.get('cloudflare:edge'), undefined)
    assert.equal(await kv.get('cloud-cloud-secret:cloudflare:edge') ?? null, null)
    secretTaken = false
  })
})

describe('a cloud whose machines reach the hub at an address of its own', () => {
  it('is a Container Apps job on Azure, with the hub’s private address, and never one the hub would have to reach', () => {
    const job = '/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob'
    const { config } = cloudFrom({ kind: 'azure', name: 'Azure eastus2', job, identity: 'managed', hubUrl: 'http://10.100.10.4:4400/path' }, 'boss')
    assert.deepEqual([config.job, config.endpoint, config.hubUrl, config.reach], [job, undefined, 'http://10.100.10.4:4400', undefined])
    assert.throws(() => cloudFrom({ kind: 'azure', job, identity: 'managed', reach: 'hub' }, 'boss'), /takes no requests/)
    assert.throws(() => cloudFrom({ kind: 'azure', job: '/subscriptions/s1/elsewhere', identity: 'managed' }, 'boss'), /isn’t a Container Apps job/)
    assert.throws(() => cloudFrom({ kind: 'azure', job, identity: 'managed', hubUrl: 'ftp://hub' }, 'boss'), /http or https address/)
    // The hub reaching its machines, an address for them to reach it has no use.
    assert.equal(cloudFrom({ kind: 'cloudflare', endpoint: 'https://w.example.workers.dev', secret: 's'.repeat(20), reach: 'hub', hubUrl: 'http://10.0.0.4:4400' }, 'boss').config.hubUrl, undefined)
  })
})
