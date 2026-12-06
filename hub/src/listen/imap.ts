import { isIP, type LookupFunction } from 'node:net'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { onThisNetwork, safeLookup, type Reach } from '../tell.ts'
import { mailMostBytes } from './mime.ts'

// A mailbox the hub reads, over IMAP (RFC 3501) by hand: only what reading new mail takes. The hub signs in, opens one
// folder read-only (EXAMINE, so nothing in it changes), asks which mail came since the last it read, by UID, and reads
// each whole with BODY.PEEK[], which leaves it unread. A person typed the server's name, so the hub only reads over TLS,
// and never from a server on its own network.
//
// Where it got to is `${UIDVALIDITY}:${last UID read}`. With no cursor, or when the folder's UIDVALIDITY changed (its
// UIDs now name other mail), it starts again from where the folder is now, and nothing is heard.

export interface Mailbox {
  host: string
  port: number
  user: string
  folder: string
}

/** Opens a line to a mailbox's server: TLS for the hub; a test's scripted server on this machine for a test. */
export type Connect = (to: { host: string; port: number; lookup?: LookupFunction }) => Duplex

export const imapSettings: {
  connect: Connect
  /** Lets a test's server be on this machine: the hub never sets it. */
  reach: Reach
  /** How long a server may be quiet while the hub waits on it, and how long one look may take in all. */
  waitMs: number
  lookMs: number
} = {
  connect: ({ host, port, lookup }) => tls.connect({ host, port, ...(isIP(host) ? {} : { servername: host }), ...(lookup ? { lookup } : {}), minVersion: 'TLSv1.2' }),
  reach: {},
  waitMs: 15_000,
  lookMs: 60_000,
}

/** The most new mails taken in one look: the rest come next time. */
export const mostAtOnce = 50
/** How many mails, and how many bytes of them, are asked for at once. */
const groupMails = 10
const groupBytes = 20 * 1024 * 1024
/** The longest line, the largest literal, and the most in all one answer may hold, that the hub takes from a server. */
const mostLine = 4 * 1024 * 1024
const mostLiteral = mailMostBytes + 1024 * 1024
const mostAnswer = 64 * 1024 * 1024

const seconds = (ms: number) => {
  const n = Math.max(1, Math.round(ms / 1000))
  return `${n} second${n === 1 ? '' : 's'}`
}

/** A string as IMAP quotes it. Only for words that are printable ASCII: others go another way. */
const quoted = (text: string) => `"${text.replace(/[\\"]/g, (c) => `\\${c}`)}"`
const quotable = (text: string) => /^[\x20-\x7e]*$/.test(text)

/** A folder's name as IMAP writes it: modified UTF-7, where what isn't ASCII is base64 of UTF-16 between & and -. */
export function folderName(name: string) {
  return name.replace(/&/g, '&-').replace(/[^\x20-\x7e]+/g, (run) => {
    const bytes = Buffer.alloc(run.length * 2)
    for (let i = 0; i < run.length; i++) bytes.writeUInt16BE(run.charCodeAt(i), i * 2)
    return `&${bytes.toString('base64').replace(/=+$/, '').replace(/\//g, ',')}-`
  })
}

/** UIDs as IMAP writes a set of them: runs as first:last. */
function uidSet(uids: number[]) {
  const runs: string[] = []
  for (let i = 0; i < uids.length;) {
    let j = i
    while (j + 1 < uids.length && uids[j + 1] === uids[j] + 1) j++
    runs.push(i === j ? `${uids[i]}` : `${uids[i]}:${uids[j]}`)
    i = j + 1
  }
  return runs.join(',')
}

/** One response from a server: its lines, with each literal it sent between them in its place. */
type Said = (string | Buffer)[]
/** A response's parts: atoms and quoted strings, literals, NIL, and lists in ( ). */
type Token = string | Buffer | null | Token[]

