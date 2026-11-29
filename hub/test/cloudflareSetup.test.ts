import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { accountsOf, deployCloudflare, tokenPage, workerSource } from '../src/cloud/cloudflare.ts'
import { copyImage } from '../src/cloud/oci.ts'

// Cloudflare set up by the hub from one token: binders-machine copied into the account's registry with no Docker, the
// Worker uploaded with a secret of the hub's, its container application pinned to the image, and its address on.

const digest = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`
const config = '{"architecture":"amd64"}'
const layer = 'a layer of binders-machine'
const manifest = JSON.stringify({ schemaVersion: 2, config: { digest: digest(config), size: config.length }, layers: [{ digest: digest(layer), size: layer.length }] })
const index = JSON.stringify({ manifests: [{ digest: 'sha256:arm', platform: { os: 'linux', architecture: 'arm64' } }, { digest: digest(manifest), platform: { os: 'linux', architecture: 'amd64' } }] })

type Seen = { method: string; url: string; auth?: string; type?: string; body?: unknown }

/** GHCR (public, with an anonymous token), Cloudflare's registry (basic credentials, a token from its realm) and API. */
function clouds(options: { existingScript?: boolean } = {}) {
  const seen: Seen[] = []
  const stored = new Map<string, string>()
  const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }), { headers: { 'content-type': 'application/json' } })
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const headers = (init?.headers ?? {}) as Record<string, string>
    const one: Seen = { method, url, auth: headers.authorization, type: headers['content-type'] }
    if (typeof init?.body === 'string') one.body = init.body
    else if (init?.body instanceof FormData) one.body = Object.fromEntries([...init.body.entries()].map(([k, v]) => [k, v]))
    seen.push(one)
    // GHCR: a token for a public image, then its index, manifest and blobs.
    if (url.startsWith('https://ghcr.io/token')) return new Response(JSON.stringify({ token: 'ghcr-anon' }))
    if (url.startsWith('https://ghcr.io/v2/')) {
      if (!headers.authorization) return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:binders-io/binders-machine:pull"' } })
      if (url.endsWith('/manifests/0.1.48')) return new Response(index, { headers: { 'content-type': 'application/vnd.oci.image.index.v1+json' } })
      if (url.endsWith(`/manifests/${digest(manifest)}`)) return new Response(manifest, { headers: { 'content-type': 'application/vnd.oci.image.manifest.v1+json' } })
      if (url.endsWith(`/blobs/${digest(config)}`)) return new Response(config)
      if (url.endsWith(`/blobs/${digest(layer)}`)) return new Response(layer)
    }
    // Cloudflare's registry: basic credentials for a token, then uploads.
    if (url.startsWith('https://registry.cloudflare.com/token')) return headers.authorization === `Basic ${Buffer.from('cf-user:cf-pass').toString('base64')}` ? new Response(JSON.stringify({ token: 'cf-registry' })) : new Response('', { status: 401 })
    if (url.startsWith('https://registry.cloudflare.com/v2/')) {
      if (headers.authorization !== 'Bearer cf-registry') return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://registry.cloudflare.com/token",service="registry.cloudflare.com"' } })
      if (method === 'HEAD') return new Response(null, { status: stored.has(url.split('/blobs/')[1]!) ? 200 : 404 })
      if (method === 'POST' && url.endsWith('/blobs/uploads/')) return new Response(null, { status: 202, headers: { location: '/v2/acc-1/binders-machine/blobs/uploads/u1?_state=x' } })
      if (method === 'PUT' && url.includes('/blobs/uploads/')) {
        const chunks: Buffer[] = []
        for await (const chunk of init!.body as ReadableStream<Uint8Array>) chunks.push(Buffer.from(chunk))
        stored.set(new URL(url).searchParams.get('digest')!, Buffer.concat(chunks).toString())
        return new Response(null, { status: 201 })
      }
      if (method === 'PUT' && url.includes('/manifests/')) return new Response(null, { status: 201, headers: { 'docker-content-digest': digest(manifest) } })
    }
    // Cloudflare's API.
    if (url.startsWith('https://api.cloudflare.com/client/v4/accounts?')) return ok([{ id: 'acc-1', name: 'Acme' }])
    if (url.endsWith('/containers/registries/registry.cloudflare.com/credentials')) return ok({ username: 'cf-user', password: 'cf-pass' })
    if (url.endsWith('/workers/scripts/binders-machines/settings')) return options.existingScript ? ok({}) : new Response(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }), { status: 404 })
    if (url.endsWith('/workers/scripts/binders-machines') && method === 'PUT') return ok({ id: 'binders-machines' })
    if (url.includes('/workers/durable_objects/namespaces')) return ok([{ id: 'ns-1', script: 'binders-machines', class: 'Machine' }])
    if (url.endsWith('/containers/applications') && method === 'GET') return ok([])
    if (url.endsWith('/containers/applications') && method === 'POST') return ok({ id: 'app-1' })
    if (url.endsWith('/workers/subdomain')) return ok({ subdomain: 'acme' })
    if (url.endsWith('/workers/scripts/binders-machines/subdomain')) return ok({ enabled: true })
    return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${method} ${url}` }] }), { status: 500 })
  }) as typeof fetch
  return { seen, stored, impl }
}

