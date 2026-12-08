import http from 'node:http'
import https from 'node:https'
import { Readable } from 'node:stream'

/**
 * fetch for a step of a model, made with node:http (so for Node: the hub and the runner, not the web app). Node's fetch
 * gives up on a server that hasn't begun its answer in 5 minutes, or paused in it for 5, which a long reply asked whole
 * (and the hub, which answers a runner when the step is done) can take on a busy server: three runs of a benchmark ended
 * so, after half an hour of work. Here a request's own signal is its only time limit. Enough of fetch for what a step
 * sends: an address, a method, headers and a body as text.
 */
export const patientFetch = ((input: string | URL, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
  const url = new URL(String(input))
  const headers = Object.fromEntries(new Headers(init.headers).entries())
  const request = (url.protocol === 'https:' ? https : http).request(url, { method: init.method ?? 'GET', headers, ...(init.signal ? { signal: init.signal } : {}) }, (answer) => {
    const status = answer.statusCode ?? 502
    const plain = new Headers()
    for (const [name, value] of Object.entries(answer.headers)) for (const one of [value].flat()) if (one !== undefined) plain.append(name, one)
    // An answer that may have no body (204 and the like) is given none: Response refuses one.
    const body = [101, 204, 205, 304].includes(status) ? null : (Readable.toWeb(answer) as ReadableStream<Uint8Array>)
    if (!body) answer.resume()
    resolve(new Response(body, { status, statusText: answer.statusMessage ?? '', headers: plain }))
  })
  request.on('error', reject)
  request.end(typeof init.body === 'string' || init.body instanceof Uint8Array ? init.body : undefined)
})) as typeof fetch
