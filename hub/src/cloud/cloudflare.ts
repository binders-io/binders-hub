import { randomBytes } from 'node:crypto'
import { copyImage } from './oci.ts'

// Cloud runs on Cloudflare Containers, set up by the hub from one API token (Settings → Cloud runners → Cloudflare). The
// token's page is opened with what it needs ticked already; the person pastes the token, and the hub copies
// binders-machine into the account's own registry (Cloudflare runs only its own registry's images, pinned by digest),
// uploads a Worker of its own, makes its container application, and turns on its workers.dev address. Each run is a
// container instance behind the Worker, reached with a secret the hub made and alone holds, and the relay's channel to it
// goes through the Worker too (/relay), for a hub its machines can't reach.
//
// Written from Cloudflare's API reference for Workers and Containers; not yet run against a live account.

const api = 'https://api.cloudflare.com/client/v4'
export const workerName = 'binders-machines'

/** The page that makes the token, its permissions ticked: Workers scripts and containers to edit, the account to read. */
export function tokenPage() {
  const permissions = [{ key: 'workers_scripts', type: 'edit' }, { key: 'containers', type: 'edit' }, { key: 'account_settings', type: 'read' }]
  return `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=${encodeURIComponent(JSON.stringify(permissions))}&accountId=*&zoneId=all&name=${encodeURIComponent('Binders cloud runs')}`
}

/**
 * The Worker: a Durable Object for each run, by the run's id, whose container is binders-machine in its session mode;
 * the hub's requests reach it (start, status, stop) only with the secret it holds. Plain JavaScript, with no package.
 */
export const workerSource = `
const sameText = (a, b) => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
const wait = (ms) => new Promise((done) => setTimeout(done, ms))

export class Machine {
  constructor(ctx, env) {
    this.ctx = ctx
    this.env = env
  }
  async fetch(request) {
    const path = new URL(request.url).pathname
    const container = this.ctx.container
    if (path === '/stop') {
      if (container.running) await container.destroy()
      return new Response(null, { status: 202 })
    }
    // The relay's channel, for a hub its machine can't reach: passed as it came, WebSocket and all, once it runs.
    if (path === '/relay') {
      if (!container.running) return new Response('Its machine isn’t running.', { status: 404 })
      return container.getTcpPort(8080).fetch(new Request('http://machine/relay', request))
    }
    if (!container.running) {
      // Not running and not asked to start: its run is over, or never began.
      if (path !== '/start') return Response.json({ state: 'ended' })
      container.start({ env: { BINDERS_SESSION_PORT: '8080' }, enableInternet: true })
    }
    const body = request.method === 'POST' ? await request.text() : undefined
    for (let i = 0; i < 90; i++) {
      try {
        return await container.getTcpPort(8080).fetch('http://machine' + path, { method: request.method, headers: { 'content-type': 'application/json' }, body })
      } catch {
        await wait(1000)
      }
    }
    return new Response('Its machine didn’t start.', { status: 503 })
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)
    const given = (request.headers.get('authorization') || '').replace(/^Bearer\\s+/i, '')
    if (!env.BINDERS_SECRET || !sameText(given, env.BINDERS_SECRET)) return new Response('Not the hub.', { status: 401 })
    const run = url.searchParams.get('run') || ''
    if (!/^[\\w.-]{4,128}$/.test(run)) return new Response('Which run?', { status: 400 })
    if (!['/start', '/status', '/stop', '/relay'].includes(url.pathname)) return new Response('Nothing here.', { status: 404 })
    return env.MACHINE.get(env.MACHINE.idFromName(run)).fetch(new Request('http://machine' + url.pathname, request))
  },
}
`

type Say = (line: string) => Promise<void> | void

