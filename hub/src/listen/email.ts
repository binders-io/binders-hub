import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { heardMost, type Heard, type Listener } from '../../../shared/listen.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import { mailboxNow, newMail, type Mailbox } from './imap.ts'
import { decodeBytes, fieldMostBytes, fieldOf, headerFields, htmlWords, looksLikeMail, mailHeaders, mailMostBytes, parameters, parseFormData, parseMail, sizeWords, trimQuoted, type Attachment, type Fields, type Mail } from './mime.ts'
import { sources, type Checked, type Knock, type Opened, type Source, type Visit } from './sources.ts'

// Email: mail sent to an address of the Binder's, as a mail service forwards it, or as it lands in a mailbox the hub
// reads.
//
// - Told: a mail service posts each mail to the listener's address: as it was sent (message/rfc822), or as Postmark,
//   Mailgun or SendGrid post it. A post is let in with the secret the hub made, as a bearer token, as ?key= in the
//   address, or as the password in it (https://mail:…@…, which a service sends as Basic auth); or, for Mailgun, with
//   its signature, made with the signing key. Anything else is answered as if the address weren't there.
// - Asked: the hub reads a mailbox over IMAP (imap.ts) every few minutes, from the last mail it read, leaving its mail
//   unread. Its password is the listener's key.
//
// Each mail is one thing heard, named by its Message-ID; a reply joins the note its thread started, with the quoted mail
// it answers trimmed off so the thread isn't said again. What's attached is named, never kept or fetched.

/** How old a Mailgun signature may be: Mailgun's own rule, so a post can't be sent again later. */
const freshForSeconds = 5 * 60
/** The most attachments a note lists. */
const mostListed = 30
/** The fields Mailgun and SendGrid may send a whole mail in: they keep as much as a mail may weigh, not a field's most. */
const wholeMailFields = ['body-mime', 'email']

const oneLine = (text: string, most: number) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > most ? `${line.slice(0, most - 1)}…` : line
}

/** Whether Mailgun signed a post with this key, within the last five minutes: hex HMAC-SHA256 of its timestamp and token. Compared without saying how much was right. */
export function mailgunSigned(key: string, said: { timestamp?: string; token?: string; signature?: string }, nowMs = Date.now()) {
  const at = Number(said.timestamp)
  if (!said.timestamp || !Number.isFinite(at) || Math.abs(nowMs / 1000 - at) > freshForSeconds || !said.token || !said.signature) return false
  const made = createHmac('sha256', key).update(`${said.timestamp}${said.token}`).digest('hex')
  const [a, b] = [createHash('sha256').update(said.signature.trim().toLowerCase()).digest(), createHash('sha256').update(made).digest()]
  return timingSafeEqual(a, b)
}

// What a mail service posts ------------------------------------------------------------------------------------------

/** A form a mail service posted: each field's bytes and the charset it's in (the first of a name sent twice), and its files by name, type and size. */
interface Form {
  fields: Map<string, { bytes: Buffer; charset?: string }>
  files: Attachment[]
}

/** A form's field as words. */
const fieldWords = (form: Form, name: string) => {
  const field = form.fields.get(name)
  return field ? decodeBytes(field.bytes, field.charset ?? 'utf-8') : undefined
}

