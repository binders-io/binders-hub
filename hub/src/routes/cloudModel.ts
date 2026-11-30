import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Space } from '../spaces.ts'
import type { Agent } from '../../../shared/work.ts'
import type { CatalogueModel } from '../../../shared/inference.ts'
import { splitModelId } from '../../../shared/inference.ts'
import { ModelUsage } from '../inference/usage.ts'
import { anthropicToChat, chatToAnthropic, estimateTokens } from '../inference/translate/requests.ts'
import { AnthropicToChatStream, ChatToAnthropicStream, anthropicToChatCompletion, chatToAnthropicMessage, translatedError } from '../inference/translate/answers.ts'
import { log } from '../logger.ts'
import type { Context } from './context.ts'

// Models through the hub, for every agent anywhere (docs/DESIGN.md, Inference providers): its tool is pointed at the
// hub, with a key that reaches models and nothing else, and the hub asks the model it names (any in the catalogue the
// agent's Binder may use), else the agent's own, with the key the hub keeps sealed; or a model server on one of your
// machines through that machine's link. What the model says goes back as it says it. No model key is ever on the
// agent's machine. Claude Code at /api/model/anthropic (Anthropic's Messages API), OpenCode and Codex at
// /api/model/openai/v1 (OpenAI's chat and Responses APIs); /api/cloud/model is the same, for runners before 0.24.
//
// Keys: a cloud run's (bnr_, while its run is on), an agent's own (bnd_), or a model key made from it (bnm_, a day).

type Protocol = 'anthropic' | 'openai'
const anthropicApi = 'https://api.anthropic.com'
/** What a tool's request carries that the model needs too. */
const passedOn = ['anthropic-version', 'anthropic-beta', 'accept']
/** What the model's answer carries that the tool reads. */
const passedBack = ['content-type', 'request-id', 'x-request-id', 'retry-after', 'anthropic-ratelimit-requests-remaining', 'anthropic-ratelimit-tokens-remaining']
/** The most one request carries: a long conversation, with pictures. */
const bodyLimit = 64 * 1024 * 1024
/** The most requests one agent has at the hub's models at once. */
const mostAtOnce = 16
/** How long a model may say nothing before the hub gives up on it. */
const idleMs = 5 * 60_000
/** How often a quiet stream is told the hub is still there, so a proxy in between doesn't close it. */
const keepAliveMs = 15_000

/** A model as the hub reaches it for a request: its name there, its key, its address, and how it's reached. */
interface Target {
  /** The API it's asked in: the tool's, or the other one, which the hub translates to and from. */
  api: Protocol
  maxOutput?: number
  model?: string
  /** Its catalogue id, for what it used: none for an endpoint given on the agent's card. */
  id?: string
  key?: string
  base: string
  reach: typeof fetch
}

