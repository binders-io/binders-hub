import type { FastifyInstance, FastifyRequest } from 'fastify'
import { machineClones } from '../sandbox.ts'
import type { Context } from './context.ts'

// Cloud runs (hub/src/cloud): what people see of them, and what a run's machine asks, with its run's token (bnr_).

export async function cloudRoutes(app: FastifyInstance, context: Context) {
  const { spaces, auth, sp, act, backends } = context

  // Where this hub can start machines, and the Binder's runs now.
  app.get('/api/cloud', act(async (request) => ({ backends: backends?.list(sp(request).id) ?? [], runs: sp(request).cloud?.list() ?? [] })))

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
    return { run: { id: run.id, job: run.job, title: run.title, until: run.until }, agent: { id: agent.id, name: agent.name }, binder: space.id, clones, ...(model ? { model } : {}) }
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

  // A machine done, with its job done or not, and why.
  app.post('/api/cloud/run/end', async (request, reply) => {
    const found = await runOf(request)
    if (!found) return reply.code(401).send(unknown)
    const body = (request.body ?? {}) as { failed?: unknown; why?: unknown }
    await found.cloud.finished(found.run.id, body.failed === true, typeof body.why === 'string' && body.why.trim() ? body.why.trim().slice(0, 300) : undefined)
    return reply.code(204).send()
  })
}