/** Cloudflare's API with a token: its result, or why not in Cloudflare's own words. */
function cloudflare(token: string, fetchImpl: typeof fetch) {
  return async <T>(path: string, init: RequestInit = {}): Promise<T> => {
    const answer = await fetchImpl(`${api}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, ...(init.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string>) } })
    const body = (await answer.json().catch(() => ({}))) as { success?: boolean; result?: T; errors?: { message?: string }[] }
    if (!answer.ok || body.success === false) throw new Error(`Cloudflare said no to ${path.split('?')[0]}: ${body.errors?.map((e) => e.message).filter(Boolean).join('; ') || answer.status}`)
    return body.result as T
  }
}

/** The accounts a token reaches: chosen from when it's more than one. */
export async function accountsOf(token: string, fetchImpl: typeof fetch = fetch) {
  const accounts = await cloudflare(token, fetchImpl)<{ id: string; name: string }[]>('/accounts?per_page=50')
  return accounts.map((a) => ({ id: a.id, name: a.name }))
}

/**
 * Everything the hub runs on in an account, made or remade: binders-machine in its registry, the Worker with a new
 * secret, the container application pinned to the image, and the Worker's workers.dev address. Gives the address and
 * the secret, for the hub to keep as a cloud.
 */
export async function deployCloudflare(options: { token: string; account: string; image: { host: string; repo: string; tag: string }; fetch?: typeof fetch; say: Say }): Promise<{ url: string; secret: string }> {
  const fetchImpl = options.fetch ?? fetch
  const call = cloudflare(options.token, fetchImpl)
  const account = options.account
  await options.say('Copying binders-machine into your Cloudflare registry')
  const creds = await call<{ username?: string; password?: string; user?: string; token?: string }>(`/accounts/${account}/containers/registries/registry.cloudflare.com/credentials`, { method: 'POST', body: JSON.stringify({ permissions: ['push', 'pull'], expiration_minutes: 30 }) })
  const repo = `${account}/binders-machine`
  const digest = await copyImage(options.image, { host: 'registry.cloudflare.com', repo, tag: options.image.tag, username: creds.username ?? creds.user, password: creds.password ?? creds.token }, { fetch: fetchImpl, say: (line) => void options.say(line) })
  await options.say('Uploading the Worker that starts each run’s container')
  const secret = randomBytes(24).toString('base64url')
  const existing = await call<unknown>(`/accounts/${account}/workers/scripts/${workerName}/settings`).then(() => true, () => false)
  const metadata = {
    main_module: 'worker.js',
    compatibility_date: '2026-11-01',
    bindings: [{ type: 'durable_object_namespace', name: 'MACHINE', class_name: 'Machine' }, { type: 'secret_text', name: 'BINDERS_SECRET', text: secret }],
    containers: [{ class_name: 'Machine' }],
    ...(existing ? {} : { migrations: { new_tag: 'v1', new_sqlite_classes: ['Machine'] } }),
  }
  const form = new FormData()
  form.set('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }))
  form.set('worker.js', new Blob([workerSource], { type: 'application/javascript+module' }), 'worker.js')
  await call(`/accounts/${account}/workers/scripts/${workerName}`, { method: 'PUT', body: form })
  await options.say('Making its container application')
  const namespaces = await call<{ id: string; script?: string; class?: string }[]>(`/accounts/${account}/workers/durable_objects/namespaces?per_page=100`)
  const namespace = namespaces.find((n) => n.script === workerName && n.class === 'Machine')
  if (!namespace) throw new Error('Cloudflare didn’t make the Worker’s Durable Object namespace.')
  const application = { name: workerName, scheduling_policy: 'durable_object', instances: 0, max_instances: 10, configuration: { image: `registry.cloudflare.com/${repo}@${digest}`, instance_type: 'standard-4' }, durable_objects: { namespace_id: namespace.id } }
  const applications = await call<{ id: string; name: string }[]>(`/accounts/${account}/containers/applications`).catch(() => [])
  const there = applications.find((a) => a.name === workerName)
  if (there) await call(`/accounts/${account}/containers/applications/${there.id}`, { method: 'PATCH', body: JSON.stringify({ configuration: application.configuration, max_instances: application.max_instances }) })
  else await call(`/accounts/${account}/containers/applications`, { method: 'POST', body: JSON.stringify(application) })
  await options.say('Turning on its address')
  const { subdomain } = await call<{ subdomain: string }>(`/accounts/${account}/workers/subdomain`)
  await call(`/accounts/${account}/workers/scripts/${workerName}/subdomain`, { method: 'POST', body: JSON.stringify({ enabled: true }) })
  return { url: `https://${workerName}.${subdomain}.workers.dev`, secret }
}

/**
 * What the hub made in a Cloudflare account, deleted with a token like the one it was made with: the container
 * application, then the Worker (with its Durable Objects), in each account the token reaches that has it. The image the
 * hub pushed to the account's registry stays: Cloudflare keeps those per account, and it's said so.
 */
export async function removeCloudflare(options: { token: string; fetch?: typeof fetch; say: Say }): Promise<{ accounts: number }> {
  const fetchImpl = options.fetch ?? fetch
  const call = cloudflare(options.token, fetchImpl)
  let found = 0
  for (const account of await accountsOf(options.token, fetchImpl)) {
    const applications = await call<{ id: string; name: string }[]>(`/accounts/${account.id}/containers/applications`).catch(() => [])
    const there = applications.find((a) => a.name === workerName)
    const worker = await call<unknown>(`/accounts/${account.id}/workers/scripts/${workerName}/settings`).then(() => true, () => false)
    if (!there && !worker) continue
    found += 1
    if (there) {
      await options.say(`Deleting the container application ${workerName} in ${account.name}`)
      await call(`/accounts/${account.id}/containers/applications/${there.id}`, { method: 'DELETE' })
    }
    if (worker) {
      await options.say(`Deleting the Worker ${workerName} and its Durable Objects in ${account.name}`)
      await call(`/accounts/${account.id}/workers/scripts/${workerName}?force=true`, { method: 'DELETE' })
    }
  }
  return { accounts: found }
}
