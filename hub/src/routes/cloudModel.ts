import { Readable } from 'node:stream'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Space } from '../spaces.ts'
import type { Agent } from '../../../shared/work.ts'
import type { Context } from './context.ts'

// Models through the hub, for a cloud run's machine (docs/DESIGN.md, Cloud runs). Its agent tool is pointed at the hub,
// with the run's token as its key: Claude Code at /api/cloud/model/anthropic (Anthropic's Messages API), OpenCode at
// /api/cloud/model/openai/v1 (OpenAI's). The hub asks the model the agent was given, with the key it keeps sealed, or a
// model server on one of your machines through that machine's link (mlx-serve on a Mac Studio, say), and sends back
// what it says as it says it. No model key is on the machine, and the run's token reaches nothing past its run.

type Protocol = 'anthropic' | 'openai'
const anthropicApi = 'https://api.anthropic.com'
/** What a tool's request carries that the model needs too. */
const passedOn = ['anthropic-version', 'anthropic-beta', 'accept']
/** What the model's answer carries that the tool reads. */
const passedBack = ['content-type', 'request-id', 'x-request-id', 'retry-after', 'anthropic-ratelimit-requests-remaining', 'anthropic-ratelimit-tokens-remaining']
/** The most one request carries: a long conversation, with pictures. */
const bodyLimit = 64 * 1024 * 1024

