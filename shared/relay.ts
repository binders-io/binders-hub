// The relay (docs/DESIGN.md, Cloud runs): a machine the hub reaches, but that can't reach the hub (a hub on a private
// network, and a machine in a cloud or behind a firewall), still talks to the hub as any machine does. Everything on it
// that would call the hub (the runner, its tools, the brain link) calls a proxy on the machine instead, and the proxy
// carries each request, and each WebSocket, to the hub over one channel the hub opened to it. The hub answers each as
// if it had come to it directly. These are that channel's frames, the same over both of its ways: a WebSocket, or an
// exchange of POSTs for a cloud whose way in passes only plain requests.

/** One HTTP request or WebSocket through the relay, by the id the machine gave it. */
export type RelayFrame =
  /** An HTTP request's head, from the machine: its body follows in `body` frames, then `end`. */
  | { t: 'req'; id: string; method: string; path: string; headers: Record<string, string> }
  /** Part of a body, either way: a request's from the machine, a response's from the hub. Base64. */
  | { t: 'body'; id: string; data: string }
  | { t: 'end'; id: string }
  /** The response's head, from the hub. */
  | { t: 'res'; id: string; status: number; headers: Record<string, string | string[]> }
  /** Either side gave up on it: the request, or the response, stops here. */
  | { t: 'abort'; id: string; why?: string }
  /** A WebSocket the machine opens to the hub. */
  | { t: 'ws'; id: string; path: string; headers: Record<string, string>; protocols?: string[] }
  /** The hub's end of it is open. */
  | { t: 'wsopen'; id: string; protocol?: string }
  /** A message on it, either way: text as it is, binary in base64. */
  | { t: 'msg'; id: string; data: string; binary?: boolean }
  | { t: 'close'; id: string; code?: number; reason?: string }

/** The header a relay's channel is opened with: the key the hub and the machine share for this one run. */
export const relayKeyHeader = 'x-binders-relay'

/** The largest part of a body one frame carries. */
export const relayChunk = 256 * 1024

/** While this much is waiting to go out on the channel, a body isn't read further. */
export const relayBacklog = 4 * 1024 * 1024

/** Headers that are a connection's own, not the request's: never carried across. */
const hopByHop = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'sec-websocket-key', 'sec-websocket-version', 'sec-websocket-extensions', 'sec-websocket-accept', 'sec-websocket-protocol'])

/** A request's or response's headers as the relay carries them: lower-cased, without a connection's own. */
export function relayHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (value === undefined || hopByHop.has(key)) continue
    out[key] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

/** A response's headers, keeping those that come more than once (set-cookie) as they came. */
export function relayResponseHeaders(headers: Record<string, string | string[] | undefined>): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase()
    if (value === undefined || hopByHop.has(key)) continue
    out[key] = value
  }
  return out
}

/** Whether something read off a channel is a frame. */
export function isRelayFrame(value: unknown): value is RelayFrame {
  if (!value || typeof value !== 'object') return false
  const frame = value as { t?: unknown; id?: unknown }
  return typeof frame.t === 'string' && typeof frame.id === 'string' && frame.id.length > 0 && frame.id.length <= 64
}
