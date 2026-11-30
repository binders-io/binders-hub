import type { FastifyInstance, FastifyRequest } from 'fastify'
import { machineClones } from '../sandbox.ts'
import { Refused } from '../hub.ts'
import { awsRegions, azureRegions, type SetupKind } from '../cloud/setup.ts'
import { accountsOf, deployCloudflare, removeCloudflare, tokenPage } from '../cloud/cloudflare.ts'
import { defaultImage, monthOf, resourcesOf, type RunBackend, type RunRecord } from '../cloud/runs.ts'
import { idleCost, ratesFor, runCost, type Pricing } from '../cloud/cost.ts'
import type { Context } from './context.ts'
import type { Inference } from '../inference/catalogue.ts'
import type { Agent } from '../../../shared/work.ts'

// Cloud runs (hub/src/cloud): what people see of them, and what a run's machine asks, with its run's token (bnr_).

/**
 * The model a cloud run's tool reaches through the hub (cloudModel.ts), as its machine is told it: the agent's own from
 * the catalogue, else its endpoint's, by the API it speaks.
 */
export function runModelOf(agent: Agent, inference: Inference | undefined, binder: string): { protocol: 'anthropic' | 'openai'; name?: string } | undefined {
  // The API its tool speaks, which the hub translates the model's to and from (inference/translate): so a runner points
  // Claude Code at Anthropic's and OpenCode or Codex at OpenAI's, whichever the model speaks. Binders' own agent asks in
  // the model's own.
  const tool = agent.runner?.tool
  const speaks = tool === 'claude' ? 'anthropic' as const : tool === 'opencode' || tool === 'codex' ? 'openai' as const : undefined
  const fromHub = agent.model && inference ? inference.resolve(agent.model, binder) : undefined
  if (fromHub && typeof fromHub !== 'string') return { protocol: speaks ?? (fromHub.api === 'anthropic' ? 'anthropic' : 'openai'), name: fromHub.model.name }
  const endpoint = agent.endpoint
  return endpoint && endpoint.kind !== 'brain' ? { protocol: speaks ?? endpoint.kind, ...(endpoint.model ? { name: endpoint.model } : {}) } : undefined
}