describe('Cloudflare, set up from one token', () => {
  it('opens the token page with what it needs ticked', () => {
    const page = new URL(tokenPage())
    assert.equal(page.origin + page.pathname, 'https://dash.cloudflare.com/profile/api-tokens')
    assert.deepEqual(JSON.parse(page.searchParams.get('permissionGroupKeys')!).map((p: { key: string; type: string }) => `${p.key}:${p.type}`), ['workers_scripts:edit', 'containers:edit', 'account_settings:read'])
  })

  it('copies one platform of an image between registries, over their own API, signing in as each asks', async () => {
    const cf = clouds()
    const pinned = await copyImage({ host: 'ghcr.io', repo: 'binders-io/binders-machine', tag: '0.1.48' }, { host: 'registry.cloudflare.com', repo: 'acc-1/binders-machine', tag: '0.1.48', username: 'cf-user', password: 'cf-pass' }, { fetch: cf.impl })
    assert.equal(pinned, digest(manifest))
    assert.deepEqual([...cf.stored.entries()], [[digest(config), config], [digest(layer), layer]])
    assert.ok(!cf.seen.some((s) => s.url.endsWith('/manifests/sha256:arm')), 'the amd64 image alone')
    // Copied again, what the far side has is skipped.
    const again = clouds()
    for (const [key, value] of cf.stored) again.stored.set(key, value)
    await copyImage({ host: 'ghcr.io', repo: 'binders-io/binders-machine', tag: '0.1.48' }, { host: 'registry.cloudflare.com', repo: 'acc-1/binders-machine', tag: '0.1.48', username: 'cf-user', password: 'cf-pass' }, { fetch: again.impl })
    assert.ok(!again.seen.some((s) => s.url.includes('/blobs/uploads/')))
  })

  it('makes the Worker, its container application pinned to the image, and its address, and gives the secret', async () => {
    const cf = clouds()
    assert.deepEqual(await accountsOf('cf-token', cf.impl), [{ id: 'acc-1', name: 'Acme' }])
    const said: string[] = []
    const made = await deployCloudflare({ token: 'cf-token', account: 'acc-1', image: { host: 'ghcr.io', repo: 'binders-io/binders-machine', tag: '0.1.48' }, fetch: cf.impl, say: (line) => { said.push(line) } })
    assert.equal(made.url, 'https://binders-machines.acme.workers.dev')
    assert.ok(made.secret.length >= 30)
    const upload = cf.seen.find((s) => s.method === 'PUT' && s.url.endsWith('/workers/scripts/binders-machines'))!
    const parts = upload.body as Record<string, Blob>
    const metadata = JSON.parse(await parts.metadata.text()) as { bindings: { type: string; name: string; text?: string }[]; migrations?: unknown; main_module: string }
    assert.equal(metadata.main_module, 'worker.js')
    assert.deepEqual(metadata.bindings.map((b) => [b.type, b.name]), [['durable_object_namespace', 'MACHINE'], ['secret_text', 'BINDERS_SECRET']])
    assert.equal(metadata.bindings[1].text, made.secret)
    assert.deepEqual(metadata.migrations, { new_tag: 'v1', new_sqlite_classes: ['Machine'] })
    assert.equal(await parts['worker.js'].text(), workerSource)
    const application = JSON.parse(cf.seen.find((s) => s.method === 'POST' && s.url.endsWith('/containers/applications'))!.body as string) as { scheduling_policy: string; configuration: { image: string }; durable_objects: { namespace_id: string } }
    assert.equal(application.scheduling_policy, 'durable_object')
    assert.equal(application.configuration.image, `registry.cloudflare.com/acc-1/binders-machine@${digest(manifest)}`)
    assert.equal(application.durable_objects.namespace_id, 'ns-1')
    assert.ok(cf.seen.filter((s) => s.url.startsWith('https://api.cloudflare.com/')).every((s) => s.auth === 'Bearer cf-token'))
    assert.deepEqual(said.slice(0, 1), ['Copying binders-machine into your Cloudflare registry'])
    assert.ok(said.includes('Turning on its address'))
  })

  it('leaves the Worker’s migration alone when it’s there already, set up again', async () => {
    const cf = clouds({ existingScript: true })
    await deployCloudflare({ token: 'cf-token', account: 'acc-1', image: { host: 'ghcr.io', repo: 'binders-io/binders-machine', tag: '0.1.48' }, fetch: cf.impl, say: () => {} })
    const parts = cf.seen.find((s) => s.method === 'PUT' && s.url.endsWith('/workers/scripts/binders-machines'))!.body as Record<string, Blob>
    assert.equal((JSON.parse(await parts.metadata.text()) as { migrations?: unknown }).migrations, undefined)
  })
})
