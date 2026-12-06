import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Heard, Outcome } from '../../../shared/listen.ts'
import { heardMost } from '../../../shared/listen.ts'
import { Refused } from '../hub.ts'
import { unescape, wordsOf } from './feeds.ts'
import { sources, type Checked, type Knock, type Opened, type Reply, type Source, type Visit } from './sources.ts'

// Microsoft Teams: what's said to an outgoing webhook, which a team's owner makes in Teams (the team's Manage team, Apps,
// Create an outgoing webhook) with the listener's address as where it posts. Each time someone mentions the webhook in a
// channel of that team, Teams posts the message to the address, signed with the security token it showed when the
// webhook was made.
//
// - Only told: Teams can't be asked, so a hub Teams can't reach doesn't hear it.
// - Only mentions: Teams posts nothing else to a webhook.
// - A post not signed with the token is answered as if the address weren't there.
//
// Teams shows the answer under the message, and wants it within five seconds: what was heard is taken first, and the
// answer says in a few plain words what became of it. A reply in a thread joins the note its thread started.

/** How far from now a post's own time may be: Teams posts as the message is sent. */
const stalerThanMs = 60 * 60_000

/** The most of a message's markup that's read: far more than Teams lets anyone write in one. */
const mostMarkup = heardMost * 5

/** What the hub says when the token isn't one: Teams shows it once, so a lost one means a new webhook. */
const notToken = 'The security token isn’t as Teams writes one (letters, digits, + and /, often ending in =): paste all of it, or make the webhook again for a new one.'

/** The security token as the bytes Teams signs with: only when it's base64, as Teams writes it. */
export function tokenBytes(token: string | undefined) {
  const clean = token?.trim() ?? ''
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.replace(/=+$/, '').length % 4 === 1) return undefined
  const bytes = Buffer.from(clean, 'base64')
  return bytes.length ? bytes : undefined
}

/** Whether Teams signed a post with this token: `Authorization: HMAC <base64>`, of the body. Compared without saying how much was right. */
export function teamsSigned(token: string | undefined, knock: Pick<Knock, 'raw' | 'headers'>) {
  const key = tokenBytes(token)
  const given = /^HMAC\s+(\S+)$/i.exec((knock.headers.authorization ?? '').trim())?.[1]
  if (!key || !given) return false
  const made = createHmac('sha256', key).update(knock.raw).digest('base64')
  const [a, b] = [createHash('sha256').update(given).digest(), createHash('sha256').update(made).digest()]
  return timingSafeEqual(a, b)
}

// Each pattern looks only so far from where it starts, and never past a < into the next tag: what's in a message is
// anyone's in the team, and nothing in it may make the hub read it to its end again and again.
/** A mention, as Teams marks one: `<at>Name</at>` in a message's text, a span marked as a mention in its HTML. */
const atMention = /<at\b[^<>]{0,300}>([\s\S]{0,500}?)<\/at\s*>/gi
const spanMention = /<span\b[^<>]{0,300}?\bitemtype=["']?http:\/\/schema\.skype\.com\/Mention["']?[^<>]{0,300}>([\s\S]{0,500}?)<\/span\s*>/gi
/** A link to the web, with the words it shows. */
const webLink = /<a\b[^<>]{0,300}?\bhref=["'](https?:\/\/[^"'<>\s]{1,2000})["'][^<>]{0,1000}>([\s\S]{0,1000}?)<\/a\s*>/gi

/**
 * What someone said in Teams, as words: the webhook's own mention (how it was called) dropped, anyone else mentioned as
 * @Name, a link's address kept beside its words, and the rest of the markup taken out. The webhook's mention is the one
 * with its name when Teams says it (`own`), and the first one when it doesn't.
 */
export function teamsWords(html: string, own?: string) {
  let dropped = false
  const marked = html.slice(0, mostMarkup)
    .replace(spanMention, '<at>$1</at>')
    .replace(atMention, (_all, inner: string) => {
      const name = unescape(inner.replace(/<[^>]*>/g, '')).trim()
      if (!dropped && (own === undefined || name === own)) {
        dropped = true
        return ' '
      }
      return `@${name}`
    })
    .replace(webLink, (_all, href: string, label: string) => {
      const shown = label.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      return shown && unescape(shown) !== unescape(href) ? `${shown} (${href})` : href
    })
  // Teams' text is always markup: read as such, so what someone typed as &lt; stays a <.
  return wordsOf(`<div>${marked}</div>`)
}

/** An Activity, as Teams posts one to a webhook: only what the hub reads of it. Any of it may be missing or other than said. */
export interface TeamsActivity {
  type?: string
  id?: string
  timestamp?: string
  text?: string
  from?: { id?: string; name?: string; aadObjectId?: string }
  conversation?: { id?: string }
  channelData?: { teamsChannelId?: string; teamsTeamId?: string; channel?: { id?: string; name?: string }; team?: { id?: string; name?: string } }
  attachments?: { contentType?: string; content?: unknown }[]
  /** The webhook the post was sent to, and what's mentioned in it: the mention of the recipient is the webhook's own. */
  recipient?: { id?: string; name?: string }
  entities?: { type?: string; mentioned?: { id?: string; name?: string } }[]
}

/** The webhook's own name as the message mentions it, when Teams says which mention that is. */
function ownName(activity: TeamsActivity) {
  const me = words(activity.recipient?.id, 300)
  const mention = me && Array.isArray(activity.entities) ? activity.entities.find((one) => one?.type === 'mention' && one.mentioned?.id === me) : undefined
  return words(mention?.mentioned?.name, 200) ?? words(activity.recipient?.name, 200)
}

const words = (value: unknown, most: number) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, most) : undefined)