export async function cloudModelRoutes(app: FastifyInstance, context: Context) {
  const { spaces, auth, brainMachines, inference, brainSettings } = context

  /** The run a key is for, while it's on, with its Binder and agent. Claude Code sends it as a bearer token or x-api-key. */
  const runOf = async (request: FastifyRequest) => {
    const header = request.headers['x-api-key'] ?? /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const token = Array.isArray(header) ? header[0] : header
    const known = await auth.agentFor(token)
    if (!known?.run || !known.space) return undefined
    const space = await spaces.start(known.space)
    const agent = space?.hub.state.agents.find((a) => a.id === known.id && !a.revoked)
    if (!space?.cloud?.run(known.run.id) || !agent) return undefined
    return { space, agent }
  }

  /** An error as each protocol's tools read one. */
  const fail = (reply: FastifyReply, protocol: Protocol, status: number, message: string) => reply.code(status).send(protocol === 'anthropic'
    ? { type: 'error', error: { type: status === 401 ? 'authentication_error' : status >= 500 ? 'api_error' : 'invalid_request_error', message } }
    : { error: { message, type: status === 401 ? 'invalid_api_key' : 'invalid_request_error' } })

  /**
   * The agent's model from the hub's catalogue for a protocol (its small one for a tool's small jobs), with its key and
   * how it's reached, or why it can't be. Until the hub translates, a tool reaches a model that speaks its own API.
   */
  const fromCatalogue = (space: Space, agent: Agent, protocol: Protocol, small: boolean) => {
    const id = (small && agent.smallModel) || agent.model!
    if (!inference) return 'This hub keeps no catalogue of models.'
    const found = inference.resolve(id, space.id)
    if (typeof found === 'string') return `${agent.name}’s model: ${found}`
    if (brainSettings?.get().localOnly && !found.model.local) return `Local AI only is on, and ${agent.name}’s model, ${found.model.name}, runs outside the hub’s own network.`
    const speaks = found.api === 'anthropic' ? 'anthropic' : 'openai'
    if (speaks !== protocol) return protocol === 'anthropic'
      ? `${agent.name}’s model, ${found.model.name}, speaks OpenAI’s API, which Claude Code doesn’t: give it a Claude model, or have it run OpenCode or Binders’ own agent.`
      : `${agent.name}’s model, ${found.model.name}, is asked in Anthropic’s API, which its tool doesn’t speak: give it one that speaks OpenAI’s.`
    let reach: typeof fetch = fetch
    if (found.machine) {
      if (!brainMachines?.get(found.machine)) return `The machine ${agent.name}’s model is on isn’t on this hub any more.`
      reach = brainMachines.fetchVia(found.machine)
    }
    const base = protocol === 'anthropic' ? (found.baseURL ?? anthropicApi).replace(/\/+$/, '').replace(/\/v1$/, '') : found.baseURL!.replace(/\/+$/, '')
    return { model: found.model.name, key: found.apiKey, base, reach }
  }

  /** Where the agent's model is for a protocol, with its key and how it's reached, or why it can't be. */
  const modelFor = async (space: Space, agent: Agent, protocol: Protocol, small = false) => {
    if (agent.model) return fromCatalogue(space, agent, protocol, small)
    const endpoint = agent.endpoint
    if (!endpoint || endpoint.kind === 'brain') return `${agent.name}’s cloud runs ask the model it was given, and it has none of its own: give it one on its card (Claude by Anthropic’s API, or a server that speaks OpenAI’s).`
    if (protocol === 'anthropic' && endpoint.kind !== 'anthropic') return `${agent.name}’s model speaks OpenAI’s API, which Claude Code doesn’t: give it a Claude model, or have it run OpenCode or Binders’ own agent.`
    if (protocol === 'openai' && endpoint.kind !== 'openai') return `${agent.name}’s model is Claude, by Anthropic’s API: Claude Code speaks it, and OpenCode needs a server that speaks OpenAI’s.`
    if (protocol === 'openai' && !endpoint.baseUrl) return `${agent.name}’s model has no address.`
    const base = protocol === 'anthropic' ? (endpoint.baseUrl ?? anthropicApi).replace(/\/+$/, '').replace(/\/v1$/, '') : endpoint.baseUrl!.replace(/\/+$/, '')
    let reach: typeof fetch = fetch
    if (endpoint.machine) {
      if (!brainMachines?.get(endpoint.machine)) return `The machine ${agent.name}’s model is on isn’t on this hub any more.`
      reach = brainMachines.fetchVia(endpoint.machine)
    }
    return { model: endpoint.model, key: await space.endpoints?.keyFor(agent.id), base, reach }
  }

  /** One request to the agent's model, passed on as asked, and its answer passed back as it comes. */
  const forward = (protocol: Protocol, path: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await runOf(request)
    if (!found) return fail(reply, protocol, 401, 'This hub has no run on for that key.')
    const body0 = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? (request.body as Record<string, unknown>) : {}
    // A tool's small jobs (Claude Code's Haiku, or the small model named), on the agent's small model when it has one.
    const named = typeof body0.model === 'string' ? body0.model : ''
    const small = !!found.agent.smallModel && (named === found.agent.smallModel || /haiku|small|mini\b/i.test(named))
    const to = await modelFor(found.space, found.agent, protocol, small)
    if (typeof to === 'string') return fail(reply, protocol, 422, to)
    const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? { ...(request.body as Record<string, unknown>) } : {}
    // The run's agent was given one model: it's the one asked, whatever the tool named.
    if (to.model && 'model' in body) body.model = to.model
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    for (const name of passedOn) {
      const value = request.headers[name]
      if (typeof value === 'string') headers[name] = value
    }
    if (protocol === 'anthropic') {
      headers['anthropic-version'] ??= '2023-06-01'
      if (to.key) headers['x-api-key'] = to.key
    } else if (to.key) headers.authorization = `Bearer ${to.key}`
    let answer: Response
    try {
      answer = await to.reach(`${to.base}${path}`, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20 * 60_000) })
    } catch (error) {
      return fail(reply, protocol, 502, `${found.agent.name}’s model wasn’t reached: ${error instanceof Error ? error.message : String(error)}`)
    }
    reply.code(answer.status)
    for (const name of passedBack) {
      const value = answer.headers.get(name)
      if (value) reply.header(name, value)
    }
    if (!answer.body) return reply.send()
    return reply.send(Readable.fromWeb(answer.body as never))
  }

  /** The one model the agent has, for a tool that asks which there are (Claude Code's and the runner's check first). */
  const models = (protocol: Protocol) => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await runOf(request)
    if (!found) return fail(reply, protocol, 401, 'This hub has no run on for that key.')
    const id = found.agent.model ? found.agent.model.slice(found.agent.model.indexOf('/') + 1) : found.agent.endpoint?.model ?? 'default'
    return protocol === 'anthropic'
      ? { data: [{ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: id, last_id: id }
      : { object: 'list', data: [{ id, object: 'model', owned_by: 'binders' }] }
  }

  app.get('/api/cloud/model/anthropic/v1/models', models('anthropic'))
  app.post('/api/cloud/model/anthropic/v1/messages', { bodyLimit }, forward('anthropic', '/v1/messages'))
  app.post('/api/cloud/model/anthropic/v1/messages/count_tokens', { bodyLimit }, forward('anthropic', '/v1/messages/count_tokens'))
  app.get('/api/cloud/model/openai/v1/models', models('openai'))
  app.post('/api/cloud/model/openai/v1/chat/completions', { bodyLimit }, forward('openai', '/chat/completions'))
  app.post('/api/cloud/model/openai/v1/responses', { bodyLimit }, forward('openai', '/responses'))
}
