import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Heard, Listener } from '../../../shared/listen.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import { callService, sources, type Checked, type Knock, type Line, type Opened, type Source, type Visit } from './sources.ts'

// Slack: what's said in the channels a Slack app of the hub's has been added to, and in messages to it. Each hub makes
// its own app, from a manifest the hub writes (`slackManifest`), so nothing goes through anyone else's server.
//
// - Told: Slack posts each event to the listener's address (Events API), signed with the app's signing secret. A post
//   older than five minutes, or not signed with it, is answered as if the address weren't there. Before the secret is
//   set, the only thing answered is Slack's own check that the address is there (`url_verification`).
// - Asked: the hub keeps a line open to Slack (Socket Mode) with the app-level token, for a hub nothing can reach.
//
// The bot token, when it's set, lets the hub say who said something and where, and link to it. Each message is one
// thing heard, named by its workspace, channel and time; a reply in a thread joins the note its thread started.

const api = 'https://slack.com/api'
/** How old a signed post may be: Slack's own rule, so a post can't be sent again later. */
const freshForSeconds = 5 * 60
/** The kinds of message that are someone saying something: the rest (edits, joins, topics) aren't heard. */
const said = new Set([undefined, 'file_share', 'thread_broadcast', 'me_message', 'bot_message'])

/** The app a hub makes on Slack, as a manifest Slack can create it from: told (an address) or asked (Socket Mode). */
export function slackManifest(listener: Pick<Listener, 'name' | 'hearing'>, address: string | undefined, hubName = 'Binders') {
  const asked = listener.hearing === 'asked'
  return {
    display_information: { name: hubName.slice(0, 35), description: 'Brings what’s said here into Binders.', background_color: '#1a1a2e' },
    features: { bot_user: { display_name: hubName.slice(0, 80), always_online: true }, app_home: { messages_tab_enabled: true, messages_tab_read_only_enabled: false } },
    oauth_config: { scopes: { bot: ['app_mentions:read', 'channels:history', 'groups:history', 'im:history', 'mpim:history', 'channels:read', 'groups:read', 'users:read'] } },
    settings: {
      event_subscriptions: { ...(asked || !address ? {} : { request_url: address }), bot_events: ['app_mention', 'message.channels', 'message.groups', 'message.im', 'message.mpim'] },
      org_deploy_enabled: false,
      socket_mode_enabled: asked,
      token_rotation_enabled: false,
    },
  }
}

/** Whether Slack signed a post with this secret, within the last five minutes. Compared without saying how much was right. */
export function slackSigned(secret: string, knock: Pick<Knock, 'raw' | 'headers'>, nowMs = Date.now()) {
  const at = Number(knock.headers['x-slack-request-timestamp'])
  const given = knock.headers['x-slack-signature'] ?? ''
  if (!Number.isFinite(at) || Math.abs(nowMs / 1000 - at) > freshForSeconds || !given.startsWith('v0=')) return false
  const made = `v0=${createHmac('sha256', secret).update(`v0:${at}:`).update(knock.raw).digest('hex')}`
  const [a, b] = [createHash('sha256').update(given).digest(), createHash('sha256').update(made).digest()]
  return timingSafeEqual(a, b)
}

interface SlackAnswer {
  ok?: boolean
  error?: string
  [key: string]: unknown
}

/** Calls Slack's API with a token. Its answer, or why it couldn't be had. */
async function slack(method: string, token: string, fields: Record<string, string> = {}): Promise<SlackAnswer> {
  const got = await callService<SlackAnswer>(`${api}/${method}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString(), timeoutMs: 8000 })
  if (!got.body || typeof got.body !== 'object') throw new Error(`Slack answered ${got.status}.`)
  return got.body
}

/** Slack's reasons, in the hub's words. */
function slackWhy(error: string | undefined, which: string) {
  if (error === 'invalid_auth' || error === 'not_authed' || error === 'token_revoked' || error === 'account_inactive') return `Slack doesn’t take the ${which}: copy it again from the app’s settings.`
  if (error === 'not_allowed_token_type') return `That isn’t a ${which}: check which token went where.`
  if (error === 'missing_scope') return `The app is missing a permission: reinstall it from its settings page so it has them all.`
  return `Slack said ${error ?? 'no'} to the ${which}.`
}

// Names, remembered a while ---------------------------------------------------------------------------------------

const rememberMs = 60 * 60_000
const remembered = new Map<string, { name: string; until: number }>()

/** Who a Slack user is, or what a channel is called, through the bot token: asked once an hour at most, and never waited on long. */
async function nameOf(kind: 'user' | 'channel', id: string, token: string | undefined, now: number) {
  if (!token || !/^[A-Z0-9]{2,30}$/.test(id)) return undefined
  const key = `${createHash('sha256').update(token).digest('hex').slice(0, 12)}:${kind}:${id}`
  const known = remembered.get(key)
  if (known && known.until > now) return known.name || undefined
  let name = ''
  try {
    if (kind === 'user') {
      const found = await slack('users.info', token, { user: id })
      const user = found.user as { real_name?: string; name?: string; profile?: { display_name?: string; real_name?: string } } | undefined
      name = user?.profile?.real_name || user?.real_name || user?.profile?.display_name || user?.name || ''
    } else {
      const found = await slack('conversations.info', token, { channel: id })
      const channel = found.channel as { name?: string; is_im?: boolean } | undefined
      name = channel?.is_im ? 'a direct message' : channel?.name ? `#${channel.name}` : ''
    }
  } catch {
    // Unknown for now: the id stands in for the name.
  }
  if (remembered.size > 5000) remembered.clear()
  remembered.set(key, { name, until: now + rememberMs })
  return name || undefined
}