/** What a FETCH response says, as tokens. Only FETCH is read this way: other responses are read by their first line. */
function tokensOf(said: Said): Token[] {
  const root: Token[] = []
  const lists: Token[][] = [root]
  const add = (token: Token) => lists[lists.length - 1].push(token)
  said.forEach((part, p) => {
    if (Buffer.isBuffer(part)) return add(part)
    // A literal's size ends the line before it: the literal itself is the next part.
    const text = Buffer.isBuffer(said[p + 1]) ? part.replace(/\{\d+\+?\}$/, '') : part
    for (let i = 0; i < text.length;) {
      const c = text[i]
      if (c === ' ') i++
      else if (c === '(') {
        const list: Token[] = []
        add(list)
        lists.push(list)
        i++
      } else if (c === ')') {
        if (lists.length > 1) lists.pop()
        i++
      } else if (c === '"') {
        let words = ''
        for (i++; i < text.length && text[i] !== '"'; i++) words += text[i] === '\\' ? (text[++i] ?? '') : text[i]
        add(words)
        i++
      } else {
        // An atom, with what's in its brackets (BODY[HEADER.FIELDS (SUBJECT)]) part of it.
        let atom = ''
        let depth = 0
        for (; i < text.length; i++) {
          const d = text[i]
          if (d === '[') depth++
          else if (d === ']') depth--
          else if (depth <= 0 && (d === ' ' || d === '(' || d === ')' || d === '"')) break
          atom += d
        }
        add(atom.toUpperCase() === 'NIL' ? null : atom)
      }
    }
  })
  return root
}

/** Why a line to a server failed, in words. */
function lineWhy(error: Error & { code?: string }, host: string, port: number) {
  const code = error.code ?? ''
  if (/own network/.test(error.message)) return `${host} points at this hub’s own network. The hub only reads mailboxes out on the internet.`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `Couldn’t find ${host}.`
  if (code === 'ECONNREFUSED') return `${host} refused the connection on port ${port}.`
  if (code === 'ECONNRESET' || code === 'EPIPE') return `${host} hung up.`
  if (code === 'ERR_SSL_WRONG_VERSION_NUMBER' || code === 'EPROTO') return `${host} doesn’t speak TLS on port ${port}. The hub only reads a mailbox over TLS (port 993).`
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH|ERR_TLS|ERR_SSL/.test(code)) return `${host}’s certificate wasn’t accepted.`
  return `Couldn’t reach ${host}.`
}

/** A server that refused the password, in words: Microsoft's take none over IMAP. */
function passwordWhy(host: string, words: string) {
  if (/\[UNAVAILABLE\]/i.test(words)) return `${host} can’t sign the hub in just now: it’s tried again next time.`
  if (/(^|\.)(office365\.com|outlook\.com|hotmail\.com|live\.com)$/i.test(host)) return `${host} refused the password: Microsoft 365 mailboxes don’t take one over IMAP, so have the mail forwarded to the hub instead.`
  return `${host} refused the password: for Gmail or iCloud, use an app password.`
}

interface Answer {
  status: 'OK' | 'NO' | 'BAD'
  /** What the server said with it, after the status. Never put in front of a person: it's the server's words. */
  words: string
  untagged: Said[]
}

/** What the folder is now, as EXAMINE says. */
interface Examined {
  validity: string
  /** The UID the next mail will have: 0 when the server didn't say. */
  next: number
  exists: number
}

/** One conversation with a server: a command at a time, its answer read line by line, and literals as bytes. */
class Imap {
  private socket: Duplex
  private host: string
  private waitMs: number
  private said: Said[] = []
  private parts: Said = []
  /** A line not ended yet, and the literal being read: how much it still needs. */
  private bits: Buffer[] = []
  private bitsSize = 0
  private literal: Buffer[] = []
  private need = 0
  /** How much the server has sent since the hub last asked it something. */
  private taken = 0
  private waiter?: { resolve: (said: Said) => void; reject: (err: Error) => void }
  private failed?: Error
  private timer?: NodeJS.Timeout
  private tags = 0
  private capabilities = new Set<string>()
  private preauth = false

  constructor(socket: Duplex, box: Mailbox, waitMs: number) {
    this.socket = socket
    this.host = box.host
    this.waitMs = waitMs
    socket.on('data', (chunk: Buffer) => this.heard(chunk))
    socket.on('error', (err: Error) => this.fail(new Error(lineWhy(err, box.host, box.port))))
    socket.on('close', () => this.fail(new Error(`${box.host} hung up.`)))
    this.arm()
  }

