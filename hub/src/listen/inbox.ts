import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Entry } from '../../../shared/state.ts'
import type { Folder, Note } from '../../../shared/notes.ts'
import { eitherWay, heardDays, heardKept, heardMost, heardPerHour, listenerKeys, listenerKinds, reachedKinds, strengthOf, weakest, type Hearing, type Heard, type Listener, type ListenerKind, type NoteFrom, type Outcome, type Strength } from '../../../shared/listen.ts'
import { firstWords } from '../brain/captures.ts'
import { Refused, type Hub } from '../hub.ts'
import type { KV } from '../kv.ts'
import { log } from '../logger.ts'
import type { Sealer } from '../secrets.ts'
import { refusal, type Reach } from '../tell.ts'

// A Binder's inbox: what its listeners hear, and what becomes of it. Each thing heard is heard once, however often its
// source says it; how strongly it was said is worked out here, from the listener and the sender and never from its words;
// and with the listener on it becomes a note in the listener's folder, marked with where it came from. In Watch the hub
// only says what it would have done. What was heard, and what came of it, is kept in the Binder's store for a month as
// working notes of its own: the notes it made are what lasts.

const short = (text: string, length = 12) => createHash('sha256').update(text).digest('hex').slice(0, length)
const feedKey = 'heard-feed'
const heardKey = (listener: string, sourceId: string) => `heard:${listener}:${short(sourceId, 24)}`
const secretKey = (listener: string) => `listener-secret:${listener}`
const keysKey = (listener: string) => `listener-keys:${listener}`
const threadKey = (listener: string, thread: string) => `heard-thread:${listener}:${short(thread, 24)}`

/** A listener's keys, by name: what its kind is set up with (shared/listen.ts `listenerKeys`). */
export type Keys = Record<string, string>

/** The most listeners a binder has, and how long a name or a folder's may be. */
export const listenersMost = 20
const kinds: ListenerKind[] = listenerKinds
const modes: Listener['mode'][] = ['off', 'watch', 'on']
/** The folder a listener's notes go to when none is named. */
export const listenerFolder = 'Inbox'

/** A folder at the top of a binder, by name: the one that's there, or the change that makes it. Named as captures name theirs, so the two share one. */
export function topFolder(state: { folders: Folder[] }, binderId: string, name: string): { folder: Folder; made: boolean } {
  const clean = (name.trim() || listenerFolder).replace(/[/\\]+/g, ' ').slice(0, 80)
  const id = `folder-${clean.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'inbox'}-${short(`${binderId}\u0000${clean.toLowerCase()}`, 8)}`
  const found = state.folders.find((f) => f.id === id) ?? state.folders.find((f) => f.binderId === binderId && !f.parentId && f.name.toLowerCase() === clean.toLowerCase())
  return found ? { folder: found, made: false } : { folder: { id, binderId, name: clean }, made: true }
}

/**
 * Words from outside, as they go in a note: nothing in them is fetched when the note is opened, so no picture loads
 * from a sender's server, and no markup of theirs is drawn. They're cut to what a note holds.
 */