/** Slack's markup as words: people, channels and links as they read, and its escapes undone. */
export async function slackWords(text: string, name: (kind: 'user' | 'channel', id: string) => Promise<string | undefined>) {
  const marks = [...text.matchAll(/<([^<>]+)>/g)]
  const instead = new Map<string, string>()
  for (const [all, inner] of marks) {
    if (instead.has(all)) continue
    const [target, label] = inner.split('|', 2)
    let words = label ?? target
    if (target.startsWith('@')) words = `@${label ?? (await name('user', target.slice(1))) ?? target.slice(1)}`
    else if (target.startsWith('#')) words = label ? `#${label}` : (await name('channel', target.slice(1))) ?? '#channel'
    else if (target.startsWith('!subteam^')) words = label ?? '@team'
    else if (target.startsWith('!')) words = `@${target.slice(1).split('^')[0]}`
    else if (/^mailto:/i.test(target)) words = label ?? target.slice(7)
    else if (/^https?:\/\//i.test(target)) words = label && label !== target ? `${label} (${target})` : target
    instead.set(all, words)
  }
  return text.replace(/<([^<>]+)>/g, (all) => instead.get(all) ?? all).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
}

interface SlackEvent {
  type?: string
  subtype?: string
  channel?: string
  channel_type?: string
  user?: string
  bot_id?: string
  username?: string
  text?: string
  ts?: string
  thread_ts?: string
  files?: { name?: string; title?: string; permalink?: string }[]
  bot_profile?: { name?: string }
}

/**
 * What one event from Slack says was heard: one message, or nothing (an edit, a join, a mention already heard as a
 * message, a message when the listener only takes mentions).
 */
export async function heardInSlack(body: { team_id?: string; event?: SlackEvent; event_id?: string }, listener: Pick<Listener, 'takes' | 'site'>, token: string | undefined, now = Date.now()): Promise<Heard[]> {
  const event = body.event
  if (!event || typeof event !== 'object' || !event.channel || !event.ts) return []
  const direct = event.channel_type === 'im'
  if (event.type === 'app_mention') {
    // In a channel the app is in, a mention comes as a message too: that one is heard when the listener takes everything.
    if (listener.takes !== 'mentions') return []
  } else if (event.type === 'message') {
    if (!said.has(event.subtype)) return []
    if (listener.takes === 'mentions' && !direct) return []
  } else return []
  const name = (kind: 'user' | 'channel', id: string) => nameOf(kind, id, token, now)
  const bot = !!event.bot_id || event.subtype === 'bot_message'
  const who = event.user ? (await name('user', event.user)) ?? event.user : event.bot_profile?.name ?? event.username ?? 'A bot'
  const words = await slackWords(typeof event.text === 'string' ? event.text : '', name)
  const files = (event.files ?? []).flatMap((file) => {
    const title = (file.title || file.name || 'a file').replace(/\s+/g, ' ').slice(0, 120)
    return [file.permalink && /^https:\/\//.test(file.permalink) ? `Attached: ${title} (${file.permalink})` : `Attached: ${title}`]
  })
  const text = [words.trim(), ...files].filter(Boolean).join('\n\n')
  if (!text) return []
  const place = direct ? 'a direct message' : await name('channel', event.channel)
  const stamp = event.ts.replace('.', '')
  const site = listener.site?.replace(/\/$/, '')
  const url = site ? `${site}/archives/${event.channel}/p${stamp}${event.thread_ts && event.thread_ts !== event.ts ? `?thread_ts=${event.thread_ts}&cid=${event.channel}` : ''}` : undefined
  const at = Number(event.ts)
  return [{
    sourceId: `${body.team_id ?? 'slack'}:${event.channel}:${event.ts}`,
    thread: `${event.channel}:${event.thread_ts ?? event.ts}`,
    ...(Number.isFinite(at) ? { at: new Date(at * 1000).toISOString() } : {}),
    sender: { name: who, ...(event.user ? { address: `slack:${event.user}` } : {}), ...(bot ? { bot: true } : {}) },
    ...(place ? { place } : {}),
    text,
    ...(url ? { url } : {}),
  }]
}

const slackSource: Source = {
  async door(knock: Knock, visit: Visit): Promise<Opened> {
    let body: { type?: string; challenge?: string; team_id?: string; event?: SlackEvent; event_id?: string }
    try {
      body = JSON.parse(knock.raw.toString('utf8')) as typeof body
    } catch {
      return { refused: true }
    }
    const secret = visit.keys.signingSecret
    if (!secret) {
      // Before its secret is set, Slack may still check the address is there: that, and nothing else, is answered.
      if (body?.type === 'url_verification' && typeof body.challenge === 'string') return { heard: [], now: { status: 200, type: 'text/plain', body: body.challenge.slice(0, 200) } }
      return { refused: true, why: 'Slack is posting, but the hub doesn’t have the app’s signing secret yet.' }
    }
    if (!slackSigned(secret, knock, visit.now())) return { refused: true, why: 'A post to its address wasn’t signed with the app’s signing secret, or was too old: check the signing secret.' }
    if (body?.type === 'url_verification' && typeof body.challenge === 'string') return { heard: [], now: { status: 200, type: 'text/plain', body: body.challenge.slice(0, 200) } }
    if (body?.type !== 'event_callback') return { heard: [], now: { status: 200 } }
    // Slack wants an answer within three seconds, and finding names can take longer: answered first, taken after.
    return { heard: await heardInSlack(body, visit.listener, visit.keys.botToken, visit.now()), now: { status: 200 } }
  },

  async check(visit: Visit): Promise<Checked> {
    const { botToken, appToken, signingSecret } = visit.keys
    const asked = visit.listener.hearing === 'asked'
    if (asked && !appToken) throw new Refused('Add the app-level token (it starts xapp-): the hub opens its line to Slack with it.')
    if (!asked && !signingSecret) throw new Refused('Add the signing secret from the app’s Basic Information page.')
    if (asked) {
      const opened = await slack('apps.connections.open', appToken!).catch((err: Error) => ({ ok: false, error: err.message }) as SlackAnswer)
      if (!opened.ok) throw new Refused(slackWhy(opened.error, 'app-level token'))
    }
    if (!botToken) return { note: asked ? 'The line to Slack opens. Add the bot token (it starts xoxb-) so notes say who said what, and where.' : 'Slack’s posts are checked with the signing secret as they come. Add the bot token (it starts xoxb-) so notes say who said what, and where.' }
    const me = await slack('auth.test', botToken).catch((err: Error) => ({ ok: false, error: err.message }) as SlackAnswer)
    if (!me.ok) throw new Refused(slackWhy(me.error, 'bot token'))
    const team = typeof me.team === 'string' ? me.team : 'a workspace'
    const site = typeof me.url === 'string' && /^https:\/\/[a-z0-9-]+\.(enterprise\.)?slack\.com\/?$/i.test(me.url) ? me.url.replace(/\/$/, '') : undefined
    return { account: `${team} on Slack`, ...(site ? { site } : {}) }
  },

  open(visit: Visit, hear: (heard: Heard[]) => Promise<unknown>, say: (failing?: string) => void): Line {
    let socket: WebSocket | undefined
    let closed = false
    let tries = 0
    let timer: NodeJS.Timeout | undefined
    const again = (why?: string) => {
      if (closed) return
      if (why) say(why)
      // Soon at first, then less and less often: a token Slack refuses is tried again every few minutes, not every second.
      const wait = [1000, 5000, 30_000, 120_000, 300_000][Math.min(tries++, 4)]
      timer = setTimeout(() => void connect(), wait)
      timer.unref?.()
    }
    const connect = async () => {
      if (closed) return
      const token = visit.keys.appToken
      if (!token) return say('Add the app-level token (it starts xapp-): the hub opens its line to Slack with it.')
      let opened: SlackAnswer
      try {
        opened = await slack('apps.connections.open', token)
      } catch (err) {
        return again((err as Error).message)
      }
      if (!opened.ok || typeof opened.url !== 'string' || !/^wss:\/\/[^\s]+$/.test(opened.url)) return again(slackWhy(opened.error, 'app-level token'))
      if (closed) return
      const line = new WebSocket(opened.url)
      socket = line
      line.addEventListener('message', (message) => {
        let envelope: { envelope_id?: string; type?: string; payload?: { team_id?: string; event?: SlackEvent; event_id?: string; type?: string } }
        try {
          envelope = JSON.parse(String(message.data)) as typeof envelope
        } catch {
          return
        }
        // Each envelope is said back at once, as Slack asks, or it sends it again.
        if (envelope.envelope_id) line.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
        if (envelope.type === 'hello') {
          tries = 0
          say()
        } else if (envelope.type === 'disconnect') line.close()
        else if (envelope.type === 'events_api' && envelope.payload?.type === 'event_callback') {
          void heardInSlack(envelope.payload, visit.inbox.listener(visit.listener.id) ?? visit.listener, visit.keys.botToken, visit.now())
            .then((heard) => (heard.length ? hear(heard) : undefined))
            .catch((err: unknown) => log.warn({ listener: visit.listener.id, why: err instanceof Error ? err.message : String(err) }, 'What Slack said couldn’t be heard'))
        }
      })
      line.addEventListener('close', () => {
        if (socket === line) socket = undefined
        again()
      })
      line.addEventListener('error', () => undefined)
    }
    void connect()
    return {
      close() {
        closed = true
        clearTimeout(timer)
        socket?.close()
      },
    }
  },
}

sources.slack = slackSource

/** For tests: forgets the names it has found. */
export const forgetSlackNames = () => remembered.clear()