  /** The server has this long to say something, from the last thing it said or the hub asked. */
  private arm() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.fail(new Error(`${this.host} didn’t answer within ${seconds(this.waitMs)}.`)), this.waitMs)
  }

  private heard(chunk: Buffer) {
    this.arm()
    this.taken += chunk.length
    if (this.taken > mostAnswer) return this.fail(new Error(`${this.host} sent more than the hub reads at once.`))
    let rest = chunk
    while (rest.length && !this.failed) {
      if (this.need > 0) {
        const piece = rest.subarray(0, this.need)
        this.literal.push(piece)
        this.need -= piece.length
        rest = rest.subarray(piece.length)
        if (!this.need) {
          this.parts.push(Buffer.concat(this.literal))
          this.literal = []
        }
        continue
      }
      const end = rest.indexOf(0x0a)
      if (end < 0) {
        this.bits.push(rest)
        this.bitsSize += rest.length
        if (this.bitsSize > mostLine) this.fail(new Error(`${this.host} sent more than the hub reads at once.`))
        break
      }
      this.bits.push(rest.subarray(0, end))
      rest = rest.subarray(end + 1)
      const line = Buffer.concat(this.bits).toString('utf8').replace(/\r$/, '')
      this.bits = []
      this.bitsSize = 0
      this.parts.push(line)
      const announced = /\{(\d+)\+?\}$/.exec(line)
      if (announced) {
        const size = Number(announced[1])
        if (size > mostLiteral) this.fail(new Error(`${this.host} sent more than the hub reads at once.`))
        else if (size) this.need = size
        else this.parts.push(Buffer.alloc(0))
        continue
      }
      this.said.push(this.parts)
      this.parts = []
    }
    this.wake()
  }

  private wake() {
    const waiter = this.waiter
    if (!waiter) return
    if (this.said.length) {
      this.waiter = undefined
      waiter.resolve(this.said.shift()!)
    } else if (this.failed) {
      this.waiter = undefined
      waiter.reject(this.failed)
    }
  }

  private next(): Promise<Said> {
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject }
      this.wake()
    })
  }

  fail(err: Error) {
    if (this.failed) return
    this.failed = err
    clearTimeout(this.timer)
    this.socket.destroy()
    this.wake()
  }

  close() {
    this.fail(new Error('Closed.'))
  }

  /** Sends a command and reads to its answer. `more` answers the server's + when it asks for more (AUTHENTICATE). */
  private async command(text: string, more?: () => string): Promise<Answer> {
    if (this.failed) throw this.failed
    const tag = `H${++this.tags}`
    this.arm()
    this.taken = 0
    this.socket.write(`${tag} ${text}\r\n`)
    const untagged: Said[] = []
    for (;;) {
      const said = await this.next()
      const first = String(said[0])
      if (first.startsWith(`${tag} `)) {
        const status = /^\S+ (OK|NO|BAD)\b ?(.*)$/i.exec(first)
        return { status: (status?.[1].toUpperCase() ?? 'BAD') as Answer['status'], words: status?.[2] ?? '', untagged }
      }
      if (first.startsWith('+')) {
        this.socket.write(`${more ? more() : '*'}\r\n`)
        continue
      }
      untagged.push(said)
    }
  }

  private learn(line: string) {
    const listed = /\[CAPABILITY ([^\]]*)\]/i.exec(line)?.[1] ?? /^\* CAPABILITY (.*)$/i.exec(line)?.[1]
    if (listed) this.capabilities = new Set(listed.toUpperCase().split(/\s+/))
  }

  async greeted() {
    const first = String((await this.next())[0])
    if (/^\* BYE\b/i.test(first)) throw new Error(`${this.host} isn’t taking connections just now: it’s tried again next time.`)
    if (!/^\* (OK|PREAUTH)\b/i.test(first)) throw new Error(`${this.host} doesn’t answer as a mail server does: check its name and port.`)
    this.preauth = /^\* PREAUTH\b/i.test(first)
    this.learn(first)
  }

  /** Signs in: LOGIN when the server takes it and the words can be quoted, else AUTHENTICATE PLAIN. */
  async signIn(user: string, password: string) {
    if (this.preauth) return
    if (!this.capabilities.size) for (const said of (await this.command('CAPABILITY')).untagged) this.learn(String(said[0]))
    let answer: Answer
    if (!this.capabilities.has('LOGINDISABLED') && quotable(user) && quotable(password)) answer = await this.command(`LOGIN ${quoted(user)} ${quoted(password)}`)
    else if (this.capabilities.has('AUTH=PLAIN')) {
      let sent = false
      // Asked again after the credentials, the hub gives up (*) rather than send them twice.
      answer = await this.command('AUTHENTICATE PLAIN', () => {
        if (sent) return '*'
        sent = true
        return Buffer.from(`\u0000${user}\u0000${password}`, 'utf8').toString('base64')
      })
    } else throw new Error(`${this.host} doesn’t offer a way to sign in that the hub knows.`)
    if (answer.status !== 'OK') throw new Error(passwordWhy(this.host, answer.words))
  }

  async examine(folder: string): Promise<Examined> {
    const answer = await this.command(`EXAMINE ${quoted(folderName(folder))}`)
    if (answer.status !== 'OK') throw new Error(`There’s no folder called ${folder} in that mailbox.`)
    const found: Examined = { validity: '0', next: 0, exists: 0 }
    for (const said of answer.untagged) {
      const line = String(said[0])
      const validity = /\[UIDVALIDITY (\d+)\]/i.exec(line)
      const next = /\[UIDNEXT (\d+)\]/i.exec(line)
      const exists = /^\* (\d+) EXISTS\b/i.exec(line)
      if (validity) found.validity = validity[1]
      if (next) found.next = Number(next[1])
      if (exists) found.exists = Number(exists[1])
    }
    return found
  }

  /** The UIDs of the mail after `last`, oldest first. `last+1:*` takes in the newest mail even when it's older, so it's left out here. */
  async since(last: number): Promise<number[]> {
    const answer = await this.command(`UID SEARCH UID ${last + 1}:*`)
    if (answer.status !== 'OK') throw new Error(`${this.host} wouldn’t say which mail is new.`)
    const uids = new Set<number>()
    for (const said of answer.untagged) {
      const listed = /^\* SEARCH\b(.*)$/i.exec(String(said[0]))?.[1] ?? ''
      for (const word of listed.trim().split(/\s+/)) if (/^\d+$/.test(word) && Number(word) > last) uids.add(Number(word))
    }
    return [...uids].sort((a, b) => a - b)
  }

  /** What FETCH says of some mail, by UID: its size, and the whole mail when it's asked for. */
  async fetch(set: string, items: string): Promise<Map<number, { size?: number; raw?: Buffer }>> {
    const answer = await this.command(`UID FETCH ${set} (${items})`)
    if (answer.status !== 'OK') throw new Error(`${this.host} wouldn’t hand over the new mail.`)
    const got = new Map<number, { size?: number; raw?: Buffer }>()
    for (const said of answer.untagged) {
      if (!/^\* \d+ FETCH\b/i.test(String(said[0]))) continue
      const list = tokensOf(said)[3]
      if (!Array.isArray(list)) continue
      let uid = 0
      const one: { size?: number; raw?: Buffer } = {}
      for (let i = 0; i + 1 < list.length; i += 2) {
        const name = typeof list[i] === 'string' ? (list[i] as string).toUpperCase() : ''
        const value = list[i + 1]
        if (name === 'UID') uid = Number(value)
        else if (name === 'RFC822.SIZE') one.size = Number(value)
        else if (name.startsWith('BODY[]')) one.raw = Buffer.isBuffer(value) ? value : typeof value === 'string' ? Buffer.from(value, 'utf8') : undefined
      }
      if (Number.isInteger(uid) && uid > 0) got.set(uid, { ...got.get(uid), ...one })
    }
    return got
  }

  /** Says goodbye, waiting on the answer only briefly: the line is closed either way, so its failing doesn't matter. */
  async logout() {
    let timer: NodeJS.Timeout | undefined
    const said = this.command('LOGOUT').catch(() => undefined)
    await Promise.race([said, new Promise((done) => { timer = setTimeout(done, 2000) })])
    clearTimeout(timer)
  }
}