export async function cloudRoutes(app: FastifyInstance, context: Context) {
  const machineImage = process.env.BINDERS_MACHINE_IMAGE ?? defaultImage
  // Where a cloud's machines reach the hub, when they do (the hub's address, unless its environment says another).
  const machineHubUrl = (process.env.BINDERS_CLOUD_HUB_URL ?? context.options.publicUrl).replace(/\/+$/, '')
  const { spaces, auth, sp, act, backends, clouds, setups, isAdmin, login } = context

  // Where this hub can start machines, and the Binder's runs now.
  app.get('/api/cloud', act(async (request) => ({ backends: backends?.list(sp(request).id) ?? [], runs: sp(request).cloud?.list() ?? [] })))

  // What cloud runs are doing and have cost (cloud/cost.ts): every Binder's for the hub's admins, the Binder's own for
  // its members. Estimates at each cloud's prices, its own where an admin gave them.
  const byKind: Record<RunBackend['kind'], Pricing> = { azure: 'azure-jobs', aws: 'aws', cloudflare: 'cloudflare', host: 'host', local: 'local', fake: 'fake' }
  const ratesOfRun = (backend: string, kind: RunBackend['kind'], pricing?: Pricing) => ratesFor(pricing ?? backends?.get(backend)?.pricing ?? byKind[kind], clouds?.ratesOf(backend))
  const binderName = (id: string) => spaces.info(id)?.name ?? id
  const label = (id: string) => backends?.get(id)?.label ?? id
  app.get('/api/cloud/now', act(async (request) => {
    const all = isAdmin(login(request))
    const now = Date.now()
    const places = all ? spaces.all() : [sp(request)]
    const runs = places.flatMap((space) => (space.cloud?.list() ?? []).map((run) => {
      const backend = backends?.get(run.backend)
      const minutes = Math.max(0, (now - Date.parse(run.since)) / 60_000)
      const got = resourcesOf(backend, run.size)
      return {
        id: run.id, binder: space.id, binderName: binderName(space.id), agent: run.agentId, agentName: run.agentName ?? space.hub.state.agents.find((a) => a.id === run.agentId)?.name ?? run.agentId,
        job: run.job, title: run.title, backend: run.backend, backendLabel: label(run.backend), size: run.size, ...got, state: run.state, since: run.since, until: run.until,
        minutes: Math.round(minutes * 10) / 10, cost: runCost({ ...got, minutes }, ratesOfRun(run.backend, backend?.kind ?? 'fake', backend?.pricing)),
      }
    }))
    // Clouds whose machines didn't start three times in a row, left alone a while: said once, with the last refusal.
    const paused = new Map<string, { backend: string; label: string; until: string; why: string }>()
    for (const space of places) for (const p of space.cloud?.paused?.() ?? []) if (!paused.has(p.backend) || paused.get(p.backend)!.until < p.until) paused.set(p.backend, { ...p, label: label(p.backend) })
    return { runs, all, paused: [...paused.values()] }
  }))
  app.get('/api/cloud/usage', act(async (request) => {
    const query = request.query as { month?: string; all?: string }
    const month = /^\d{4}-\d{2}$/.test(query.month ?? '') ? query.month! : monthOf(Date.now())
    const all = query.all === '1' && isAdmin(login(request))
    const binders = all ? spaces.list().map((s) => s.id) : [sp(request).id]
    const records: (RunRecord & { cost: number })[] = []
    for (const binder of binders) {
      for (const record of (await clouds?.history(binder, month, month)) ?? []) records.push({ ...record, cost: runCost(record, ratesOfRun(record.backend, record.kind, record.pricing)) })
    }
    const sum = (list: typeof records) => ({ runs: list.length, minutes: Math.round(list.reduce((n, r) => n + r.minutes, 0) * 10) / 10, cost: Math.round(list.reduce((n, r) => n + r.cost, 0) * 100) / 100, failed: list.filter((r) => r.outcome !== 'done').length })
    const group = <K extends string>(key: (r: RunRecord) => K, name: (k: K, r: RunRecord) => string) => {
      const by = new Map<K, typeof records>()
      for (const r of records) by.set(key(r), [...(by.get(key(r)) ?? []), r])
      return [...by.entries()].map(([id, list]) => ({ id, name: name(id, list[0]!), ...sum(list) })).sort((a, b) => b.cost - a.cost || b.minutes - a.minutes)
    }
    // What a cloud costs with nothing running (a session pool's ready node), from the month's start or its setup to now.
    const start = Date.parse(`${month}-01T00:00:00Z`)
    const end = Math.min(Date.now(), new Date(start).setUTCMonth(new Date(start).getUTCMonth() + 1))
    const idle = all || isAdmin(login(request)) ? (backends?.list() ?? []).flatMap((b) => {
      const rates = ratesOfRun(b.id, b.kind, backends?.get(b.id)?.pricing)
      if (!rates.idlePerHour) return []
      const from = Math.max(start, Date.parse(clouds?.addedAt(b.id) ?? `${month}-01T00:00:00Z`))
      const hours = Math.max(0, (end - from) / 3_600_000)
      return [{ backend: b.id, label: b.label, perHour: rates.idlePerHour, hours: Math.round(hours * 10) / 10, cost: idleCost(rates, hours) }]
    }) : []
    return {
      month, all,
      totals: { ...sum(records), idle: Math.round(idle.reduce((n, i) => n + i.cost, 0) * 100) / 100 },
      byBackend: group((r) => r.backend, (id) => label(id)),
      byAgent: group((r) => `${r.binder}/${r.agent}`, (_id, r) => r.agentName ?? r.agent),
      byBinder: group((r) => r.binder, (id) => binderName(id)),
      idle,
      recent: records.slice(-50).reverse().map((r) => ({ ...r, binderName: binderName(r.binder), backendLabel: label(r.backend) })),
    }
  }))

  // The hub's admins': every backend on the hub, the clouds set up here, and adding or removing one.
  const admin = (request: FastifyRequest, what: string) => {
    if (!clouds) throw new Refused('This hub keeps no clouds of its own.')
    if (!isAdmin(login(request))) throw new Refused(`Only the hub’s admins can ${what}.`)
    return clouds
  }
  app.get('/api/cloud/clouds', act(async (request) => ({ clouds: admin(request, 'see its clouds').list(), backends: backends?.list() ?? [] })))
  app.post('/api/cloud/clouds', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, act(async (request) => ({ cloud: await admin(request, 'set up a cloud').add(login(request), (request.body ?? {}) as Record<string, unknown>) })))
  app.patch('/api/cloud/clouds/:id/rates', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, act(async (request) => ({ cloud: await admin(request, 'set a cloud’s prices').setRates(decodeURIComponent((request.params as { id: string }).id), (request.body ?? {}) as Record<string, unknown>) })))
  // A cloud removed with its cleanup: what its setup made in the cloud deleted too, not only forgotten here. Azure and
  // AWS by a line for the cloud's own shell (as their setup), which the hub follows like a setup and which tells it
  // when it's done; Cloudflare by the hub itself, with a token like the one it was set up with. Meanwhile no run goes
  // to it. A cloud of no account of its own (a machine of yours, this hub) has nothing to clean up.
  app.post('/api/cloud/clouds/:id/teardown', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, act(async (request) => {
    const store = admin(request, 'remove a cloud')
    const id = decodeURIComponent((request.params as { id: string }).id)
    const cloud = store.get(id)
    if (!cloud) throw new Refused('That cloud was set up by the hub’s environment, or isn’t on this hub.')
    if (cloud.kind === 'cloudflare') {
      const token = typeof (request.body as { token?: unknown } | undefined)?.token === 'string' ? ((request.body as { token: string }).token).trim() : ''
      if (!/^[\w-]{20,200}$/.test(token)) throw new Refused('Paste a token like the one it was set up with: Workers scripts and containers to edit.')
      if (!setups) throw new Refused('This hub can’t follow a cleanup.')
      await store.setRemoving(id, true)
      const { kept, code } = await setups.begin(login(request), 'cloudflare', 'Taking what Binders made out of Cloudflare')
      void (async () => {
        try {
          const done = await removeCloudflare({ token, say: (line) => setups.say(kept, line) })
          await store.remove(id)
          await setups.say(kept, done.accounts ? 'Done: the Worker and its containers are deleted, and the hub has forgotten the cloud. The image it pushed stays in the account’s registry.' : 'Cloudflare had nothing of Binders’ left: the hub has forgotten the cloud.', 'done', { cloud: id })
        } catch (error) {
          await store.setRemoving(id, false).catch(() => undefined)
          await setups.say(kept, `It stopped: ${(error as Error).message}. The cloud is back as it was.`, 'failed', { error: (error as Error).message })
        }
      })()
      return { code }
    }
    if (cloud.kind !== 'azure' && cloud.kind !== 'aws') {
      await store.remove(id)
      return { removed: true }
    }
    if (!setups) throw new Refused('This hub can’t follow a cleanup.')
    const line = await setups.startTeardown(login(request), cloud, store.list())
    await store.setRemoving(id, true)
    return line
  }))
  // A cleanup let go of: the cloud takes runs again, as it was.
  app.post('/api/cloud/clouds/:id/keep', act(async (request) => ({ cloud: await admin(request, 'keep a cloud').setRemoving(decodeURIComponent((request.params as { id: string }).id), false) })))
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
    // The model its tool reaches through the hub (cloudModel.ts): the agent's own from the catalogue, else its endpoint's,
    // by the protocol it speaks.
    const model = runModelOf(agent, context.inference, space.id)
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
