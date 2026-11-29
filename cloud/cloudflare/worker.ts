// Binders cloud runs on Cloudflare Containers: a Worker of yours that starts a container of binders-machine for each run
// the hub asks for, by the run's id, and passes the hub's requests to it (its session server: start, status, stop, and
// the relay's channel at /relay, for a hub its machines can't reach). Only the hub, holding BINDERS_SECRET, reaches it.
// Deploy it with `npx wrangler deploy` (README.md here).

import { Container, getContainer } from '@cloudflare/containers'

interface Env {
  MACHINE: DurableObjectNamespace<Machine>
  BINDERS_SECRET: string
}

/** One run's machine: binders-machine in its session mode, ended a while after its run is. */
export class Machine extends Container<Env> {
  defaultPort = 8080
  // Stopped this long after its last request: the hub asks how it's doing every few seconds while it runs.
  sleepAfter = '5m'
  envVars = { BINDERS_SESSION_PORT: '8080' }
}

const sameText = (a: string, b: string) => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const given = request.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
    if (!env.BINDERS_SECRET || !sameText(given, env.BINDERS_SECRET)) return new Response('Not the hub.', { status: 401 })
    const run = url.searchParams.get('run') ?? ''
    if (!/^[\w.-]{4,128}$/.test(run)) return new Response('Which run?', { status: 400 })
    if (!['/start', '/status', '/stop', '/relay'].includes(url.pathname)) return new Response('Nothing here.', { status: 404 })
    const machine = getContainer(env.MACHINE, run)
    // The relay's channel, passed as it came, WebSocket and all, with its key for the machine to check.
    if (url.pathname === '/relay') return machine.fetch(new Request(`http://machine/relay`, request))
    // Stopping a run that's over is the container's own end: nothing to start for it.
    if (url.pathname === '/stop') {
      await machine.stop().catch(() => undefined)
      return new Response(null, { status: 202 })
    }
    return machine.fetch(new Request(`http://machine${url.pathname}`, { method: request.method, headers: { 'content-type': 'application/json' }, body: request.method === 'POST' ? await request.text() : undefined }))
  },
}
