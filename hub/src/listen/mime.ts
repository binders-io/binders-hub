import { asciiLower, wordsOf } from './feeds.ts'

// Mail, read by hand: a mail as it was sent (RFC 5322 and MIME), and the form a mail service posts one in
// (multipart/form-data). Only what a note needs is taken from it: who sent it and to whom, what it's called and which
// mail it answers, its words, and the names, types and sizes of what's attached. What's attached is never kept, and
// nothing in a mail is run, fetched or drawn: its HTML is only taken apart for its words.

/** The most a mail may weigh for the hub to read it. */
export const mailMostBytes = 10 * 1024 * 1024
/** How many parts of a mail are read, and how deep they may nest: past either, the rest isn't read. */
const mostParts = 300
const mostDepth = 12
/** How much of a mail's words is looked through for the quote to trim: what's kept is far less. */
const mostTrimmed = 100_000

export interface Address {
  name?: string
  address?: string
}

/** Something attached to a mail, as it's named: never what's in it. */
export interface Attachment {
  name: string
  type: string
  size: number
}

/** What a mail's headers say about it. */
export interface MailHeaders {
  /** Its Message-ID, and the ones it answers, without their < >. */
  messageId?: string
  inReplyTo?: string
  references: string[]
  subject?: string
  from?: Address
  to: Address[]
  /** When it was sent, as an ISO date. */
  date?: string
  /** A machine sent it: an auto-reply, a mailing list, a bulk mailing. */
  auto: boolean
}

export interface Mail extends MailHeaders {
  /** Its words: its plain text when it has some, else its HTML's words. Nothing is trimmed off yet (`trimQuoted`). */
  text: string
  attachments: Attachment[]
}

/** A mail's header fields, in order, each name lower-cased. */
export type Fields = [name: string, value: string][]

// Bytes and words ----------------------------------------------------------------------------------------------------

const utf8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Bytes as words, in the charset they're said to be in. With none, or ASCII (which mail that isn't ASCII still often
 * says it is), as UTF-8 when they read as it, else as Windows-1252. A charset TextDecoder doesn't know is read as UTF-8.
 */
export function decodeBytes(bytes: Uint8Array, charset?: string): string {
  const name = (charset ?? '').trim().replace(/^["']|["']$/g, '').toLowerCase()
  if (!name || name === 'us-ascii' || name === 'ascii') {
    try {
      return utf8.decode(bytes)
    } catch {
      return new TextDecoder('windows-1252').decode(bytes)
    }
  }
  try {
    return new TextDecoder(name).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** A header block's bytes, held one to a character, as words: UTF-8 when they read as it (as mail may now send them), else Latin-1. */
function headerText(binary: string) {
  if (!/[\x80-\xff]/.test(binary)) return binary
  try {
    return utf8.decode(Buffer.from(binary, 'latin1'))
  } catch {
    return binary
  }
}

const isHex = (text: string) => text.length === 2 && /^[0-9a-f]{2}$/i.test(text)

/**
 * Quoted-printable undone, in one pass: =XX turned back into its byte, soft line breaks (= at a line's end) joined, and
 * spaces and tabs at a line's end dropped, as they were added on the way.
 */
function fromQuotedPrintable(text: string): Buffer {
  const bytes = Buffer.alloc(text.length)
  let size = 0
  /** How much of what's written stays if the line ends here. */
  let keep = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x3d) {
      if (isHex(text.slice(i + 1, i + 3))) {
        bytes[size++] = parseInt(text.slice(i + 1, i + 3), 16)
        keep = size
        i += 2
        continue
      }
      let j = i + 1
      while (text.charCodeAt(j) === 0x20 || text.charCodeAt(j) === 0x09) j++
      if (j >= text.length || text.charCodeAt(j) === 0x0a || (text.charCodeAt(j) === 0x0d && text.charCodeAt(j + 1) === 0x0a)) {
        keep = size
        i = text.charCodeAt(j) === 0x0d ? j + 1 : j
        continue
      }
    }
    if (code === 0x0a || (code === 0x0d && text.charCodeAt(i + 1) === 0x0a)) {
      size = keep
      if (code === 0x0d) {
        bytes[size++] = 0x0d
        i++
      }
      bytes[size++] = 0x0a
      keep = size
      continue
    }
    bytes[size++] = code & 0xff
    if (code !== 0x20 && code !== 0x09) keep = size
  }
  return bytes.subarray(0, keep)
}

/** An encoded word's Q-encoding undone: =XX is a byte, and _ a space, wherever it is. */
function fromQ(text: string): Buffer {
  const bytes = Buffer.alloc(text.length)
  let size = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x3d && isHex(text.slice(i + 1, i + 3))) {
      bytes[size++] = parseInt(text.slice(i + 1, i + 3), 16)
      i += 2
    } else bytes[size++] = code === 0x5f ? 0x20 : code & 0xff
  }
  return bytes.subarray(0, size)
}

