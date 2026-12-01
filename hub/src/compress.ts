import { promisify } from 'node:util'
import { brotliCompress, constants, gzip } from 'node:zlib'
import type { FastifyInstance } from 'fastify'

// Answers compressed, for a client that takes it: a Binder's state is tens of megabytes of JSON, which takes most of a
// minute over a slow link and comes to a tenth of that compressed. Brotli where the client takes it (every browser
// does), gzip otherwise, at a level quick enough that compressing costs far less than it saves. Only JSON and text that
// the hub has whole: files go as their own compressed copies (routes/web.ts), and what streams (a live feed, a model's
// answer) goes as it comes.

const brotli = promisify(brotliCompress)
const gzipped = promisify(gzip)

/** Answers shorter than this go as they are: compressing them saves less than it costs. */
export const compressAtLeast = 1024

/** What's worth compressing: JSON, and text that isn't a stream of events. */
const compressible = /^(application\/([\w.-]+\+)?json|text\/(?!event-stream))/i

/** How an answer is compressed for a client that sent this Accept-Encoding: brotli, else gzip, else not at all. */
export function encodingFor(accept: string | string[] | undefined): 'br' | 'gzip' | undefined {
  const taken = new Map<string, number>()
  for (const part of (Array.isArray(accept) ? accept.join(',') : accept ?? '').split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';')
    if (!name) continue
    const q = params.map((p) => /^\s*q=([\d.]+)\s*$/.exec(p)?.[1]).find((v) => v !== undefined)
    taken.set(name, q === undefined ? 1 : Number(q))
  }
  const takes = (name: string) => (taken.get(name) ?? (taken.has('*') ? taken.get('*')! : 0)) > 0
  return takes('br') ? 'br' : takes('gzip') ? 'gzip' : undefined
}

/** A Vary header with Accept-Encoding in it, keeping what it named already. */
const varying = (vary: unknown) => {
  const names = String(vary ?? '').split(',').map((v) => v.trim()).filter(Boolean)
  return names.some((v) => v === '*' || v.toLowerCase() === 'accept-encoding') ? names.join(', ') : [...names, 'Accept-Encoding'].join(', ')
}

export function compressAnswers(app: FastifyInstance) {
  app.addHook('onSend', async (request, reply, payload) => {
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload
    if (request.method === 'HEAD' || reply.statusCode === 204 || reply.statusCode === 304 || reply.getHeader('content-encoding')) return payload
    if (!compressible.test(String(reply.getHeader('content-type') ?? ''))) return payload
    // What a cache in between keeps of it depends on what the client takes, compressed or not.
    reply.header('vary', varying(reply.getHeader('vary')))
    const body = typeof payload === 'string' ? Buffer.from(payload) : payload
    if (body.length < compressAtLeast) return payload
    const encoding = encodingFor(request.headers['accept-encoding'])
    if (!encoding) return payload
    const packed = encoding === 'br'
      ? await brotli(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 4, [constants.BROTLI_PARAM_SIZE_HINT]: body.length, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT } })
      : await gzipped(body, { level: 6 })
    reply.header('content-encoding', encoding)
    reply.removeHeader('content-length')
    return packed
  })
}