/** Signs in to a mailbox, opens its folder, does the work, and says goodbye: all within the look's time. */
async function signedIn<T>(box: Mailbox, password: string, settings: typeof imapSettings, work: (imap: Imap, examined: Examined) => Promise<T>): Promise<T> {
  if (box.port === 143) throw new Error('The hub only reads a mailbox over TLS (port 993).')
  if (!settings.reach.thisMachineToo && onThisNetwork(box.host)) throw new Error(`${box.host} is on this hub’s own network. The hub only reads mailboxes out on the internet.`)
  const imap = new Imap(settings.connect({ host: box.host, port: box.port, ...(settings.reach.thisMachineToo ? {} : { lookup: safeLookup }) }), box, settings.waitMs)
  const whole = setTimeout(() => imap.fail(new Error(`Reading ${box.host} took more than ${seconds(settings.lookMs)}: it’s tried again next time.`)), settings.lookMs)
  try {
    await imap.greeted()
    await imap.signIn(box.user, password)
    const result = await work(imap, await imap.examine(box.folder))
    await imap.logout()
    return result
  } finally {
    clearTimeout(whole)
    imap.close()
  }
}

/** How many mails a mailbox's folder has now: what a check says, once it's signed in and found the folder. */
export function mailboxNow(box: Mailbox, password: string, settings = imapSettings): Promise<{ exists: number }> {
  return signedIn(box, password, settings, async (_imap, examined) => ({ exists: examined.exists }))
}