export async function cloudModelRoutes(app: FastifyInstance, context: Context) {
  const { spaces, auth, brainMachines, inference, brainSettings } = context
  const usage = new ModelUsage(spaces.kv)
  const inFlight = new Map<string, number>()

  /**
   * The agent a key is for, with its Binder, while the key is good: a run's while its run is on, an agent's own, or a
   * model key while it lasts. Claude Code sends it as a bearer token or x-api-key.
   */
  const agentOf = async (request: FastifyRequest) => {
    const header = request.headers['x-api-key'] ?? /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const token = Array.isArray(header) ? header[0] : header
    const known = token?.startsWith('bnm_') ? await auth.modelTokenFor(token) : await auth.agentFor(token)
    if (!known?.space) return undefined
    const space = await spaces.start(known.space)
    const agent = space?.hub.state.agents.find((a) => a.id === known.id && !a.revoked)
    if (!space || !agent) return undefined
    const run = 'run' in known ? known.run : undefined
    if (run && !space.cloud?.run(run.id)) return undefined
    return { space, agent }
  }

  /** An error as each protocol's tools read one. */
  const fail = (reply: FastifyReply, protocol: Protocol, status: number, message: string) => reply.code(status).send(protocol === 'anthropic'
    ? { type: 'error', error: { type: status === 401 ? 'authentication_error' : status === 429 ? 'rate_limit_error' : status >= 500 ? 'api_error' : 'invalid_request_error', message } }
    : { error: { message, type: status === 401 ? 'invalid_api_key' : status === 429 ? 'rate_limit_exceeded' : 'invalid_request_error' } })

  /** The catalogue's chat models the agent's Binder may use, within Local AI only. */
  const usable = (space: Space): CatalogueModel[] => {
    if (!inference) return []
    const localOnly = !!brainSettings?.get().localOnly
    return inference.list({ admin: false, binder: space.id }).models.filter((m) => m.jobs.includes('chat') && !m.hidden && (!localOnly || m.local))
  }

  /** A catalogue model as the hub reaches it for a protocol, or why it can't be. */
  const reachOf = (space: Space, agent: Agent, id: string, protocol: Protocol): Target | string => {
    if (!inference) return 'This hub keeps no catalogue of models.'
    const found = inference.resolve(id, space.id)
    if (typeof found === 'string') return `${agent.name}’s model: ${found}`
    if (brainSettings?.get().localOnly && !found.model.local) return `Local AI only is on, and ${found.model.name} runs outside the hub’s own network.`
    const speaks: Protocol = found.api === 'anthropic' ? 'anthropic' : 'openai'
    // OpenAI's Responses API isn't one the hub translates to yet.
    if (protocol === 'anthropic' && found.api === 'openai-responses') return `${found.model.name} is asked in OpenAI’s Responses API, which the hub doesn’t translate Claude Code’s requests to yet: name one that speaks Anthropic’s API or OpenAI’s chat API.`
    let reach: typeof fetch = fetch
    if (found.machine) {
      if (!brainMachines?.get(found.machine)) return `The machine ${found.model.name} is on isn’t on this hub any more.`
      reach = brainMachines.fetchVia(found.machine)
    }
    const base = speaks === 'anthropic' ? (found.baseURL ?? anthropicApi).replace(/\/+$/, '').replace(/\/v1$/, '') : found.baseURL!.replace(/\/+$/, '')
    return { api: speaks, ...(found.model.maxOutput ? { maxOutput: found.model.maxOutput } : {}), model: found.model.name, id, key: found.apiKey, base, reach }
  }

  /**
   * Which model a request gets: the catalogue model it names by id, else the one model of that name the Binder may use,
   * else the agent's small one for a tool's small jobs (Claude Code's Haiku), else the agent's own, else the endpoint on
   * its card. A tool's subagents name models of their own; the hub honours any it has.
   */
  const targetFor = async (space: Space, agent: Agent, protocol: Protocol, named: string): Promise<Target | string> => {
    const models = usable(space)
    if (named && splitModelId(named) && models.some((m) => m.id === named)) return reachOf(space, agent, named, protocol)
    // By name: one that speaks the tool's API first, else the one of that name the hub translates for.
    const byName = models.filter((m) => m.name === named)
    const speaking = byName.filter((m) => (m.api === 'anthropic') === (protocol === 'anthropic'))
    const one = speaking.length === 1 ? speaking[0] : byName.length === 1 ? byName[0] : undefined
    if (named && one) return reachOf(space, agent, one.id, protocol)
    const small = !!agent.smallModel && /haiku|small|mini\b/i.test(named)
    if (small) return reachOf(space, agent, agent.smallModel!, protocol)
    if (agent.model) return reachOf(space, agent, agent.model, protocol)
    const endpoint = agent.endpoint
    if (!endpoint || endpoint.kind === 'brain') return `${agent.name} has no model from the hub: give it one on its card (Its model → From the hub), or name one the hub has.`
    const speaks: Protocol = endpoint.kind === 'anthropic' ? 'anthropic' : 'openai'
    if (speaks === 'openai' && !endpoint.baseUrl) return `${agent.name}’s model has no address.`
    const base = speaks === 'anthropic' ? (endpoint.baseUrl ?? anthropicApi).replace(/\/+$/, '').replace(/\/v1$/, '') : endpoint.baseUrl!.replace(/\/+$/, '')
    let reach: typeof fetch = fetch
    if (endpoint.machine) {
      if (!brainMachines?.get(endpoint.machine)) return `The machine ${agent.name}’s model is on isn’t on this hub any more.`
      reach = brainMachines.fetchVia(endpoint.machine)
    }
    return { api: speaks, model: endpoint.model, key: await space.endpoints?.keyFor(agent.id), base, reach }
  }

  /**
   * One request to the model, passed on as asked, and its answer passed back as it comes: a quiet stream told the hub is
   * there every 15 seconds, given up after five quiet minutes, and the model's request stopped when the tool goes. What
   * it used is counted for the agent, by model and day.
   */
  const forward = (protocol: Protocol, path: string) => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await agentOf(request)
    if (!found) return fail(reply, protocol, 401, 'This hub has no agent, or no run on, for that key.')
    const body = request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? { ...(request.body as Record<string, unknown>) } : {}
    const named = typeof body.model === 'string' ? body.model : ''
    const to = await targetFor(found.space, found.agent, protocol, named)
    if (typeof to === 'string') return fail(reply, protocol, 422, to)
    // A model in the other API: the hub translates the request and its answer (inference/translate).
    const translating = to.api !== protocol
    if (translating && path === '/responses') return fail(reply, protocol, 422, `${to.model ?? 'That model'} is asked in Anthropic’s API, and the hub doesn’t translate OpenAI’s Responses API to it yet: use the chat API, or a model that speaks OpenAI’s.`)
    // Counting a request's tokens, for a model with no such call: a guess, as Claude Code only uses it to plan.
    if (translating && path === '/v1/messages/count_tokens') return reply.send({ input_tokens: estimateTokens(body) })
    const busy = inFlight.get(found.agent.id) ?? 0
    if (busy >= mostAtOnce) return fail(reply, protocol, 429, `${found.agent.name} has ${mostAtOnce} requests at the hub’s models already: wait for one to finish.`)
    const asked = named || to.model || 'model'
    let upstreamPath = path
    let sent: Record<string, unknown> = body
    const streamed = body.stream === true
    if (translating) {
      upstreamPath = to.api === 'openai' ? '/chat/completions' : '/v1/messages'
      sent = to.api === 'openai' ? anthropicToChat(body, to.model ?? asked, { maxOutput: to.maxOutput }) : chatToAnthropic(body, to.model ?? asked, { maxOutput: to.maxOutput })
    } else {
      if (to.model && 'model' in body) body.model = to.model
      // OpenAI's chat API says what a streamed answer used only when asked.
      if (protocol === 'openai' && path === '/chat/completions' && streamed) body.stream_options = { ...(body.stream_options as object | undefined), include_usage: true }
    }
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    for (const name of passedOn) {
      const value = request.headers[name]
      // Anthropic's own headers go only to Anthropic's API, and only as the tool sent them.
      if (typeof value === 'string' && (!translating || name === 'accept')) headers[name] = value
    }
    if (to.api === 'anthropic') {
      headers['anthropic-version'] ??= '2023-06-01'
      if (to.key) headers['x-api-key'] = to.key
    } else if (to.key) headers.authorization = `Bearer ${to.key}`

    inFlight.set(found.agent.id, busy + 1)
    const stop = new AbortController()
    let idle: ReturnType<typeof setTimeout> | undefined
    const quiet = () => {
      clearTimeout(idle)
      idle = setTimeout(() => stop.abort(new Error('the model said nothing for five minutes')), idleMs)
    }
    // The tool gone: the model's request stops too, rather than run on for no one.
    const gone = () => {
      if (!reply.raw.writableEnded) stop.abort(new Error('the tool went away'))
    }
    reply.raw.once('close', gone)
    let released = false
    const release = () => {
      if (released) return
      released = true
      clearTimeout(idle)
      reply.raw.off('close', gone)
      inFlight.set(found.agent.id, Math.max(0, (inFlight.get(found.agent.id) ?? 1) - 1))
    }
    quiet()
    let answer: Response
    try {
      answer = await to.reach(`${to.base}${upstreamPath}`, { method: 'POST', headers, body: JSON.stringify(sent), signal: stop.signal })
    } catch (error) {
      release()
      return fail(reply, protocol, 502, `${found.agent.name}’s model wasn’t reached: ${error instanceof Error ? error.message : String(error)}`)
    }
    const out: Record<string, string> = {}
    for (const name of passedBack) {
      const value = answer.headers.get(name)
      if (value) out[name] = value
    }
    const counted = usage.counter(found.space.id, found.agent.id, to.id ?? to.model ?? 'its own')
    if (translating) return translateAnswer(reply, protocol, answer, { model: asked, streamed, includeUsage: !!(body.stream_options as { include_usage?: unknown } | undefined)?.include_usage, counted, quiet, release, agent: found.agent.id })
    if (!answer.body) {
      release()
      return reply.code(answer.status).headers(out).send()
    }
    // Passed on as it comes, by hand: so a quiet stream can be told the hub is there between its events.
    reply.hijack()
    reply.raw.writeHead(answer.status, out)
    const stream = (out['content-type'] ?? '').includes('event-stream')
    let atEventEnd = true
    const alive = stream ? setInterval(() => {
      if (atEventEnd && !reply.raw.writableEnded) reply.raw.write(': the hub is waiting for the model\n\n')
    }, keepAliveMs) : undefined
    const reader = answer.body.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        quiet()
        counted.saw(value)
        atEventEnd = value.length >= 2 && value[value.length - 1] === 10 && value[value.length - 2] === 10
        if (!reply.raw.write(value)) await new Promise<void>((resolve) => reply.raw.once('drain', () => resolve()))
      }
    } catch (error) {
      log.info({ agent: found.agent.id, why: error instanceof Error ? error.message : String(error) }, 'A model’s answer through the hub stopped early')
    } finally {
      clearInterval(alive)
      release()
      reply.raw.end()
      if (answer.ok) void counted.done().catch(() => undefined)
    }
  }

  /**
   * A translated answer passed back in the tool's API: an error with its status kept and said as the tool's API says it,
   * a whole answer made over, or a stream made over as it comes (a quiet one told the hub is there, as any is).
   */
  const translateAnswer = async (reply: FastifyReply, protocol: Protocol, answer: Response, o: { model: string; streamed: boolean; includeUsage: boolean; counted: ReturnType<ModelUsage['counter']>; quiet: () => void; release: () => void; agent: string }) => {
    if (!answer.ok || !answer.body) {
      const text = await answer.text().catch(() => '')
      o.release()
      return reply.code(answer.ok ? 502 : answer.status).send(translatedError(protocol, answer.ok ? 502 : answer.status, text))
    }
    const eventStream = (answer.headers.get('content-type') ?? '').includes('event-stream')
    if (!eventStream) {
      const text = await answer.text()
      o.counted.saw(new TextEncoder().encode(text))
      o.release()
      void o.counted.done().catch(() => undefined)
      let whole: unknown
      try {
        whole = JSON.parse(text)
      } catch {
        return reply.code(502).send(translatedError(protocol, 502, `The model’s answer wasn’t JSON: ${text.slice(0, 200)}`))
      }
      return reply.send(protocol === 'anthropic' ? chatToAnthropicMessage(whole as Record<string, unknown>, o.model) : anthropicToChatCompletion(whole as Record<string, unknown>, o.model))
    }
    const translator = protocol === 'anthropic' ? new ChatToAnthropicStream(o.model) : new AnthropicToChatStream(o.model, { includeUsage: o.includeUsage })
    reply.hijack()
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
    let atEventEnd = true
    const alive = setInterval(() => {
      if (atEventEnd && !reply.raw.writableEnded) reply.raw.write(': the hub is waiting for the model\n\n')
    }, keepAliveMs)
    const decoder = new TextDecoder()
    const write = async (text: string) => {
      if (!text) return
      atEventEnd = text.endsWith('\n\n')
      if (!reply.raw.write(text)) await new Promise<void>((resolve) => reply.raw.once('drain', () => resolve()))
    }
    const reader = answer.body.getReader()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        o.quiet()
        o.counted.saw(value)
        await write(translator.feed(decoder.decode(value, { stream: true })))
      }
      await write(translator.feed(decoder.decode()) + translator.end())
    } catch (error) {
      log.info({ agent: o.agent, why: error instanceof Error ? error.message : String(error) }, 'A model’s translated answer through the hub stopped early')
    } finally {
      clearInterval(alive)
      o.release()
      reply.raw.end()
      void o.counted.done().catch(() => undefined)
    }
  }

  /**
   * The models a tool may name: the agent's own first (its name, as its tool is told it), then every one the Binder may
   * use that speaks the tool's API, by id. A tool asks before it starts (Claude Code's check, and the runner's).
   */
  const models = (protocol: Protocol) => async (request: FastifyRequest, reply: FastifyReply) => {
    const found = await agentOf(request)
    if (!found) return fail(reply, protocol, 401, 'This hub has no agent, or no run on, for that key.')
    const own = found.agent.model ? found.agent.model.slice(found.agent.model.indexOf('/') + 1) : found.agent.endpoint?.model
    // Every chat model the Binder may use: the hub translates for those in the other API (but OpenAI's Responses API for Claude Code).
    const ids = [...new Set([...(own ? [own] : []), ...usable(found.space).filter((m) => !(protocol === 'anthropic' && m.api === 'openai-responses')).map((m) => m.id)])]
    if (!ids.length) ids.push('default')
    return protocol === 'anthropic'
      ? { data: ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '2026-01-01T00:00:00Z' })), has_more: false, first_id: ids[0], last_id: ids.at(-1) }
      : { object: 'list', data: ids.map((id) => ({ id, object: 'model', owned_by: 'binders' })) }
  }

  /**
   * A model key for an agent's tools, made with the agent's own token: what its runner gives the tools it starts, in
   * place of the token itself, which reaches everything the agent may do.
   */
  app.post('/api/model/token', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (request, reply) => {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const known = token?.startsWith('bnd_') ? await auth.agentFor(token) : undefined
    const space = known?.space ? await spaces.start(known.space) : undefined
    const agent = space?.hub.state.agents.find((a) => a.id === known!.id && !a.revoked)
    if (!known?.space || !agent) return reply.code(401).send({ error: 'Only an agent’s own token makes a model key.' })
    const made = await auth.issueModelToken(agent.id, known.space)
    return { ...made, anthropic: '/api/model/anthropic', openai: '/api/model/openai/v1' }
  })

  for (const prefix of ['/api/model', '/api/cloud/model']) {
    app.get(`${prefix}/anthropic/v1/models`, models('anthropic'))
    app.post(`${prefix}/anthropic/v1/messages`, { bodyLimit }, forward('anthropic', '/v1/messages'))
    app.post(`${prefix}/anthropic/v1/messages/count_tokens`, { bodyLimit }, forward('anthropic', '/v1/messages/count_tokens'))
    app.get(`${prefix}/openai/v1/models`, models('openai'))
    app.post(`${prefix}/openai/v1/chat/completions`, { bodyLimit }, forward('openai', '/chat/completions'))
    app.post(`${prefix}/openai/v1/responses`, { bodyLimit }, forward('openai', '/responses'))
  }
}
