import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { Heard } from '../../../shared/listen.ts'
import { Refused } from '../hub.ts'
import type { Keys } from './inbox.ts'
import { callService, sources, type Called, type Checked, type Knock, type Opened, type Source, type Visit } from './sources.ts'

// Text messages, through Twilio: SMS, MMS and WhatsApp to a number of the account's. The account SID and auth token are
// the listener's keys; the hub never changes anything in the account.
//
// - Told: Twilio posts each message to the listener's address (the number's messaging webhook), signed with the auth
//   token. A post not signed with it, or from another account, is answered as if the address weren't there. The hub
//   answers with nothing to send back: it never replies to a text.
// - Asked: the hub reads the texts sent to the number (SMS and MMS) from Twilio's API every so often, for a hub nothing
//   can reach. WhatsApp is only heard told.
//
// Each text is one thing heard, named by its Twilio SID; what one person sends to one number joins one note while
// nobody has worked on it. Pictures and files are said as links to Twilio: the hub never fetches them.

const api = 'https://api.twilio.com/2010-04-01'
/** An account SID: AC and 32 letters and numbers. It goes in the API's addresses, so nothing else is let in. */
const sidShape = /^AC[0-9a-f]{32}$/i
/** What Twilio is answered with: nothing to send back. */
const nothingToSay = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>'
/** The most pictures and files Twilio puts on one message. */
const mediaMost = 10
/** The most pages of messages one look reads: past it, the oldest are left. */
const pagesMost = 10

/** A number as people write it: +1 555 010 0123 in North America, the rest as Twilio writes them. */
export function readableNumber(number: string) {
  const bare = number.replace(/^[a-z]+:/i, '')
  const american = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(bare)
  return american ? `+1 ${american[1]} ${american[2]} ${american[3]}` : bare
}

/**
 * The address as Twilio may have signed it: as given, and with or without the port its scheme has anyway, as Twilio's
 * own libraries check it.
 */
