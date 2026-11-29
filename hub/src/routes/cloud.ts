import type { FastifyInstance, FastifyRequest } from 'fastify'
import { machineClones } from '../sandbox.ts'
import { Refused } from '../hub.ts'
import { awsRegions, azureRegions, type SetupKind } from '../cloud/setup.ts'
import { accountsOf, deployCloudflare, tokenPage } from '../cloud/cloudflare.ts'
import { defaultImage } from '../cloud/runs.ts'
import type { Context } from './context.ts'

// Cloud runs (hub/src/cloud): what people see of them, and what a run's machine asks, with its run's token (bnr_).

export async function cloudRoutes(app: FastifyInstance, context: Context) {
  const machineImage = process.env.BINDERS_MACHINE_IMAGE ?? defaultImage
  // Where a cloud's machines reach the hub, when they do (the hub's address, unless its environment says another).
  const machineHubUrl = (process.env.BINDERS_CLOUD_HUB_URL ?? context.options.publicUrl).replace(/\/+$/, '')
  const { spaces, auth, sp, act, backends, clouds, setups, isAdmin, login } = context

  // Where this hub can start machines, and the Binder's runs now.
  app.get('/api/cloud', act(async (request) => ({ backends: backends?.list(sp(request).id) ?? [], runs: sp(request).cloud?.list() ?? [] })))

  // The hub's admins': every backend on the hub, the clouds set up here, and adding or removing one.
  const admin = (request: FastifyRequest, what: string) => {
    if (!clouds) throw new Refused('This hub keeps no clouds of its own.')
    if (!isAdmin(login(request))) throw new Refused(`Only the hub’s admins can ${what}.`)
    return clouds
  }
  app.get('/api/cloud/clouds', act(async (request) => ({ clouds: admin(request, 'see its clouds').list(), backends: backends?.list() ?? [] })))
  app.post('/api/cloud/clouds', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, act(async (request) => ({ cloud: await admin(request, 'set up a cloud').add(login(request), (request.body ?? {}) as Record<string, unknown>) })))
  app.delete('/api/cloud/clouds/:id', act(async (request) => {
    await admin(request, 'remove a cloud').remove(decodeURIComponent((request.params as { id: string }).id))
    return { ok: true }
  }))

  // Setting a cloud up in one paste (cloud/setup.ts): a code and a line for the cloud's own shell (the whole script),
  // what the script says as it goes, the line it gives back where its shell can't reach the hub, and the page following
  // it. Cloudflare's from a token, by the hub itself.
  const setting = (request: FastifyRequest) => {
    admin(request, 'set up a cloud')
    if (!setups) throw new Refused('This hub sets no clouds up.')
    return setups
  }
  app.get('/api/cloud/regions', act(async (request) => {
    setting(request)
    return { azure: azureRegions.map(([id, name]) => ({ id, name })), aws: awsRegions.map(([id, name]) => ({ id, name })), cloudflareToken: tokenPage(), hubUrl: machineHubUrl, privateHubUrl: await setting(request).privateAddress() }
  }))
  app.post('/api/cloud/setup', act(async (request) => {
    const body = (request.body ?? {}) as { kind?: unknown; region?: unknown; reach?: unknown; hubUrl?: unknown }
    return setting(request).start(login(request), body.kind as SetupKind, String(body.region ?? ''), (body.reach ?? 'hub') as 'machine' | 'hub', typeof body.hubUrl === 'string' && body.hubUrl.trim() ? body.hubUrl.trim() : undefined)
  }))
  app.post('/api/cloud/setup/:code/paste', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } }, bodyLimit: 64 * 1024 }, act(async (request) => {
    const line = (request.body as { line?: unknown } | undefined)?.line
    if (typeof line !== 'string' || !line.trim()) throw new Refused('Paste the line the setup gave you at its end.')
    await setting(request).paste((request.params as { code: string }).code, line)
    return { ok: true }
  }))
  app.get('/api/cloud/setup/:code', act(async (request) => {
    const view = await setting(request).view((request.params as { code: string }).code)
    if (!view) throw new Refused('That setup is over, or was never begun.')
    return view
  }))
  app.post('/api/cloud/setup/:code/report', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } }, bodyLimit: 64 * 1024 }, async (request, reply) => {
    const taken = setups ? await setups.report((request.params as { code: string }).code, (request.body ?? {}) as Record<string, unknown>) : false
    return reply.code(taken ? 204 : 404).send()
  })
  // Cloudflare: the token, and the account when it reaches more than one. The hub does the rest, followed like a setup.
  app.post('/api/cloud/cloudflare', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, act(async (request) => {
    const store = setting(request)
    const body = (request.body ?? {}) as { token?: unknown; account?: unknown; reach?: unknown }
    const token = typeof body.token === 'string' ? body.token.trim() : ''
    if (!/^[\w-]{20,200}$/.test(token)) throw new Refused('Paste the token Cloudflare showed you, once it was made.')
    let accounts: { id: string; name: string }[]
    try {
      accounts = await accountsOf(token)
    } catch (error) {
      throw new Refused(`Cloudflare didn’t take that token: ${(error as Error).message}`)
    }
    const account = typeof body.account === 'string' && accounts.some((a) => a.id === body.account) ? body.account : accounts.length === 1 ? accounts[0]!.id : undefined
    if (!account) return { accounts }
    const reach = body.reach === 'machine' ? 'machine' : 'hub'
    const { kept, code } = await store.begin(login(request), 'cloudflare', `Setting up in ${accounts.find((a) => a.id === account)?.name ?? 'your account'}`, reach)
    const [host, ...rest] = machineImage.split('/')
    const [repo, tag = 'latest'] = rest.join('/').split(':')
    void (async () => {
      try {
        const made = await deployCloudflare({ token, account, image: { host: host!, repo: repo!, tag }, say: (line) => store.say(kept, line) })
        await store.connect(kept, { endpoint: made.url, secret: made.secret })
      } catch (error) {
        const why = (error as Error).message
        await store.say(kept, `It stopped: ${why}`, 'failed', { error: why })
      }
    })()
    return { code }
  }))

  /** The run a machine's token is for, while it's on: its Binder, its agent and the run, or nothing. */
  const runOf = async (request: FastifyRequest) => {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const known = await auth.agentFor(token)
    if (!known?.run || !known.space) return undefined
    const space = await spaces.start(known.space)
    const agent = space?.hub.state.agents.find((a) => a.id === known.id && !a.revoked)
    const run = space?.cloud?.run(known.run.id)
    if (!space?.cloud || !agent || !run) return undefined
    return { space, cloud: space.cloud, agent, run }
  }
  const unknown = { error: 'This hub has no run on for that token.' }

  // A machine booting: what its run is for, and the repos to clone, with GitHub tokens good for an hour.
  app.get('/api/cloud/run', async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    const { space, cloud, agent, run } = found
    let clones: Awaited<ReturnType<typeof machineClones>>
    try {
      clones = await machineClones(space, agent)
    } catch (error) {
      return reply.code(422).send({ error: (error as Error).message })
    }
    cloud.booted(run.id)
    // The model its tool reaches through the hub (cloudModel.ts): the agent's own, by the protocol it speaks.
    const endpoint = agent.endpoint
    const model = endpoint && endpoint.kind !== 'brain' ? { protocol: endpoint.kind, ...(endpoint.model ? { name: endpoint.model } : {}) } : undefined
    return { run: { id: run.id, job: run.job, title: run.title, until: run.until }, agent: { id: agent.id, name: agent.name }, binder: space.id, clones, ...(model ? { model } : {}), ...(agent.cloud?.setup ? { setup: agent.cloud.setup } : {}) }
  })

  // Its clones' GitHub tokens again, as its git asks for them past the hour.
  app.get('/api/cloud/run/git', async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    try {
      return { clones: await machineClones(found.space, found.agent) }
    } catch (error) {
      return reply.code(422).send({ error: (error as Error).message })
    }
  })

  // The agent's conversation on its run's card: kept by a run that left the card unfinished, and asked for by the next.
  app.put('/api/cloud/run/session', { bodyLimit: 32 * 1024 * 1024 }, async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    const card = String((request.query as { card?: string }).card ?? '')
    if (card !== found.run.job) return reply.code(403).send({ error: 'A run keeps only its own card’s conversation.' })
    const body = (request.body ?? {}) as { session?: unknown; transcript?: unknown }
    if (typeof body.session !== 'string' || !/^[\w-]{8,80}$/.test(body.session) || typeof body.transcript !== 'string' || body.transcript.length > 24 * 1024 * 1024) return reply.code(422).send({ error: 'A conversation is its id and its transcript, up to 24 MB.' })
    await found.cloud.keepSession(found.agent.id, card, { session: body.session, transcript: body.transcript })
    return reply.code(204).send()
  })
  app.get('/api/cloud/run/session', async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    const card = String((request.query as { card?: string }).card ?? '')
    if (card !== found.run.job) return reply.code(403).send({ error: 'A run reads only its own card’s conversation.' })
    const kept = await found.cloud.sessionOf(found.agent.id, card)
    return kept ?? reply.code(404).send({ error: 'No conversation kept for it.' })
  })

  // A machine done, with its job done or not, and why.
  app.post('/api/cloud/run/end', async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    const body = (request.body ?? {}) as { failed?: unknown; why?: unknown }
    await found.cloud.finished(found.run.id, body.failed === true, typeof body.why === 'string' && body.why.trim() ? body.why.trim().slice(0, 300) : undefined)
    return reply.code(204).send()
  })
}