/**
 * What one post from Teams says was heard: the message, or nothing (no words but the mention). Named by its
 * conversation and its id; its thread is the conversation, which for a reply holds its first message's id, so replies
 * join the note the first one made.
 */
export function heardInTeams(activity: TeamsActivity, raw?: Buffer): Heard[] {
  if (!activity || typeof activity !== 'object' || activity.type !== 'message') return []
  const own = ownName(activity)
  const said = teamsWords(words(activity.text, mostMarkup) ?? '', own)
  // The message's HTML may hold more of it than its text does.
  const html = Array.isArray(activity.attachments) ? activity.attachments.find((one) => one?.contentType === 'text/html' && typeof one.content === 'string') : undefined
  const full = html ? teamsWords(html.content as string, own) : ''
  const text = full.length > said.length ? full : said
  if (!text) return []
  const id = words(activity.id, 200)
  const conversation = words(activity.conversation?.id, 500)
  const sourceId = id ? (conversation ? `${conversation}:${id}` : id) : raw ? `teams:${createHash('sha256').update(raw).digest('hex').slice(0, 32)}` : undefined
  if (!sourceId) return []
  const at = Date.parse(words(activity.timestamp, 60) ?? '')
  const name = words(activity.from?.name, 200)
  const who = words(activity.from?.aadObjectId, 200) ?? words(activity.from?.id, 200)
  const place = words(activity.channelData?.channel?.name, 200) ?? 'Microsoft Teams'
  // A link to the message in Teams, only from ids that read as Teams' own; a reply's says which message it answers.
  const channel = words(activity.channelData?.teamsChannelId, 300) ?? conversation?.split(';')[0]
  const root = /;messageid=(\d{1,20})$/.exec(conversation ?? '')?.[1]
  const url = channel && /^19:[\w.-]+@thread\.[a-z0-9]+$/i.test(channel) && id && /^\d{1,20}$/.test(id) ? `https://teams.microsoft.com/l/message/${encodeURIComponent(channel)}/${id}${root && root !== id ? `?parentMessageId=${root}` : ''}` : undefined
  return [{
    sourceId,
    ...(conversation ? { thread: conversation } : {}),
    ...(Number.isFinite(at) ? { at: new Date(at).toISOString() } : {}),
    ...(name || who ? { sender: { ...(name ? { name } : {}), ...(who ? { address: `teams:${who}` } : {}) } } : {}),
    place,
    text,
    ...(url ? { url } : {}),
  }]
}

/** What Teams shows under the message: what became of it, in a few plain words, always as an Activity Teams can read. */
export function teamsAnswer(outcomes: Outcome[], folder: string, heard = true): Reply {
  const row = outcomes[0]
  const text = !heard ? 'There’s nothing to file: write something with the mention.'
    : !row ? 'Already heard.'
    : row.did === 'noted' ? `Filed under ${folder} in Binders.`
    : row.did === 'added' ? 'Added to the note of its thread.'
    : row.did === 'would-note' ? 'Heard. It’s in Watch, so nothing was filed.'
    : row.line
  return { status: 200, type: 'application/json; charset=utf-8', body: JSON.stringify({ type: 'message', text }) }
}

const teamsSource: Source = {
  async door(knock: Knock, visit: Visit): Promise<Opened> {
    const token = visit.keys.securityToken
    if (!token) return { refused: true, why: 'Teams is posting, but the hub doesn’t have the webhook’s security token yet.' }
    if (!tokenBytes(token)) return { refused: true, why: notToken }
    if (!teamsSigned(token, knock)) return { refused: true, why: 'A post to its address wasn’t signed with the webhook’s security token: paste the token Teams showed when the webhook was made, or make the webhook again for a new one.' }
    // Read only once it's known to be Teams'.
    let activity: TeamsActivity
    try {
      activity = JSON.parse(knock.raw.toString('utf8')) as TeamsActivity
    } catch {
      return { refused: true }
    }
    if (!activity || typeof activity !== 'object' || activity.type !== 'message') return { heard: [], now: { status: 200, type: 'application/json; charset=utf-8', body: '{}' } }
    // Teams signs the body but not when it was sent: a post whose own time is far from now is one sent again later.
    const sent = Date.parse(words(activity.timestamp, 60) ?? '')
    if (Number.isFinite(sent) && Math.abs(visit.now() - sent) > stalerThanMs) return { refused: true, why: 'A post signed with the webhook’s token was more than an hour old: one sent again later, or this hub’s clock is wrong.' }
    const heard = heardInTeams(activity, knock.raw)
    // Which team it is, said on the listener the first time a post names it.
    const team = words(activity.channelData?.team?.name, 100)?.replace(/\s+/g, ' ')
    if (team && visit.listener.account !== `${team} on Teams`) await visit.inbox.say(visit.listener.id, { account: `${team} on Teams` }).catch(() => undefined)
    return { heard, after: (outcomes) => teamsAnswer(outcomes, (visit.inbox.listener(visit.listener.id) ?? visit.listener).folder, heard.length > 0) }
  },

  async check(visit: Visit): Promise<Checked> {
    const token = visit.keys.securityToken
    if (!token) throw new Refused('Add the security token Teams showed when the webhook was made.')
    if (!tokenBytes(token)) throw new Refused(notToken)
    // Teams has nothing to ask: the token is tried by the posts themselves. What a post said the team is stays.
    return { ...(visit.listener.account ? { account: visit.listener.account } : {}), note: 'Teams’ posts are checked with this token as they come: mention the webhook in a channel to try it.' }
  },
}

sources.teams = teamsSource