function signedAddresses(address: string) {
  const parts = /^(https?):\/\/([^/?#]+)(.*)$/i.exec(address)
  if (!parts) return [address]
  const [, scheme, host, rest] = parts
  const port = scheme.toLowerCase() === 'https' ? '443' : '80'
  const other = host.endsWith(`:${port}`) ? host.slice(0, -port.length - 1) : /:\d+$/.test(host) ? undefined : `${host}:${port}`
  return other ? [address, `${scheme}://${other}${rest}`] : [address]
}

/**
 * Whether Twilio signed a post with this auth token: of its address, then each field's name and value, in the order of
 * their names. Compared without saying how much was right.
 */
export function twilioSigned(authToken: string, knock: Pick<Knock, 'raw' | 'headers' | 'address'>) {
  const given = knock.headers['x-twilio-signature'] ?? ''
  if (!given) return false
  const fields = [...new URLSearchParams(knock.raw.toString('utf8'))].sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
  const words = fields.map(([name, value]) => `${name}${value}`).join('')
  const hashed = (text: string) => createHash('sha256').update(text).digest()
  return signedAddresses(knock.address).some((address) => timingSafeEqual(hashed(given), hashed(createHmac('sha1', authToken).update(`${address}${words}`).digest('base64'))))
}

/** One text, as Twilio says it in a post or its API. */
interface Text {
  sid: string
  from: string
  to: string
  body: string
  /** WhatsApp: the name the sender gave. */
  profileName?: string
  media: { type?: string; url?: string }[]
  at?: string
}

/** What one text is heard as: its words, and a line for each picture or file, linked and never fetched. */
export function heardInText(text: Text): Heard[] {
  const attached = text.media.slice(0, mediaMost).map(({ type, url }) => {
    const kind = type && /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type.toLowerCase() : 'a file'
    return url && /^https:\/\/[^\s<>"']+$/.test(url) ? `Attached: ${kind} (${url.slice(0, 2000)})` : `Attached: ${kind}`
  })
  const words = [text.body.trim(), ...attached].filter(Boolean).join('\n\n')
  // A post with no words and nothing attached (a status Twilio sends about a text going out) is nothing heard.
  if (!text.sid || !words) return []
  const name = text.profileName?.trim() || readableNumber(text.from)
  return [{
    sourceId: text.sid,
    ...(text.from && text.to ? { thread: `${text.from}|${text.to}` } : {}),
    ...(text.at ? { at: text.at } : {}),
    ...(text.from ? { sender: { name, address: text.from } } : {}),
    ...(text.from.toLowerCase().startsWith('whatsapp:') ? { place: 'WhatsApp' } : text.to ? { place: readableNumber(text.to) } : {}),
    text: words,
  }]
}

/** A post from Twilio, as a text. */
export function textInPost(fields: URLSearchParams): Text {
  const field = (name: string) => fields.get(name) ?? ''
  const count = Math.min(Math.max(Number.parseInt(field('NumMedia'), 10) || 0, 0), mediaMost)
  const media = Array.from({ length: count }, (_, n) => ({ type: field(`MediaContentType${n}`) || undefined, url: field(`MediaUrl${n}`) || undefined }))
  return { sid: field('MessageSid') || field('SmsSid'), from: field('From'), to: field('To'), body: field('Body'), ...(field('ProfileName') ? { profileName: field('ProfileName') } : {}), media }
}

// Twilio's API ----------------------------------------------------------------------------------------------------

interface TwilioError {
  code?: number
  message?: string
}

const notASid = 'That isn’t an account SID: it starts AC, and it’s on the Twilio console’s front page.'

/** Calls Twilio's API as the account, at an address of Twilio's: its answer, or why not, in the hub's words. */
async function twilio<T>(keys: Keys, address: string): Promise<T> {
  const { accountSid, authToken } = keys
  let got: Called<T & TwilioError>
  try {
    got = await callService<T & TwilioError>(address, { headers: { authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`, accept: 'application/json' }, timeoutMs: 10_000 })
  } catch (err) {
    throw new Refused((err as Error).message)
  }
  if (got.status === 401 || got.status === 403) throw new Refused('Twilio doesn’t take the account SID and auth token: copy them again from the Twilio console.')
  if (got.status === 429) throw new Refused('Twilio says the hub is asking too often: it tries again in a while.')
  if (got.status < 200 || got.status >= 300 || !got.body || typeof got.body !== 'object') {
    const code = got.body && typeof got.body === 'object' && typeof got.body.code === 'number' ? ` (error ${got.body.code})` : ''
    throw new Refused(`Twilio answered ${got.status}${code}.`)
  }
  return got.body
}

/** The account's keys, there and of the right shape, and where its API is. */
function accountOf(keys: Keys) {
  if (!keys.accountSid || !keys.authToken) throw new Refused('Add the account SID and auth token from the Twilio console.')
  if (!sidShape.test(keys.accountSid)) throw new Refused(notASid)
  return { sid: keys.accountSid, at: `${api}/Accounts/${keys.accountSid}` }
}

interface TwilioMessage {
  sid?: string
  direction?: string
  from?: string
  to?: string
  body?: string
  num_media?: string
  date_created?: string
  date_sent?: string
}

interface MessagePage {
  messages?: TwilioMessage[]
  next_page_uri?: string | null
}

interface IncomingNumber {
  phone_number?: string
  sms_url?: string | null
}

/** Where a look got to: the newest text's time, and the texts heard at that time, since Twilio's times are to the second. */
interface Mark {
  at: string
  sids: string[]
}

const markOf = (cursor: string): Mark | undefined => {
  try {
    const mark = JSON.parse(cursor) as Mark
    return typeof mark?.at === 'string' && !Number.isNaN(Date.parse(mark.at)) && Array.isArray(mark.sids) ? mark : undefined
  } catch {
    return undefined
  }
}

/** The pictures and files on a text the API has: what they are, and their links. Said as a count when Twilio won't say. */
async function mediaOf(keys: Keys, at: string, message: TwilioMessage): Promise<Text['media']> {
  const count = Math.min(Number.parseInt(message.num_media ?? '', 10) || 0, mediaMost)
  if (!count || !message.sid) return []
  try {
    const found = await twilio<{ media_list?: { content_type?: string; uri?: string }[] }>(keys, `${at}/Messages/${encodeURIComponent(message.sid)}/Media.json`)
    const listed = (found.media_list ?? []).filter((one) => typeof one.uri === 'string' && one.uri.startsWith('/2010-04-01/'))
    if (listed.length) return listed.map((one) => ({ type: one.content_type, url: `https://api.twilio.com${one.uri!.replace(/\.json$/, '')}` }))
  } catch {
    // Said without links.
  }
  return Array.from({ length: count }, () => ({}))
}

const smsSource: Source = {
  async door(knock: Knock, visit: Visit): Promise<Opened> {
    if (knock.type !== 'application/x-www-form-urlencoded') return { refused: true }
    const token = visit.keys.authToken
    if (!token) return { refused: true, why: 'Twilio is posting, but the hub doesn’t have the account’s auth token yet.' }
    if (!twilioSigned(token, knock)) return { refused: true, why: 'A post to its address wasn’t signed with the account’s auth token: check the auth token, and that the number’s messaging webhook is exactly the listener’s address.' }
    const fields = new URLSearchParams(knock.raw.toString('utf8'))
    const account = fields.get('AccountSid')
    if (visit.keys.accountSid && account !== visit.keys.accountSid) return { refused: true, why: 'Twilio posted a text for another account than the account SID says: check the account SID, or which account the number is in.' }
    return { heard: heardInText(textInPost(fields)), after: () => ({ status: 200, type: 'text/xml', body: nothingToSay }) }
  },

  async look(visit: Visit, cursor: string | undefined) {
    const account = accountOf(visit.keys)
    const number = visit.listener.number
    if (!number) throw new Refused('Give the Twilio number the hub reads, starting with + and the country code.')
    const mark = cursor ? markOf(cursor) : undefined
    const query = new URLSearchParams({ To: number, PageSize: '50' })
    // Only the days since it last got to: Twilio says the newest first.
    if (mark) query.set('DateSent>', mark.at.slice(0, 10))
    const newer = (message: TwilioMessage) => {
      if (!mark) return false
      const [at, was] = [Date.parse(message.date_created ?? ''), Date.parse(mark.at)]
      return at > was || (at === was && !mark.sids.includes(message.sid ?? ''))
    }
    const found: TwilioMessage[] = []
    let address: string | undefined = `${account.at}/Messages.json?${query}`
    for (let page = 0; address && page < pagesMost; page++) {
      const got: MessagePage = await twilio<MessagePage>(visit.keys, address)
      const messages = (got.messages ?? []).filter((m) => typeof m.sid === 'string' && !Number.isNaN(Date.parse(m.date_created ?? '')))
      found.push(...messages)
      // The first look only says where it starts; a later one reads on while every text on the page is new.
      const next: string | null | undefined = got.next_page_uri
      address = mark && messages.length && messages.every(newer) && typeof next === 'string' && next.startsWith(`/2010-04-01/Accounts/${account.sid}/Messages.json?`) ? `https://api.twilio.com${next}` : undefined
    }
    const inbound = found.filter((m) => m.direction === 'inbound')
    // Where it gets to: the newest text it saw, and the others at that second.
    const times = inbound.map((m) => Date.parse(m.date_created!))
    const newest = times.length ? Math.max(...times) : undefined
    const keep = (sids: string[], at: number) => JSON.stringify({ at: new Date(at).toISOString(), sids } satisfies Mark)
    if (!mark) return { heard: [], cursor: newest === undefined ? keep([], visit.now()) : keep(inbound.filter((m) => Date.parse(m.date_created!) === newest).map((m) => m.sid!), newest) }
    const fresh = inbound.filter(newer).sort((a, b) => Date.parse(a.date_created!) - Date.parse(b.date_created!))
    const heard: Heard[] = []
    for (const message of fresh) {
      const media = await mediaOf(visit.keys, account.at, message)
      heard.push(...heardInText({ sid: message.sid!, from: message.from ?? '', to: message.to ?? '', body: message.body ?? '', media, at: new Date(Date.parse(message.date_created!)).toISOString() }))
    }
    const was = Date.parse(mark.at)
    const at = Math.max(was, newest ?? was)
    const atThatSecond = fresh.filter((m) => Date.parse(m.date_created!) === at).map((m) => m.sid!)
    return { heard, cursor: keep(at === was ? [...new Set([...mark.sids, ...atThatSecond])] : atThatSecond, at) }
  },

  async check(visit: Visit): Promise<Checked> {
    const account = accountOf(visit.keys)
    const me = await twilio<{ friendly_name?: string; status?: string }>(visit.keys, `${account.at}.json`)
    if (me.status === 'suspended' || me.status === 'closed') throw new Refused(`That Twilio account is ${me.status}.`)
    const named = `${me.friendly_name?.trim() || 'An account'} on Twilio`
    if (visit.listener.hearing === 'asked') {
      const number = visit.listener.number
      if (!number) throw new Refused('Give the Twilio number the hub reads, starting with + and the country code.')
      const found = await twilio<{ incoming_phone_numbers?: IncomingNumber[] }>(visit.keys, `${account.at}/IncomingPhoneNumbers.json?${new URLSearchParams({ PhoneNumber: number })}`)
      if (!found.incoming_phone_numbers?.some((one) => one.phone_number === number)) throw new Refused('That number isn’t in this Twilio account.')
      return { account: `${readableNumber(number)} on Twilio` }
    }
    const address = visit.address
    if (!address) return { account: named }
    // Told: which of the account's numbers sends its texts to the listener's address. The hub only looks.
    const found = await twilio<{ incoming_phone_numbers?: IncomingNumber[] }>(visit.keys, `${account.at}/IncomingPhoneNumbers.json?PageSize=1000`)
    const here = (found.incoming_phone_numbers ?? []).filter((one) => typeof one.phone_number === 'string' && (one.sms_url === address || !!one.sms_url?.startsWith(`${address}?`)))
    if (!here.length) return { account: named, note: 'No number in this account sends its texts here yet: set a number’s messaging webhook to the address.' }
    return { account: `${readableNumber(here[0].phone_number!)}${here.length > 1 ? ` and ${here.length - 1} more` : ''} on Twilio` }
  },
}

sources.sms = smsSource
