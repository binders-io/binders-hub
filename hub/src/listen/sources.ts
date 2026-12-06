import type { Heard, Listener, ListenerKind, Outcome } from '../../../shared/listen.ts'
import type { Inbox, Keys } from './inbox.ts'

// A source: one service a listener can hear, in the service's own words. Each kind that isn't the hub's own (an address
// to post to, a feed, GitHub) has one, and says what it can do:
//
// - door: the service posts to the address the hub gave out. The source checks the post came from the service, with the
//   service's own signature, and says what was heard in it, and what to answer.
// - look: the hub reads the service every so often, from where it last got to: for a hub nothing can reach.
// - open: the hub keeps a line open to the service, which says what happens as it happens: also for a hub nothing can
//   reach, and quicker than looking.
// - check: the hub tries the listener's keys and says what they reach ("Acme on Slack"), or why they don't.
//
// Words a service sends are words from outside: a source only reads them, and the inbox decides what comes of them.

/** A post to a listener's address, as a source reads it. */
export interface Knock {
  /** The body as it was sent: a signature is of these bytes. */
  raw: Buffer
  /** Its content type, without parameters, lower-cased. */
  type: string
  /** Its headers, lower-cased: only the ones that are one value. */
  headers: Record<string, string | undefined>
  /** What's after the ? in its address. */
  query: Record<string, string>
  /** The address it was posted to as the hub gave it out: some services sign it with the body. */
  address: string
}

/** What the hub answers a service with. */
export interface Reply {
  status: number
  type?: string
  body?: string
}

export type Opened =
  /** It isn't from the service: answered as if the address weren't there, with `why` said on the listener when there is one. */
  | { refused: true; why?: string }
  | {
    heard: Heard[]
    /** Answered at once, and what was heard is taken afterwards: for a service that wants an answer sooner than taking can promise. */
    now?: Reply
    /** Answered once what was heard has been taken, from what became of it. */
    after?: (outcomes: Outcome[]) => Reply
  }

/** What a source has to work with for one listener. */
export interface Visit {
  listener: Listener
  keys: Keys
  /** `admits` checks the secret the hub made, for a source that's let in with one (mail forwarded by a mail service). */
  inbox: Pick<Inbox, 'say' | 'listener' | 'admits'>
  now: () => number
  /** The address the hub gives out for a told listener, when it's checked: a source can see whether the service posts there. */
  address?: string
}

/** What a check found: what the keys reach, in words, and the service's own web address for it. */
export interface Checked {
  account?: string
  site?: string
  /** Something a person should know though it works: "Add the bot token to see names." */
  note?: string
}

/** A line kept open to a service, until it's closed. */
export interface Line {
  close(): void
}

export interface Source {
  door?(knock: Knock, visit: Visit): Promise<Opened>
  /** Throws a Refused, in the hub's words, when the keys don't work. */
  check?(visit: Visit): Promise<Checked>
  /** What's new since `cursor`, oldest first, and the cursor after it. With no cursor, only where to start: nothing is heard. */
  look?(visit: Visit, cursor: string | undefined): Promise<{ heard: Heard[]; cursor: string }>
  /** Keeps a line open, handing what it hears to `hear`, and saying on the listener why it can't when it can't. */
  open?(visit: Visit, hear: (heard: Heard[]) => Promise<unknown>, say: (failing?: string) => void): Line
}

/** Each kind's source, filled in by the sources themselves. */
export const sources: Partial<Record<ListenerKind, Source>> = {}

/** How long a service has to answer the hub. */
export const answerWithinMs = 15_000

export interface Called<T> {
  status: number
  body: T
}

/**
 * Calls a service's API at a fixed address of its own (never one a person typed, so no check of where it points is
 * needed): JSON back, or the words it sent when they aren't JSON. Fails in words a person can read.
 */
export async function callService<T = unknown>(address: string, init: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {}): Promise<Called<T>> {
  const host = new URL(address).hostname
  let response: Response
  try {
    response = await fetch(address, { method: init.method ?? 'GET', headers: { 'user-agent': 'Binders-hub', ...init.headers }, body: init.body, redirect: 'error', signal: AbortSignal.timeout(init.timeoutMs ?? answerWithinMs) })
  } catch (err) {
    const name = (err as Error)?.name
    throw new Error(name === 'TimeoutError' ? `${host} didn’t answer within ${Math.round((init.timeoutMs ?? answerWithinMs) / 1000)} seconds.` : `Couldn’t reach ${host}.`)
  }
  const text = await response.text()
  let body: unknown = text
  try {
    body = text ? JSON.parse(text) : undefined
  } catch {
    // Not JSON: the words are what it said.
  }
  return { status: response.status, body: body as T }
}

/** A header's value, when it was sent once. */
export const headerOf = (headers: Record<string, string | string[] | undefined>, name: string) => {
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}