export function outsideWords(text: string) {
  return text.replace(/\r\n?/g, '\n').replace(/!\[/g, '!\\[').replace(/</g, '\\<').slice(0, heardMost).trim()
}

const oneLine = (text: string, most: number) => {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > most ? `${line.slice(0, most - 1)}…` : line
}

/** Who sent something, as a note and a row say it. */
const senderWords = (sender: Heard['sender']) => (sender?.login ? `@${sender.login}` : oneLine(sender?.name || sender?.address || '', 120)) || undefined

export interface ListenerFields {
  name?: string
  kind?: ListenerKind
  binderId?: string
  mode?: Listener['mode']
  folder?: string
  from?: Listener['from']
  url?: string
  everyMinutes?: number
  hearing?: Hearing
  takes?: Listener['takes']
  mailbox?: Listener['mailbox']
  number?: string
}

/** Whether a listener is let in with a secret the hub made: an address to post to, and mail a mail service forwards. */
export const hasSecret = (listener: Pick<Listener, 'kind' | 'hearing'>) => listener.kind === 'post' || (listener.kind === 'email' && listener.hearing !== 'asked')

/** How a kind's name reads when the hub refuses something about it. */
const kindWords: Record<ListenerKind, string> = { post: 'an address to post to', feed: 'a feed', github: 'GitHub', slack: 'Slack', teams: 'Microsoft Teams', sms: 'text messages', email: 'email' }

export class Inbox {
  private hub: Hub
  private kv: KV
  private sealer: Sealer
  private member: (login: string) => boolean
  private reach: Reach
  private now: () => number
  /** One thing at a time: what was heard is checked and kept in step, so the same thing arriving twice is heard once. */
  private line: Promise<unknown> = Promise.resolve()
  /** When each listener last took something, for its hourly limit. Forgotten when the hub restarts, which only lets a little more in. */
  private taken = new Map<string, number[]>()

  constructor(options: { hub: Hub; kv: KV; sealer: Sealer; member: (login: string) => boolean; reach?: Reach; now?: () => number }) {
    this.hub = options.hub
    this.kv = options.kv
    this.sealer = options.sealer
    this.member = options.member
    this.reach = options.reach ?? {}
    this.now = options.now ?? (() => Date.now())
  }

  listeners(): Listener[] {
    return this.hub.state.listeners ?? []
  }

  listener(id: string) {
    return this.listeners().find((l) => l.id === id)
  }

  private inLine<T>(work: () => Promise<T>): Promise<T> {
    const run = this.line.then(work, work)
    this.line = run.catch(() => undefined)
    return run
  }

  // Setting them up --------------------------------------------------------------------------------------------------

  /**
   * A listener, made or changed. The route says who may. A new post address comes with its secret, said this once.
   * What kind it is and which binder it's in are set when it's made, and stay.
   */
  async put(login: string, id: string | undefined, fields: ListenerFields): Promise<{ listener: Listener; secret?: string }> {
    const was = id ? this.listener(id) : undefined
    if (id && !was) throw new Refused('That listener is gone.')
    const state = this.hub.state
    const kind = was?.kind ?? fields.kind
    if (!kind || !kinds.includes(kind)) throw new Refused('Say what it listens to: an address to post to, a feed, GitHub, Slack, Microsoft Teams, text messages or email.')
    const binderId = was?.binderId ?? fields.binderId ?? state.binders[0]?.id
    if (!binderId || !state.binders.some((b) => b.id === binderId)) throw new Refused('Choose the binder its notes go in.')
    if (!was && this.listeners().length >= listenersMost) throw new Refused(`A Binder has at most ${listenersMost} listeners.`)
    const name = oneLine(fields.name ?? was?.name ?? '', 60)
    if (!name) throw new Refused('Give it a name, such as “Support mail”.')
    const mode = fields.mode ?? was?.mode ?? 'watch'
    if (!modes.includes(mode)) throw new Refused('A listener is off, watching, or on.')
    const folder = oneLine((fields.folder ?? was?.folder ?? listenerFolder).replace(/[/\\]+/g, ' '), 80) || listenerFolder
    const listener: Listener = { id: was?.id ?? `listener-${randomUUID().slice(0, 8)}`, binderId, name, kind, mode, folder, createdAt: was?.createdAt ?? new Date(this.now()).toISOString(), createdBy: was?.createdBy ?? login }
    // What the source said about itself when it was last checked stays. Why it couldn't hear is said again by the source if it still can't.
    for (const kept of ['account', 'site'] as const) if (was?.[kept]) listener[kept] = was[kept]
    if (reachedKinds.includes(kind)) {
      const from = fields.from ?? was?.from ?? 'anyone'
      if (from !== 'binder' && from !== 'anyone') throw new Refused(kind === 'post' ? 'Say who has its address: people in this Binder, or anyone.' : 'Say who can reach it: only people in this Binder, or anyone.')
      listener.from = from
    }
    if (eitherWay.includes(kind)) {
      const hearing = fields.hearing ?? was?.hearing ?? 'told'
      if (hearing !== 'told' && hearing !== 'asked') throw new Refused(`Say how the hub hears ${kindWords[kind]}: told by it, or asking it.`)
      listener.hearing = hearing
    }
    if (kind === 'slack') {
      const takes = fields.takes ?? was?.takes ?? 'all'
      if (takes !== 'all' && takes !== 'mentions') throw new Refused('Say what it takes: everything said where it’s been added, or only what mentions it.')
      listener.takes = takes
    }
    if (kind === 'email' && listener.hearing === 'asked') {
      const box = fields.mailbox ?? was?.mailbox
      const host = typeof box?.host === 'string' ? box.host.trim().toLowerCase() : ''
      const user = typeof box?.user === 'string' ? box.user.trim() : ''
      if (host || user) {
        if (!/^[a-z0-9.-]+$/.test(host) || host.length > 253) throw new Refused('Give the mailbox’s server as a name, such as imap.example.com.')
        const port = box?.port ?? 993
        if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Refused('A mailbox’s port is a number, usually 993.')
        const folderName = typeof box?.folder === 'string' && box.folder.trim() ? box.folder.trim().slice(0, 200) : 'INBOX'
        if (!user || user.length > 320) throw new Refused('Say who the hub signs in to the mailbox as.')
        listener.mailbox = { host, port, user, folder: folderName }
      }
    }
    if (kind === 'sms' && listener.hearing === 'asked') {
      const number = (fields.number ?? was?.number ?? '').replace(/[\s().-]/g, '')
      if (number && !/^\+[1-9]\d{6,14}$/.test(number)) throw new Refused('Give the number as Twilio writes it, starting with + and the country code.')
      if (number) listener.number = number
    }
    if ((kind === 'email' || kind === 'sms') && listener.hearing === 'asked') {
      const every = fields.everyMinutes ?? was?.everyMinutes ?? (kind === 'sms' ? 2 : 5)
      if (!Number.isInteger(every) || every < 1 || every > 1440) throw new Refused('Read it between every minute and once a day.')
      listener.everyMinutes = every
    }
    if (kind === 'feed') {
      const url = (fields.url ?? was?.url ?? '').trim()
      const wrong = refusal(url, this.reach)
      if (wrong) throw new Refused(wrong)
      const every = fields.everyMinutes ?? was?.everyMinutes ?? 15
      if (!Number.isInteger(every) || every < 5 || every > 1440) throw new Refused('Read it between every 5 minutes and once a day.')
      listener.url = url
      listener.everyMinutes = every
      // Another address starts from where that feed is now.
      if (was && was.url !== url) await this.kv.del(`feed-cursor:${listener.id}`)
    }
    await this.hub.record({ kind: 'user', login }, { type: 'listener.put', listener })
    // An address to post to, and mail forwarded by a mail service, come with a secret, said this once.
    if (was || !hasSecret(listener)) return { listener }
    return { listener, secret: await this.newSecret(listener.id) }
  }

  async remove(login: string, id: string) {
    if (!this.listener(id)) throw new Refused('That listener is gone.')
    await this.hub.record({ kind: 'user', login }, { type: 'listener.delete', id })
    await Promise.all([this.kv.del(secretKey(id)), this.kv.del(keysKey(id)), this.kv.del(`feed-cursor:${id}`), this.kv.del(`ask-cursor:${id}`)])
  }

  // A source's keys --------------------------------------------------------------------------------------------------

  /** A listener's keys, opened: none when it has none, or they can't be opened (the hub's secret changed). */
  async keys(id: string): Promise<Keys> {
    const sealed = await this.kv.get(keysKey(id))
    if (!sealed) return {}
    try {
      const keys = JSON.parse(this.sealer.open(sealed)) as unknown
      return keys && typeof keys === 'object' && !Array.isArray(keys) ? Object.fromEntries(Object.entries(keys).filter(([, value]) => typeof value === 'string')) as Keys : {}
    } catch {
      return {}
    }
  }

  /** Which of its kind's keys a listener has: the names, never the keys. */
  async keyNames(id: string) {
    return Object.keys(await this.keys(id)).sort()
  }

  /**
   * Sets some of a listener's keys: only the names its kind has, each up to 4,000 characters; an empty one is taken away.
   * The rest stay as they were. A source reads them afresh each time, so a changed key is used at once.
   */
  async setKeys(id: string, given: Record<string, unknown>) {
    const listener = this.listener(id)
    if (!listener) throw new Refused('That listener is gone.')
    const names = listenerKeys[listener.kind] ?? []
    if (!names.length) throw new Refused(`${kindWords[listener.kind][0].toUpperCase()}${kindWords[listener.kind].slice(1)} has no keys to set.`)
    const keys = await this.keys(id)
    for (const [name, value] of Object.entries(given ?? {})) {
      if (!names.includes(name)) throw new Refused(`${kindWords[listener.kind][0].toUpperCase()}${kindWords[listener.kind].slice(1)} has no key called ${name.slice(0, 40)}.`)
      if (typeof value !== 'string') throw new Refused('A key is words.')
      const clean = value.trim()
      if (clean.length > 4000) throw new Refused('That key is longer than the hub keeps.')
      if (clean) keys[name] = clean
      else delete keys[name]
    }
    if (Object.keys(keys).length) await this.kv.set(keysKey(id), this.sealer.seal(JSON.stringify(keys)))
    else await this.kv.del(keysKey(id))
    return Object.keys(keys).sort()
  }

  /**
   * Says on a listener why it can't hear, or that it can again, and what it's connected to when a source says: written
   * only when that changes, so a source that fails every minute doesn't write the log every minute.
   */
  async say(id: string, said: { failing?: string; account?: string; site?: string }) {
    const now = this.listener(id)
    if (!now) return
    const next: Listener = { ...now }
    if ((now.failing ?? '') !== (said.failing ?? '')) {
      if (said.failing) next.failing = oneLine(said.failing, 300)
      else delete next.failing
    }
    if (said.account !== undefined) {
      if (said.account) next.account = oneLine(said.account, 120)
      else delete next.account
    }
    if (said.site !== undefined) {
      if (said.site && /^https:\/\/[^\s<>"']+$/i.test(said.site)) next.site = said.site.slice(0, 300)
      else delete next.site
    }
    if (next.failing === now.failing && next.account === now.account && next.site === now.site) return
    await this.hub.record({ kind: 'hub' }, { type: 'listener.put', listener: next })
  }

  /** A new secret for a post address, or for mail forwarded to the hub, said once: the one before it stops working. */
  async newSecret(id: string) {
    const listener = this.listener(id)
    if (!listener || !hasSecret(listener)) throw new Refused('Only an address to post to, or mail forwarded to the hub, has a secret.')
    const secret = `bnl_${randomBytes(24).toString('base64url')}`
    await this.kv.set(secretKey(id), this.sealer.seal(secret))
    return secret
  }

  private async secretOf(id: string) {
    const sealed = await this.kv.get(secretKey(id))
    if (!sealed) return undefined
    try {
      return this.sealer.open(sealed)
    } catch {
      return undefined
    }
  }

  /**
   * Whether a post may come in: it carries the address's secret as a bearer token, or a signature of its body made with
   * it (`sha256=…`, as GitHub signs). Compared without saying how much of it was right.
   */
  async admits(id: string, given: { bearer?: string; signature?: string; raw?: Buffer }) {
    const secret = await this.secretOf(id)
    if (!secret) return false
    const same = (a: string, b: string) => {
      const [x, y] = [createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest()]
      return timingSafeEqual(x, y)
    }
    if (given.bearer) return same(given.bearer, secret)
    if (given.signature && given.raw) return same(given.signature, `sha256=${createHmac('sha256', secret).update(given.raw).digest('hex')}`)
    return false
  }

  // Hearing ----------------------------------------------------------------------------------------------------------

  /** Whether something was heard already; remembered for a month when it wasn't. */
  private async firstTime(listener: string, sourceId: string) {
    const key = heardKey(listener, sourceId)
    if (await this.kv.get(key)) return false
    await this.kv.set(key, '1', heardDays * 86_400)
    return true
  }

  /** Marks things as heard without doing anything about them: where a feed starts, so what was already there is left alone. */
  async seen(listenerId: string, sourceIds: string[]) {
    await this.inLine(async () => {
      for (const sourceId of sourceIds) await this.kv.set(heardKey(listenerId, sourceId), '1', heardDays * 86_400)
    })
  }

  private overLimit(listener: string) {
    const hourAgo = this.now() - 3_600_000
    const lately = (this.taken.get(listener) ?? []).filter((at) => at > hourAgo)
    if (lately.length >= heardPerHour) {
      this.taken.set(listener, lately)
      return true
    }
    lately.push(this.now())
    this.taken.set(listener, lately)
    return false
  }

  /**
   * What a listener heard, each thing once: what came of each, newest last. Nothing for a listener that's off or gone.
   * In Watch, nothing changes: each row says what would have been done.
   */
  take(listenerId: string, heard: Heard[]): Promise<Outcome[]> {
    return this.inLine(async () => {
      const outcomes: Outcome[] = []
      for (const one of heard) {
        const listener = this.listener(listenerId)
        if (!listener || listener.mode === 'off') break
        const sourceId = String(one.sourceId ?? '').slice(0, 1000)
        const text = typeof one.text === 'string' ? one.text : ''
        if (!sourceId || (!text.trim() && !one.title?.trim())) continue
        if (!(await this.firstTime(listener.id, sourceId))) continue
        outcomes.push(await this.settle(listener, { ...one, sourceId, text }))
      }
      if (outcomes.length) await this.keep(outcomes)
      return outcomes
    })
  }

  private async settle(listener: Listener, heard: Heard): Promise<Outcome> {
    const strength = strengthOf(listener, heard, this.member)
    const title = oneLine(heard.title?.trim() || firstWords(heard.text), 200) || 'Untitled'
    const sender = senderWords(heard.sender)
    const url = heard.url && /^https?:\/\/[^\s<>"']+$/i.test(heard.url) ? heard.url.slice(0, 2000) : undefined
    const row = (did: Outcome['did'], line: string, note?: string): Outcome => ({ id: randomUUID(), listener: listener.id, listenerName: listener.name, at: new Date(this.now()).toISOString(), ...(sender ? { sender } : {}), title, strength, did, line, ...(note ? { note } : {}), ...(url ? { url } : {}) })
    if (this.overLimit(listener.id)) return row('held', `Held: more than ${heardPerHour} things came through “${listener.name}” within an hour.`)
    const joins = heard.thread ? await this.threadNote(listener, heard.thread) : undefined
    if (listener.mode === 'watch') return row('would-note', joins ? `Would add it to “${oneLine(joins.title, 80)}”, the note of its thread.` : `Would file it under ${listener.folder}.`)
    try {
      if (joins) {
        await this.add(joins, heard, { sender, strength })
        return row('added', `Added to “${oneLine(joins.title, 80)}”, the note of its thread.`, joins.id)
      }
      const note = await this.file(listener, heard, { title, sender, url, strength })
      if (heard.thread) await this.kv.set(threadKey(listener.id, heard.thread), note.id, heardDays * 86_400)
      return row('noted', `Filed under ${listener.folder}.`, note.id)
    } catch (err) {
      log.warn({ listener: listener.id, why: err instanceof Error ? err.message : String(err) }, 'Couldn’t file what a listener heard')
      return row('held', `Couldn’t file it: ${err instanceof Refused ? err.message : 'the hub couldn’t write the note'}`)
    }
  }

  /** The note something heard becomes: in the listener's folder, saying where it came from, written by the hub. */
  private async file(listener: Listener, heard: Heard, said: { title: string; sender?: string; url?: string; strength: Strength }): Promise<Note> {
    const state = this.hub.state
    if (!state.binders.some((b) => b.id === listener.binderId)) throw new Refused('Its binder is gone.')
    const { folder, made } = topFolder(state, listener.binderId, listener.folder)
    const id = `note-in-${short(`${listener.id}\u0000${heard.sourceId}`, 16)}`
    const at = new Date(this.now()).toISOString()
    const when = heard.at && !Number.isNaN(Date.parse(heard.at)) ? new Date(heard.at) : new Date(this.now())
    // Names go in a line of the note as plain words: none of their marks is read as Markdown.
    const plain = (words: string) => words.replace(/[*_[\]<>`]/g, ' ').replace(/\s+/g, ' ').trim()
    const where = [`From ${(said.sender && plain(said.sender)) || 'outside'}${heard.place ? ` in ${plain(oneLine(heard.place, 80))}` : ''} through ${plain(listener.name)}`, `${when.toISOString().slice(0, 16).replace('T', ' ')} UTC`].join(' · ')
    const from: NoteFrom = { listener: listener.id, name: listener.name, kind: listener.kind, strength: said.strength, ...(said.sender ? { sender: said.sender } : {}), ...(said.url ? { url: said.url } : {}), ...(heard.thread ? { thread: heard.thread.slice(0, 500) } : {}) }
    const text = `# ${said.title.replace(/\n/g, ' ')}\n\n*${where}*${said.url ? ` · [Open it there](${said.url.replace(/[()\s]/g, (c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`)})` : ''}\n\n${outsideWords(heard.text)}\n`
    const note: Note = { id, title: said.title, binderId: listener.binderId, folderId: folder.id, editedAt: at, editedBy: 'hub', editors: [], text, from }
    const changes: Entry['change'][] = [...(made ? [{ type: 'folder.put' as const, folder }] : []), { type: 'note.put', note }]
    await this.hub.recordAll({ kind: 'hub' }, changes)
    return note
  }

  /**
   * The note a thread's earlier words became, while what's heard in it may still join it: it's this listener's, it's
   * there, and nobody has worked on it (written in it, or had work come of it). After that, what's heard in the thread
   * starts a note of its own.
   */
  private async threadNote(listener: Listener, thread: string): Promise<Note | undefined> {
    const id = await this.kv.get(threadKey(listener.id, thread))
    if (!id) return undefined
    const state = this.hub.state
    const note = state.notes.find((n) => n.id === id)
    if (!note || note.from?.listener !== listener.id) return undefined
    const worked = note.editors.length > 0 || (note.work?.length ?? 0) > 0 || state.proposals.some((p) => p.noteId === note.id) || state.cards.some((c) => c.noteId === note.id)
    return worked ? undefined : note
  }

  /**
   * Something heard in a thread, added to the end of its note under who said it and when. The note is as strong as the
   * weakest thing in it: words from outside joining it make it from outside, and a note let through waits to be let
   * through again, since what joined it hasn't been read.
   */
  private async add(note: Note, heard: Heard, said: { sender?: string; strength: Strength }) {
    const plain = (words: string) => words.replace(/[*_[\]<>`]/g, ' ').replace(/\s+/g, ' ').trim()
    const when = heard.at && !Number.isNaN(Date.parse(heard.at)) ? new Date(heard.at) : new Date(this.now())
    const line = `*${(said.sender && plain(said.sender)) || 'Someone'} · ${when.toISOString().slice(0, 16).replace('T', ' ')} UTC*`
    const text = `${note.text.replace(/\s+$/, '')}\n\n---\n\n${line}\n\n${outsideWords(heard.text) || (heard.title ? outsideWords(heard.title) : '')}\n`.slice(0, heardMost * 5)
    const strength = weakest(note.from?.strength ?? 'outside', said.strength)
    const { passed, ...rest } = note.from ?? ({} as NoteFrom)
    const from: NoteFrom = { ...rest, strength, ...(passed && strength !== 'outside' ? { passed } : {}) }
    await this.hub.record({ kind: 'hub' }, { type: 'note.put', note: { ...note, text, from, editedAt: new Date(this.now()).toISOString(), editedBy: 'hub' } })
  }

  // What came of it --------------------------------------------------------------------------------------------------

  /** "Came in": what was heard and what became of each, newest first. */
  async feed(): Promise<Outcome[]> {
    try {
      const raw = await this.kv.get(feedKey)
      const kept = raw ? (JSON.parse(raw) as Outcome[]) : []
      return Array.isArray(kept) ? kept.filter((o) => typeof o?.id === 'string' && typeof o.line === 'string') : []
    } catch (err) {
      log.warn({ why: err instanceof Error ? err.message : String(err) }, 'Couldn’t read what a Binder’s listeners heard')
      return []
    }
  }

  private async keep(outcomes: Outcome[]) {
    const rows = [...[...outcomes].reverse(), ...(await this.feed())].slice(0, heardKept)
    await this.kv.set(feedKey, JSON.stringify(rows), heardDays * 86_400)
    this.hub.emit('heard', outcomes.length)
  }

  /**
   * Takes back the note something heard became, while it's still as the hub left it: nobody has written in it, and no
   * work has come of it. It goes to the trash, as a note a person deletes does.
   */
  undo(login: string, outcomeId: string): Promise<Outcome> {
    return this.inLine(async () => {
      const rows = await this.feed()
      const row = rows.find((o) => o.id === outcomeId)
      if (!row) throw new Refused('That isn’t here any more.')
      if (row.did === 'undone') return row
      if (row.did === 'added') throw new Refused('It joined the note of its thread: change that note in Notes.')
      if (row.did !== 'noted' || !row.note) throw new Refused('Nothing was done about it, so there’s nothing to take back.')
      const state = this.hub.state
      const note = state.notes.find((n) => n.id === row.note)
      if (note) {
        const worked = note.editors.length > 0 || (note.work?.length ?? 0) > 0 || state.proposals.some((p) => p.noteId === note.id) || state.cards.some((c) => c.noteId === note.id)
        if (note.from?.listener !== row.listener || worked) throw new Refused('It has been worked on since: change it in Notes.')
        await this.hub.record({ kind: 'user', login }, { type: 'note.delete', id: note.id, by: login, at: new Date(this.now()).toISOString() })
      }
      const undone: Outcome = { ...row, did: 'undone', line: 'Taken back.' }
      await this.kv.set(feedKey, JSON.stringify(rows.map((o) => (o.id === outcomeId ? undone : o))), heardDays * 86_400)
      this.hub.emit('heard', 0)
      return undone
    })
  }

  /** A person read a note from outside and lets it through: its folder's rule may distill it from here. */
  async pass(login: string, noteId: string) {
    const note = this.hub.state.notes.find((n) => n.id === noteId)
    if (!note) throw new Refused('That note isn’t there any more.')
    if (!note.from) throw new Refused('That note didn’t come through a listener.')
    if (note.from.passed || note.from.strength !== 'outside') return
    await this.hub.record({ kind: 'user', login }, { type: 'note.pass', id: noteId, by: login, at: new Date(this.now()).toISOString() })
  }
}