/**
 * The mail that came since `cursor`, oldest first, each as `read` makes it, and the cursor after it: at most
 * `mostAtOnce`, and a mail over the most the hub reads is passed over. With no cursor, or a folder whose UIDVALIDITY
 * changed, only where to start.
 */
export function newMail<T>(box: Mailbox, password: string, cursor: string | undefined, read: (raw: Buffer) => T | undefined, settings = imapSettings): Promise<{ mails: T[]; cursor: string }> {
  return signedIn(box, password, settings, async (imap, examined) => {
    const at = /^(\d+):(\d+)$/.exec(cursor ?? '')
    if (!at || at[1] !== examined.validity) {
      let top = examined.next - 1
      if (!examined.next && examined.exists) top = Math.max(0, ...(await imap.fetch('*', 'UID')).keys())
      return { mails: [], cursor: `${examined.validity}:${Math.max(0, top)}` }
    }
    const last = Number(at[2])
    if (examined.next && examined.next - 1 <= last) return { mails: [], cursor: `${examined.validity}:${last}` }
    const uids = (await imap.since(last)).slice(0, mostAtOnce)
    if (!uids.length) return { mails: [], cursor: `${examined.validity}:${last}` }
    const sizes = await imap.fetch(uidSet(uids), 'UID RFC822.SIZE')
    // Asked for a few at a time, so a look that runs long still keeps what it read.
    const groups: number[][] = [[]]
    let bytes = 0
    for (const uid of uids) {
      const size = Math.min(sizes.get(uid)?.size ?? 0, mailMostBytes)
      if (groups[groups.length - 1].length >= groupMails || (bytes && bytes + size > groupBytes)) {
        groups.push([])
        bytes = 0
      }
      groups[groups.length - 1].push(uid)
      bytes += size
    }
    const mails: T[] = []
    let reached = last
    const started = Date.now()
    for (const group of groups) {
      if (reached !== last && Date.now() - started > settings.lookMs / 2) break
      const wanted = group.filter((uid) => (sizes.get(uid)?.size ?? 0) <= mailMostBytes)
      const got = wanted.length ? await imap.fetch(uidSet(wanted), 'UID RFC822.SIZE BODY.PEEK[]') : new Map<number, { raw?: Buffer }>()
      for (const uid of wanted) {
        const raw = got.get(uid)?.raw
        const one = raw && raw.length <= mailMostBytes ? read(raw) : undefined
        if (one !== undefined) mails.push(one)
      }
      reached = group[group.length - 1]
    }
    return { mails, cursor: `${examined.validity}:${reached}` }
  })
}