/** A part's body as the bytes it stands for, by its Content-Transfer-Encoding: base64, quoted-printable, or as it is (7bit, 8bit, binary). */
function transferDecoded(body: string, encoding: string): Buffer {
  if (encoding === 'base64') return Buffer.from(body.replace(/[^A-Za-z0-9+/]/g, ''), 'base64')
  if (encoding === 'quoted-printable') return fromQuotedPrintable(body)
  return Buffer.from(body, 'latin1')
}

/** How many bytes a part's body stands for, without decoding more than it must. */
function sizeOf(body: string, encoding: string) {
  if (encoding === 'base64') return Math.floor(body.replace(/[^A-Za-z0-9+/]/g, '').length * 3 / 4)
  if (encoding === 'quoted-printable') return fromQuotedPrintable(body).length
  return body.length
}

/** A size as people say it: 340 bytes, 12 KB, 1.4 MB. */
export function sizeWords(bytes: number) {
  if (!Number.isFinite(bytes) || bytes < 0) return 'size unknown'
  if (bytes < 1024) return `${Math.round(bytes)} byte${Math.round(bytes) === 1 ? '' : 's'}`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, '')} MB`
}

/** Words on one line, cut to a length. */
const oneLine = (text: string, most: number) => {
  const line = text.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim()
  return line.length > most ? `${line.slice(0, most - 1)}…` : line
}

// Headers ------------------------------------------------------------------------------------------------------------

/** A header block's fields: folded lines unfolded, and anything that isn't a field left out. */
export function headerFields(block: string): Fields {
  const fields: Fields = []
  for (const line of block.replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const name = line.slice(0, at).trim().toLowerCase()
    if (!/^[!-9;-~]+$/.test(name)) continue
    fields.push([name, line.slice(at + 1).trim()])
    if (fields.length >= 1000) break
  }
  return fields
}

/** The first field of a name. */
export const fieldOf = (fields: Fields, name: string) => fields.find(([n]) => n === name)?.[1]

const encodedWord = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bq])\?([^?\s]*)\?=/gi

/**
 * A header's words with its RFC 2047 encoded words (=?charset?B?…?= and =?charset?Q?…?=) decoded. Encoded words next to
 * each other are one: the space between them isn't a word's, and a character may be split between them.
 */
export function decodeWords(text: string): string {
  if (!text.includes('=?')) return text
  type Piece = { text: string } | { charset: string; bytes: Buffer }
  const pieces: Piece[] = []
  let at = 0
  for (const found of text.matchAll(encodedWord)) {
    if (found.index > at) pieces.push({ text: text.slice(at, found.index) })
    const bytes = found[2].toLowerCase() === 'b' ? Buffer.from(found[3], 'base64') : fromQ(found[3])
    pieces.push({ charset: found[1].toLowerCase(), bytes })
    at = found.index + found[0].length
  }
  if (at < text.length) pieces.push({ text: text.slice(at) })
  let words = ''
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]
    if ('text' in piece) {
      const between = /^\s+$/.test(piece.text) && i > 0 && 'bytes' in pieces[i - 1] && i + 1 < pieces.length && 'bytes' in pieces[i + 1]
      if (!between) words += piece.text
      continue
    }
    const bytes = [piece.bytes]
    for (;;) {
      const next = pieces[i + 1]
      const after = pieces[i + 2]
      if (next && 'bytes' in next && next.charset === piece.charset) {
        bytes.push(next.bytes)
        i += 1
      } else if (next && 'text' in next && /^\s+$/.test(next.text) && after && 'bytes' in after && after.charset === piece.charset) {
        bytes.push(after.bytes)
        i += 2
      } else break
    }
    words += decodeBytes(Buffer.concat(bytes), piece.charset)
  }
  return words
}

/** One address of a list: a name and the address in < >, or an address with a comment for a name. */
function addressOf(item: string): Address | undefined {
  let bare = ''
  const comments: string[] = []
  let angle: string | undefined
  for (let i = 0; i < item.length; i++) {
    const c = item[i]
    if (c === '"') {
      while (++i < item.length && item[i] !== '"') bare += item[i] === '\\' ? (item[++i] ?? '') : item[i]
    } else if (c === '(') {
      let words = ''
      let depth = 1
      while (++i < item.length) {
        const d = item[i]
        if (d === '\\') {
          words += item[++i] ?? ''
          continue
        }
        if (d === '(') depth++
        else if (d === ')' && --depth === 0) break
        words += d
      }
      comments.push(words)
    } else if (c === '<') {
      const end = item.indexOf('>', i)
      angle = item.slice(i + 1, end < 0 ? undefined : end)
      i = end < 0 ? item.length : end
    } else bare += c
  }
  const clean = (words: string, most: number) => oneLine(decodeWords(words), most)
  if (angle !== undefined) {
    // An old route (<@relay.example.com:ana@example.com>) is no part of the address.
    const address = angle.replace(/^@[^:]*:/, '').replace(/\s+/g, '').slice(0, 320)
    const name = clean(bare, 200) || clean(comments.join(' '), 200)
    return address || name ? { ...(name ? { name } : {}), ...(address ? { address } : {}) } : undefined
  }
  const address = bare.replace(/\s+/g, '').slice(0, 320)
  if (address && !address.includes('@')) return { name: clean(bare, 200) }
  const name = clean(comments.join(' '), 200)
  if (!address) return name ? { name } : undefined
  return { ...(name ? { name } : {}), address }
}

/** An address list (From, To) as names and addresses: display names, quoted strings, comments and groups, as RFC 5322 has them. */
export function addresses(value: string): Address[] {
  const items: string[] = []
  let current = ''
  let quoted = false
  let comment = 0
  let angle = false
  for (let i = 0; i < value.length; i++) {
    const c = value[i]
    if (quoted || comment) {
      current += c
      if (c === '\\') current += value[++i] ?? ''
      else if (quoted && c === '"') quoted = false
      else if (comment && c === '(') comment++
      else if (comment && c === ')') comment--
      continue
    }
    if (c === '"') quoted = true
    else if (c === '(') comment = 1
    else if (c === '<') angle = true
    else if (c === '>') angle = false
    else if (!angle && (c === ',' || c === ';')) {
      items.push(current)
      current = ''
      continue
    } else if (!angle && c === ':') {
      // A group's name: its members are the list.
      current = ''
      continue
    }
    current += c
  }
  items.push(current)
  return items.flatMap((item) => addressOf(item) ?? []).slice(0, 100)
}

const idOf = (value: string | undefined) => {
  if (!value) return undefined
  const id = /<([^<>\s]+)>/.exec(value)?.[1] ?? (/^\S+$/.test(value.trim()) ? value.trim() : undefined)
  return id ? id.slice(0, 500) : undefined
}

const idsOf = (value: string | undefined) => {
  if (!value) return []
  const found = [...value.matchAll(/<([^<>\s]+)>/g)].map((match) => match[1])
  return (found.length ? found : value.split(/[\s,]+/).filter(Boolean)).slice(0, 100).map((id) => id.slice(0, 500))
}

/** A date as the hub keeps it, when a mail's reads as one. */
export function dateOf(value: string | undefined) {
  if (!value) return undefined
  const at = Date.parse(value.replace(/\([^)]*\)/g, ' ').trim())
  return Number.isNaN(at) ? undefined : new Date(at).toISOString()
}

/** What a mail's header fields say about it: which mail it is and answers, who sent it to whom, when, and whether a machine did. */
export function mailHeaders(fields: Fields): MailHeaders {
  const one = (name: string) => fieldOf(fields, name)
  const subject = oneLine(decodeWords(one('subject') ?? ''), 300)
  const from = addresses(one('from') ?? '')[0]
  const autoSubmitted = one('auto-submitted')?.split(';')[0].trim().toLowerCase()
  const auto = (!!autoSubmitted && autoSubmitted !== 'no') || /^(bulk|list|junk)$/i.test(one('precedence')?.trim() ?? '') || one('list-id') !== undefined
  const messageId = idOf(one('message-id'))
  const inReplyTo = idOf(one('in-reply-to'))
  const date = dateOf(one('date'))
  return {
    ...(messageId ? { messageId } : {}),
    ...(inReplyTo ? { inReplyTo } : {}),
    references: idsOf(one('references')),
    ...(subject ? { subject } : {}),
    ...(from ? { from } : {}),
    to: addresses(one('to') ?? ''),
    ...(date ? { date } : {}),
    auto,
  }
}

/**
 * A header's value and its parameters (Content-Type, Content-Disposition): quoted ones, encoded words in them as some
 * mailers send, and RFC 2231's (filename*=utf-8''…, whole or in numbered pieces), which win over a plain one.
 */
export function parameters(header: string): { value: string; params: Record<string, string> } {
  const pieces: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < header.length; i++) {
    const c = header[i]
    if (quoted && c === '\\') {
      current += c + (header[++i] ?? '')
      continue
    }
    if (c === '"') quoted = !quoted
    if (c === ';' && !quoted) {
      pieces.push(current)
      current = ''
      continue
    }
    current += c
  }
  pieces.push(current)
  // Held without a prototype: a parameter's name is a sender's.
  const params = Object.create(null) as Record<string, string>
  const extended = Object.create(null) as Record<string, { index: number; encoded: boolean; text: string }[]>
  for (const piece of pieces.slice(1, 50)) {
    const at = piece.indexOf('=')
    if (at <= 0) continue
    const key = piece.slice(0, at).trim().toLowerCase()
    let text = piece.slice(at + 1).trim()
    if (text.startsWith('"')) text = text.slice(1, text.length > 1 && text.endsWith('"') ? -1 : undefined).replace(/\\(.)/g, '$1')
    const named = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(key)
    if (!named) continue
    if (named[2] === undefined && !named[3]) {
      if (!(key in params)) params[key] = decodeWords(text)
      continue
    }
    ;(extended[named[1]] ??= []).push({ index: Number(named[2] ?? 0), encoded: !!named[3], text })
  }
  for (const name of Object.keys(extended)) {
    const sections = extended[name].sort((a, b) => a.index - b.index)
    let charset = 'utf-8'
    const bytes: Buffer[] = []
    sections.forEach((section, i) => {
      let text = section.text
      if (!section.encoded) return bytes.push(Buffer.from(text, 'utf8'))
      if (i === 0) {
        const said = /^([^']*)'[^']*'([\s\S]*)$/.exec(text)
        if (said) {
          charset = said[1] || charset
          text = said[2]
        }
      }
      bytes.push(Buffer.from(text.replace(/%([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1'))
    })
    params[name] = decodeBytes(Buffer.concat(bytes), charset)
  }
  return { value: pieces[0].trim().toLowerCase(), params }
}

// A mail's parts -----------------------------------------------------------------------------------------------------

/** A mail, or one of its parts: its header fields, and its body as bytes held one to a character. */
interface Part {
  fields: Fields
  body: string
}

function partOf(binary: string): Part {
  if (/^\r?\n/.test(binary)) return { fields: [], body: binary.replace(/^\r?\n/, '') }
  const end = /\r?\n\r?\n/.exec(binary)
  if (!end) return { fields: headerFields(headerText(binary)), body: '' }
  return { fields: headerFields(headerText(binary.slice(0, end.index))), body: binary.slice(end.index + end[0].length) }
}

/** A multipart body's parts, between its boundary lines: what's before the first and after the last isn't one. */
function partsOf(body: string, boundary: string): string[] {
  const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const delimiter = new RegExp(`(?:^|\\r?\\n)--${escaped}(--)?[ \\t]*(?:\\r?\\n|$)`, 'g')
  const parts: string[] = []
  let start = -1
  for (const found of body.matchAll(delimiter)) {
    if (start >= 0) parts.push(body.slice(start, found.index))
    if (found[1] || parts.length >= mostParts) return parts
    start = found.index + found[0].length
  }
  // With no closing line, what's after the last boundary is a part.
  if (start >= 0 && start < body.length) parts.push(body.slice(start))
  return parts
}

/** What reading a part found: its words, whether they're plain text, and what's attached in it. */
interface Found {
  words: string
  plain: boolean
  attachments: Attachment[]
}

const none = (): Found => ({ words: '', plain: false, attachments: [] })

/** Whether a part is said to be attached, rather than shown in the mail. */
const attached = (part: Part) => parameters(fieldOf(part.fields, 'content-disposition') ?? '').value === 'attachment'

const typeWords = (type: string) => (/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/.test(type) ? type.slice(0, 100) : 'application/octet-stream')

/**
 * A part's words and attachments. Of alternatives, the plain text is taken when it has words, else the richest that
 * does; of related parts, the first (the pictures in its HTML aren't attachments); of the rest, all of them in turn.
 */
function read(part: Part, depth: number, seen: { parts: number }, digest = false): Found {
  if (++seen.parts > mostParts || depth > mostDepth) return none()
  const typed = parameters(fieldOf(part.fields, 'content-type') ?? (digest ? 'message/rfc822' : 'text/plain'))
  const type = typed.value.includes('/') ? typed.value : 'text/plain'
  const disposition = parameters(fieldOf(part.fields, 'content-disposition') ?? '')
  const filename = oneLine(disposition.params.filename ?? typed.params.name ?? '', 200)
  const encoding = (fieldOf(part.fields, 'content-transfer-encoding') ?? '').trim().toLowerCase()
  if (type.startsWith('multipart/')) {
    const children = typed.params.boundary ? partsOf(part.body, typed.params.boundary).map(partOf) : []
    const found = children.map((child) => read(child, depth + 1, seen, type === 'multipart/digest'))
    if (type === 'multipart/alternative') return found.find((f) => f.plain && f.words.trim()) ?? [...found].reverse().find((f) => f.words.trim()) ?? found[0] ?? none()
    if (type === 'multipart/related') {
      const [root, ...rest] = found
      return { ...(root ?? none()), attachments: [...(root?.attachments ?? []), ...rest.flatMap((f, i) => (attached(children[i + 1]) ? f.attachments : []))] }
    }
    const said = found.filter((f) => f.words.trim())
    return { words: said.map((f) => f.words.trim()).join('\n\n'), plain: said.length > 0 && said.every((f) => f.plain), attachments: found.flatMap((f) => f.attachments) }
  }
  if (type === 'message/rfc822' || type === 'message/global') {
    // A mail forwarded whole is named by its subject.
    const inner = partOf(transferDecoded(part.body, encoding).toString('latin1'))
    const subject = oneLine(decodeWords(fieldOf(inner.fields, 'subject') ?? ''), 200)
    return { ...none(), attachments: [{ name: subject || filename || 'A forwarded mail', type, size: sizeOf(part.body, encoding) }] }
  }
  if (disposition.value !== 'attachment' && !filename && (type === 'text/plain' || type === 'text/html')) {
    const words = decodeBytes(transferDecoded(part.body, encoding), typed.params.charset).replace(/\r\n?/g, '\n')
    return type === 'text/plain' ? { words, plain: true, attachments: [] } : { words: htmlWords(words), plain: false, attachments: [] }
  }
  return { ...none(), attachments: [{ name: filename || 'untitled', type: typeWords(type), size: sizeOf(part.body, encoding) }] }
}

/** A mail as it was sent, read for what a note needs. Never throws: what can't be read is left out. */
export function parseMail(raw: Buffer): Mail {
  const part = partOf(raw.subarray(0, mailMostBytes).toString('latin1'))
  const found = read(part, 0, { parts: 0 })
  return { ...mailHeaders(part.fields), text: found.words.trim(), attachments: found.attachments }
}

/** Whether a post's body reads as a whole mail: header fields first, a From or Message-ID among them. */
export function looksLikeMail(raw: Buffer) {
  const head = raw.subarray(0, 64 * 1024).toString('latin1')
  const end = /\r?\n\r?\n/.exec(head)
  if (!end) return false
  const lines = head.slice(0, end.index).replace(/\r?\n(?=[ \t])/g, '').split(/\r?\n/)
  return lines.every((line) => /^[!-9;-~]+:/.test(line)) && lines.some((line) => /^(from|message-id):/i.test(line))
}

// Words --------------------------------------------------------------------------------------------------------------

/**
 * A mail's HTML made plain enough to take apart with patterns, in one pass: comments, its head, scripts, styles and
 * CDATA left out (to the end of the mail when one isn't closed), each tag only its name, and a < that starts no tag
 * written as &lt;. Anyone can send a mail, so nothing in it may make a pattern look to its end again and again.
 */
function plainTags(html: string) {
  const lower = asciiLower(html)
  const lastClose = lower.lastIndexOf('>')
  const kept: string[] = []
  const past = (close: string, from: number) => {
    const at = lower.indexOf(close, from)
    return at < 0 ? html.length : at + close.length
  }
  /** Where a tag ends: its first > outside a quoted value, or -1 when a quote is never closed. */
  const tagEnd = (from: number) => {
    let quote = ''
    let afterEquals = false
    for (let i = from; i < lower.length; i++) {
      const c = lower[i]
      if (quote) {
        if (c === quote) quote = ''
      } else if (c === '>') return i
      else if (afterEquals && (c === '"' || c === '\'')) quote = c
      if (c === '=') afterEquals = true
      else if (!/\s/.test(c)) afterEquals = false
    }
    return -1
  }
  let at = 0
  while (at < html.length) {
    const open = lower.indexOf('<', at)
    if (open < 0) {
      kept.push(html.slice(at))
      break
    }
    kept.push(html.slice(at, open))
    if (lower.startsWith('<!--', open)) {
      at = past('-->', open + 4)
      continue
    }
    if (lower.startsWith('<![cdata[', open)) {
      at = past(']]>', open + 9)
      continue
    }
    const left = /^<(script|style|head|title)(?![a-z0-9-])/.exec(lower.slice(open, open + 10))?.[1]
    if (left) {
      at = past('>', past(`</${left}`, open + 1))
      continue
    }
    // A declaration (<!doctype html>) or a processing instruction (<?xml …?>) has no words.
    if ((lower[open + 1] === '!' || lower[open + 1] === '?') && open < lastClose) {
      at = lower.indexOf('>', open) + 1
      continue
    }
    const name = /^<\/?[a-z][a-z0-9-]*/.exec(lower.slice(open, open + 40))?.[0]
    if (!name || open > lastClose) {
      kept.push('&lt;')
      at = open + 1
      continue
    }
    // A quoted value that's never closed holds the rest of the mail, as a browser reads it.
    const close = tagEnd(open + name.length)
    if (close < 0) break
    kept.push(`${name}>`)
    at = close + 1
  }
  return kept.join('')
}

/**
 * HTML's words, as wordsOf takes them out, with what it quotes (a blockquote, where mail puts the mail it answers)
 * marked with > as plain mail marks it, so a quote is found the same way in both.
 */
export function htmlWords(html: string) {
  const lines: string[] = []
  let depth = 0
  for (const piece of plainTags(html).split(/(<\/?blockquote>)/)) {
    if (piece === '<blockquote>' || piece === '</blockquote>') {
      depth = Math.max(0, Math.min(20, depth + (piece === '</blockquote>' ? -1 : 1)))
      continue
    }
    // Wrapped, so its words are read as markup even where this piece has no tag of its own.
    const words = wordsOf(`<div>${piece}</div>`)
    if (words) lines.push(...words.split('\n').map((line) => (depth ? `${'>'.repeat(depth)} ${line}`.trimEnd() : line)), '')
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

const attributions = [
  /^on\b.{3,400}\bwrote\s?:$/i,
  /^le\b.{3,400}\ba écrit\s?:$/i,
  /^am\b.{3,400}\bschrieb\b.{0,200}:$/i,
  /^el\b.{3,400}\bescribió\s?:$/i,
  /^em\b.{3,400}\bescreveu\s?:$/i,
  /^op\b.{3,400}\bschreef\b.{0,200}:$/i,
  /^il\b.{3,400}\bha scritto\s?:$/i,
]
const originalMessage = /^-{2,}\s*(original message|ursprüngliche nachricht|message d['’]origine|mensaje original|mensagem original|messaggio originale)\s*-{2,}$/i
const fromLine = /^\*?(from|von|de|da)\s?:\*?\s*\S/i
const sentLine = /^\*?(sent|date|gesendet|datum|envoyé|enviado|enviada|data|fecha|inviato)\s?:/i
const subjectLine = /^\*?(subject|betreff|objet|asunto|assunto|oggetto)\s?:/i
const forwardLine = /^(-{2,}\s*(forwarded message|weitergeleitete nachricht|message transféré|mensaje reenviado|mensagem encaminhada)\s*-{2,}|begin forwarded message:)/i
const separatorLine = /^[_\-=*]{8,}$/
/** The most lines after a "-- " that are taken for a signature: past it, it's more than one. */
const signatureLines = 12

/**
 * A mail's words without the mail it answers, cut conservatively: at "On … wrote:" when only quoted lines follow it, at
 * Outlook's "-----Original Message-----" or a From:/Sent:/Subject: block, and at a "-- " signature that ends the mail or
 * comes before the quote. What's forwarded is kept whole, and a cut that would leave nothing isn't made.
 */
export function trimQuoted(text: string, subject = ''): string {
  const all = text.slice(0, mostTrimmed).replace(/\r\n?/g, '\n').trim()
  if (/^\s*(fwd?|fw)\s*:/i.test(subject)) return all
  const lines = all.split('\n')
  const depth = (line: string) => /^(\s*>)+/.exec(line)?.[0].replace(/\s/g, '').length ?? 0
  const bare = (line: string) => line.replace(/^(\s*>)+/, '').trim()
  const forwarded = lines.findIndex((line) => forwardLine.test(bare(line)))
  const end = forwarded < 0 ? lines.length : forwarded
  const quotedFrom = (from: number, least: number) => lines.slice(from).every((line) => !bare(line) || depth(line) >= least)
  /** An Outlook header block of the mail answered: From, then Sent (or Date) and Subject within the next few lines. */
  const block = (at: number) => at < end && fromLine.test(bare(lines[at])) && lines.slice(at + 1, at + 7).some((line) => sentLine.test(bare(line))) && lines.slice(at + 1, at + 7).some((line) => subjectLine.test(bare(line)))
  const quoteAt = (i: number) => {
    const line = bare(lines[i])
    for (let span = 1; span <= 3 && i + span <= end; span++) {
      if (attributions.some((said) => said.test(lines.slice(i, i + span).map(bare).join(' ')))) return quotedFrom(i + span, Math.max(depth(lines[i]), 1))
    }
    if (originalMessage.test(line)) return lines.slice(i + 1, i + 6).some((next) => fromLine.test(bare(next)))
    if (block(i)) return true
    if (separatorLine.test(line)) {
      let next = i + 1
      while (next < end && !bare(lines[next])) next++
      return block(next)
    }
    return false
  }
  let cut = -1
  for (let i = 0; i < end && cut < 0; i++) {
    if (quoteAt(i)) cut = i
    else if (/^--\s*$/.test(lines[i])) {
      // A signature is short, and ends the mail or comes before the quote: never before something forwarded.
      let said = 0
      for (let j = i + 1; j < lines.length && said <= signatureLines; j++) {
        if (j === forwarded) said = Infinity
        else if (quoteAt(j)) break
        else if (lines[j].trim()) said++
      }
      if (said <= signatureLines) cut = i
    }
  }
  if (cut <= 0) return all
  return lines.slice(0, cut).join('\n').trim() || all
}

// Forms --------------------------------------------------------------------------------------------------------------

/** One field of a multipart/form-data post, as a mail service sends a mail in one. */
export interface FormPart {
  name: string
  /** A file's name, when it's a file: what's in a file is never handed over, only its size. */
  filename?: string
  type: string
  charset?: string
  /** A field's bytes (a view of what was posted), cut to the most it may hold. Empty for a file. */
  bytes: Buffer
  /** How many bytes it had. */
  size: number
}

/** The most fields a form is read to, and the most bytes a field keeps unless it's named as one that keeps more. */
const mostFields = 500
export const fieldMostBytes = 1024 * 1024

/** A multipart/form-data body's fields, in order. A field keeps at most `most.bytes`, or what `most.of` says for its name. */
export function parseFormData(raw: Buffer, boundary: string, most: { bytes?: number; of?: Record<string, number> } = {}): FormPart[] {
  const marker = Buffer.from(`--${boundary}`, 'latin1')
  const starts: number[] = []
  for (let at = raw.indexOf(marker); at >= 0 && starts.length <= mostFields; at = raw.indexOf(marker, at + marker.length)) {
    if (at === 0 || raw[at - 1] === 0x0a) starts.push(at)
  }
  const parts: FormPart[] = []
  for (let k = 0; k < starts.length && parts.length < mostFields; k++) {
    const after = starts[k] + marker.length
    if (raw[after] === 0x2d && raw[after + 1] === 0x2d) break
    const lineEnd = raw.indexOf(0x0a, after)
    if (lineEnd < 0) break
    let end = raw.length
    if (k + 1 < starts.length) {
      end = starts[k + 1] - 1
      if (raw[end - 1] === 0x0d) end--
    }
    const piece = raw.subarray(lineEnd + 1, Math.max(lineEnd + 1, end))
    const crlf = piece.indexOf('\r\n\r\n')
    const lf = piece.indexOf('\n\n')
    const [headEnd, bodyStart] = crlf >= 0 && (lf < 0 || crlf < lf) ? [crlf, crlf + 4] : lf >= 0 ? [lf, lf + 2] : [piece.length, piece.length]
    const fields = headerFields(headerText(piece.subarray(0, headEnd).toString('latin1')))
    const disposition = parameters(fieldOf(fields, 'content-disposition') ?? '')
    const name = disposition.params.name
    if (disposition.value !== 'form-data' || !name) continue
    const typed = parameters(fieldOf(fields, 'content-type') ?? 'text/plain')
    const body = piece.subarray(bodyStart)
    const filename = disposition.params.filename
    if (filename !== undefined) {
      if (filename || body.length) parts.push({ name: name.slice(0, 200), filename: oneLine(filename, 200) || 'untitled', type: typeWords(typed.value), bytes: Buffer.alloc(0), size: body.length })
      continue
    }
    const keep = most.of?.[name] ?? most.bytes ?? fieldMostBytes
    parts.push({ name: name.slice(0, 200), type: typed.value, ...(typed.params.charset ? { charset: typed.params.charset } : {}), bytes: body.subarray(0, keep), size: body.length })
  }
  return parts
}