/** A post's form, URL-encoded or multipart, or undefined when it isn't one. Its bytes are kept as they were sent: a whole mail may not be UTF-8. */
function formOf(knock: Knock): Form | undefined {
  const most = (name: string) => (wholeMailFields.includes(name) ? mailMostBytes : fieldMostBytes)
  if (knock.type === 'application/x-www-form-urlencoded') {
    const fields: Form['fields'] = new Map()
    const bytes = (text: string) => Buffer.from(text.replace(/\+/g, ' ').replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1')
    for (const pair of knock.raw.toString('latin1').split('&')) {
      if (fields.size >= 500) break
      const at = pair.indexOf('=')
      const name = bytes(at < 0 ? pair : pair.slice(0, at)).toString('utf8').slice(0, 200)
      if (name && !fields.has(name)) fields.set(name, { bytes: bytes(at < 0 ? '' : pair.slice(at + 1)).subarray(0, most(name)) })
    }
    return { fields, files: [] }
  }
  if (knock.type !== 'multipart/form-data') return undefined
  const boundary = parameters(knock.headers['content-type'] ?? '').params.boundary
  if (!boundary) return undefined
  const parts = parseFormData(knock.raw, boundary, { of: Object.fromEntries(wholeMailFields.map((name) => [name, mailMostBytes])) })
  const fields: Form['fields'] = new Map()
  for (const part of parts) if (part.filename === undefined && !fields.has(part.name)) fields.set(part.name, { bytes: part.bytes, ...(part.charset ? { charset: part.charset } : {}) })
  // SendGrid says which charset each of its fields is in, in one of them.
  let charsets: Record<string, unknown> = {}
  try {
    const said = JSON.parse(fieldWords({ fields, files: [] }, 'charsets') ?? '{}') as unknown
    if (said && typeof said === 'object' && !Array.isArray(said)) charsets = said as Record<string, unknown>
  } catch {
    // Read as UTF-8, then.
  }
  for (const [name, field] of fields) {
    const charset = charsets[name]
    if (!field.charset && typeof charset === 'string') field.charset = charset
  }
  return { fields, files: parts.flatMap((part) => (part.filename !== undefined ? [{ name: part.filename, type: part.type, size: part.size }] : [])) }
}

/** A mail as Postmark posts it: JSON, with the mail's other headers in Headers, and its attachments' contents, which are left alone. */
function postmarkMail(raw: Buffer): Mail | undefined {
  let body: Record<string, unknown>
  try {
    body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('FromFull' in body || 'TextBody' in body || 'HtmlBody' in body)) return undefined
  const words = (value: unknown) => (typeof value === 'string' ? value : undefined)
  const listed = Array.isArray(body.Headers) ? (body.Headers as unknown[]) : []
  const fields: Fields = listed.flatMap((header) => {
    const { Name, Value } = (header ?? {}) as { Name?: unknown; Value?: unknown }
    return typeof Name === 'string' && typeof Value === 'string' ? [[Name.toLowerCase(), Value] as [string, string]] : []
  })
  // From, To, Subject and Date are fields of Postmark's own.
  for (const [name, value] of [['from', body.From], ['to', body.To], ['subject', body.Subject], ['date', body.Date]] as const) {
    if (typeof value === 'string' && value.trim() && fieldOf(fields, name) === undefined) fields.push([name, value])
  }
  const head = mailHeaders(fields)
  const full = (body.FromFull && typeof body.FromFull === 'object' ? body.FromFull : {}) as { Name?: unknown; Email?: unknown }
  const name = oneLine(words(full.Name) ?? words(body.FromName) ?? '', 200)
  const address = oneLine(words(full.Email) ?? '', 320)
  const to = (Array.isArray(body.ToFull) ? (body.ToFull as { Name?: unknown; Email?: unknown }[]) : []).flatMap((one) => (one && typeof one.Email === 'string' ? [{ ...(typeof one.Name === 'string' && one.Name.trim() ? { name: oneLine(one.Name, 200) } : {}), address: oneLine(one.Email, 320) }] : []))
  const attachments = (Array.isArray(body.Attachments) ? (body.Attachments as { Name?: unknown; ContentType?: unknown; ContentLength?: unknown }[]) : []).flatMap((one) => (one && typeof one === 'object' ? [{ name: oneLine(words(one.Name) ?? '', 200) || 'untitled', type: oneLine(words(one.ContentType) ?? '', 100) || 'application/octet-stream', size: typeof one.ContentLength === 'number' ? one.ContentLength : 0 }] : []))
  const plain = words(body.TextBody)
  return {
    ...head,
    ...(name || address ? { from: { ...(name ? { name } : {}), ...(address ? { address } : head.from?.address ? { address: head.from.address } : {}) } } : {}),
    to: to.length ? to : head.to,
    text: plain?.trim() ? plain : htmlWords(words(body.HtmlBody) ?? ''),
    attachments,
  }
}

/** A mail as a Mailgun route posts it: its headers listed in message-headers (and some as fields of their own), its words in body-plain or body-html. */
function mailgunMail(form: Form): Mail {
  let fields: Fields = []
  try {
    const listed = JSON.parse(fieldWords(form, 'message-headers') ?? '[]') as unknown
    if (Array.isArray(listed)) fields = listed.flatMap((pair) => (Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string' ? [[pair[0].toLowerCase(), pair[1]] as [string, string]] : []))
  } catch {
    // The fields of their own are used.
  }
  for (const [name, ...named] of [['message-id', 'Message-Id'], ['in-reply-to', 'In-Reply-To'], ['references', 'References'], ['date', 'Date'], ['from', 'from', 'From', 'sender'], ['to', 'To', 'recipient'], ['subject', 'subject', 'Subject']]) {
    const value = named.map((field) => fieldWords(form, field)).find((said) => said?.trim())
    if (value && fieldOf(fields, name) === undefined) fields.push([name, value])
  }
  const plain = fieldWords(form, 'body-plain')
  const html = fieldWords(form, 'body-html')
  return { ...mailHeaders(fields), text: plain?.trim() ? plain : html ? htmlWords(html) : (fieldWords(form, 'stripped-text') ?? ''), attachments: form.files }
}

/** A mail as SendGrid's Inbound Parse posts it: its header block in headers, its words in text or html. */
function sendGridMail(form: Form): Mail {
  const fields = headerFields(fieldWords(form, 'headers') ?? '')
  for (const name of ['from', 'to', 'subject']) {
    const value = fieldWords(form, name)
    if (value?.trim() && fieldOf(fields, name) === undefined) fields.push([name, value])
  }
  const plain = fieldWords(form, 'text')
  const html = fieldWords(form, 'html')
  return { ...mailHeaders(fields), text: plain?.trim() ? plain : html ? htmlWords(html) : '', attachments: form.files }
}

/** The mail in a post, in whichever shape its service sent it, and the bytes it's known by when it has no Message-ID. */
function mailIn(knock: Knock, form: Form | undefined): { mail: Mail; raw?: Buffer } | undefined {
  // A whole mail may come as text, or as whatever a script posting it says (curl's default is a form).
  const shaped = knock.type === 'application/json' || knock.type === 'multipart/form-data'
  if (knock.type === 'message/rfc822' || (!shaped && looksLikeMail(knock.raw))) return { mail: parseMail(knock.raw), raw: knock.raw }
  if (knock.type === 'application/json') {
    const mail = postmarkMail(knock.raw)
    return mail ? { mail, raw: knock.raw } : undefined
  }
  if (!form) return undefined
  // Mailgun's mime route and SendGrid's raw setting send the mail as it was sent.
  const whole = wholeMailFields.map((name) => form.fields.get(name)?.bytes).find((bytes) => bytes?.length)
  if (whole) return { mail: parseMail(whole), raw: whole }
  if (['body-plain', 'body-html', 'stripped-text', 'message-headers'].some((name) => form.fields.has(name))) return { mail: mailgunMail(form) }
  if (['headers', 'envelope', 'text', 'html'].some((name) => form.fields.has(name))) return { mail: sendGridMail(form) }
  return undefined
}

/**
 * What one mail says was heard: named by its Message-ID (or, with none, what it is), in the thread its References
 * start, its words without the quote it answers, and what's attached by name, type and size.
 */
export function heardOfMail(mail: Mail, raw?: Buffer): Heard {
  const words = trimQuoted(mail.text, mail.subject).slice(0, heardMost)
  const listed = mail.attachments.slice(0, mostListed).map((one) => `Attached: ${oneLine(one.name, 120) || 'untitled'} (${oneLine(one.type, 100)}, ${sizeWords(one.size)})`)
  if (mail.attachments.length > mostListed) listed.push(`And ${mail.attachments.length - mostListed} more attached.`)
  const text = [words, listed.join('\n')].filter(Boolean).join('\n\n')
  const sourceId = mail.messageId ?? createHash('sha256').update(raw ?? JSON.stringify([mail.from, mail.to, mail.subject, mail.date, mail.text])).digest('hex')
  const thread = mail.references[0] ?? mail.inReplyTo ?? mail.messageId
  const sender = { ...(mail.from?.name ? { name: mail.from.name } : {}), ...(mail.from?.address ? { address: mail.from.address } : {}), ...(mail.auto ? { bot: true } : {}) }
  const place = mail.to.find((to) => to.address)?.address
  return {
    sourceId,
    ...(thread ? { thread } : {}),
    ...(mail.date ? { at: mail.date } : {}),
    ...(Object.keys(sender).length ? { sender } : {}),
    ...(place ? { place } : {}),
    ...(mail.subject ? { title: mail.subject } : {}),
    text,
  }
}

/** Why a post isn't let in, in words for whoever set it up: undefined when it holds the listener's secret, or Mailgun signed it. */
async function letIn(knock: Knock, visit: Visit, form: Form | undefined): Promise<string | undefined> {
  const authorization = knock.headers.authorization ?? ''
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(authorization)?.[1]
  // In the address as https://name:secret@…, a service sends it as Basic auth: the password, or the name when there's none.
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(authorization)?.[1]
  const [user = '', ...rest] = basic ? Buffer.from(basic, 'base64').toString('utf8').split(':') : []
  const given = [bearer, basic ? rest.join(':') || user : undefined, knock.query.key].flatMap((secret) => (secret ? [secret.slice(0, 500)] : []))
  for (const secret of given) if (await visit.inbox.admits(visit.listener.id, { bearer: secret })) return undefined
  const said = form ? { timestamp: fieldWords(form, 'timestamp'), token: fieldWords(form, 'token'), signature: fieldWords(form, 'signature') } : {}
  const signed = !!(said.timestamp && said.token && said.signature)
  const key = visit.keys.signingKey
  if (signed && key) return mailgunSigned(key, said, visit.now()) ? undefined : 'A post to its address wasn’t signed with Mailgun’s signing key, or was more than five minutes old: check the signing key.'
  if (given.length) return 'A mail came to its address with a secret that isn’t its own: put the listener’s secret in the mail service’s address again, or make a new one.'
  if (signed) return 'Mailgun is posting to its address, but the hub doesn’t have Mailgun’s signing key: add it, or put the secret in the address as ?key=.'
  return 'A mail came to its address without its secret: put it in the address the mail service posts to, as ?key= or as the password (https://mail:…@…).'
}

/** The mailbox a listener reads, as the IMAP client takes it. */
const mailboxOf = (listener: Listener): Mailbox | undefined => (listener.mailbox ? { host: listener.mailbox.host, port: listener.mailbox.port ?? 993, user: listener.mailbox.user, folder: listener.mailbox.folder || 'INBOX' } : undefined)

const noMailbox = 'Say which mailbox the hub reads: its server, and who it signs in as.'
const noPassword = 'Add the mailbox’s password: for Gmail or iCloud, an app password.'

const emailSource: Source = {
  async door(knock: Knock, visit: Visit): Promise<Opened> {
    const form = formOf(knock)
    const why = await letIn(knock, visit, form)
    if (why) return { refused: true, why }
    const found = mailIn(knock, form)
    if (!found) return { heard: [], now: { status: 400, type: 'application/json', body: JSON.stringify({ error: 'That isn’t a mail the hub can read: post it as it was sent (message/rfc822), or as Postmark, Mailgun or SendGrid post it.' }) } }
    return { heard: [heardOfMail(found.mail, found.raw)], after: (outcomes) => ({ status: 200, type: 'application/json', body: JSON.stringify({ heard: outcomes.length }) }) }
  },

  async check(visit: Visit): Promise<Checked> {
    const { listener, keys } = visit
    if (listener.hearing !== 'asked') {
      return { note: keys.signingKey ? 'Mail is let in with its secret, or with Mailgun’s signature made with the signing key. There’s nothing to try until a mail is forwarded to its address.' : 'Mail is let in with its secret, in the address the mail service posts to. There’s nothing to try until a mail is forwarded to it.' }
    }
    const box = mailboxOf(listener)
    if (!box) throw new Refused(noMailbox)
    if (!keys.password) throw new Refused(noPassword)
    let exists: number
    try {
      exists = (await mailboxNow(box, keys.password)).exists
    } catch (err) {
      throw new Refused(err instanceof Error ? err.message : 'The hub couldn’t read the mailbox.')
    }
    return { account: box.user, note: `${exists} mail${exists === 1 ? '' : 's'} in ${box.folder} now: only new ones are heard.` }
  },

  async look(visit: Visit, cursor: string | undefined) {
    const box = mailboxOf(visit.listener)
    if (!box) throw new Error(noMailbox)
    if (!visit.keys.password) throw new Error(noPassword)
    const read = await newMail(box, visit.keys.password, cursor, (raw) => {
      try {
        return heardOfMail(parseMail(raw), raw)
      } catch (err) {
        log.warn({ listener: visit.listener.id, why: err instanceof Error ? err.message : String(err) }, 'A mail couldn’t be read')
        return undefined
      }
    })
    return { heard: read.mails, cursor: read.cursor }
  },
}

sources.email = emailSource
