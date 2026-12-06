// Listeners: the ways something comes into a Binder from outside it. A listener belongs to one binder, and what it hears
// becomes notes in a folder there, where the folder's rule takes over. A source can be told (it posts to an address the
// hub gives out) or asked (the hub reads it every so often), so a hub nothing can reach still hears. How strongly
// something was said is decided by the hub from who sent it, never from its words.

/**
 * post: an address anything can post to. feed: an address the hub reads. github: issues the hub didn't make. slack, teams,
 * sms and email: what's said in a service, as the service says it, checked with the service's own signature or read with
 * its own keys.
 */
export type ListenerKind = 'post' | 'feed' | 'github' | 'slack' | 'teams' | 'sms' | 'email'

export const listenerKinds: ListenerKind[] = ['post', 'feed', 'github', 'slack', 'teams', 'sms', 'email']

/** The kinds whose senders the hub can't prove: who reaches them is said when they're set up, as `from`. */
export const reachedKinds: ListenerKind[] = ['post', 'slack', 'teams', 'sms', 'email']

/**
 * The keys a kind is set up with, by name: sealed on the hub, never shown again, and only said to be there. Each kind's
 * source says what it does with them.
 */
export const listenerKeys: Partial<Record<ListenerKind, readonly string[]>> = {
  slack: ['signingSecret', 'botToken', 'appToken'],
  teams: ['securityToken'],
  sms: ['accountSid', 'authToken'],
  email: ['password', 'signingKey'],
}

/**
 * How a source is heard. told: it posts to an address the hub gives out (the hub must be reachable). asked: the hub
 * keeps a line open to it or reads it every so often, so a hub nothing can reach still hears.
 */
export type Hearing = 'told' | 'asked'

/** The kinds that can be heard either way; the rest are only told (teams, post) or only asked (feed). */
export const eitherWay: ListenerKind[] = ['slack', 'sms', 'email']

/**
 * How strongly something was said. asked: by someone in the Binder, to the hub. heard: by someone in the Binder, or
 * through an address only they can reach. outside: by anyone else. Nothing outside is acted on: it waits for a person.
 */
export type Strength = 'asked' | 'heard' | 'outside'

export interface Listener {
  id: string
  /** The binder its notes go in. */
  binderId: string
  name: string
  kind: ListenerKind
  /** off: it hears nothing. watch: it says what it would do, and does nothing. on: it does it. */
  mode: 'off' | 'watch' | 'on'
  /** The folder its notes go to, by name: made at the top of the binder when it isn't there. */
  folder: string
  /** A post address: who has it. Only people in this Binder (what comes is heard), or anyone (it's from outside). */
  from?: 'binder' | 'anyone'
  /** A feed: the address the hub reads, and how many minutes between looks. A mailbox or a Twilio number: how often it's read. */
  url?: string
  everyMinutes?: number
  /** How a source that can be either is heard: told (the default) or asked. */
  hearing?: Hearing
  /** A chat: everything said where it's been added, or only what mentions it. */
  takes?: 'all' | 'mentions'
  /** A mailbox the hub reads: where, as whom, and which folder. Its password is one of the listener's keys. */
  mailbox?: { host: string; port?: number; user: string; folder?: string }
  /** A Twilio number the hub reads: the number, as Twilio writes it (+15550100). */
  number?: string
  /** What it's connected to, as the source said when it was last checked: "Acme on Slack", a number, a mailbox. */
  account?: string
  /** The source's own web address for it, where links to what it heard start (https://acme.slack.com). */
  site?: string
  createdAt: string
  createdBy: string
  /** Why it can't hear, until it can: a feed that doesn't answer, keys a service refuses, posts that don't verify. */
  failing?: string
}

/** One thing a source says happened, as every listener hands it over. */
export interface Heard {
  /** The source's own name for it: the same one handed over twice is heard once. */
  sourceId: string
  /** What it belongs with at the source: a mail's thread, a conversation, an issue. What's heard in a thread joins its note. */
  thread?: string
  /** Where at the source it was said, in words: "#support", "Support mail", "+1 555 0100". */
  place?: string
  /** When it happened there, as an ISO date. */
  at?: string
  /** Who sent it, as far as the source says. `login` only when the source proves it (GitHub). */
  sender?: { name?: string; address?: string; login?: string; bot?: boolean }
  title?: string
  text: string
  /** Where it is at the source. */
  url?: string
}

/** Where a note came from, kept on it. */
export interface NoteFrom {
  listener: string
  /** The listener's name and kind when it arrived: the listener may be renamed or gone since. */
  name: string
  kind: ListenerKind
  strength: Strength
  sender?: string
  url?: string
  /** A person in the Binder read it and let it through: its folder's rule may distill it now. */
  passed?: { by: string; at: string }
  /** The source's thread it holds: what's heard in it later is added to this note while nobody has worked on it. */
  thread?: string
}

/** What became of something heard, in the hub's words: one row of "Came in". */
export interface Outcome {
  id: string
  listener: string
  listenerName: string
  at: string
  sender?: string
  title: string
  strength: Strength
  /**
   * noted: it's a note. added: it joined the note of its thread. would-note: in Watch, it would be. held: over the
   * listener's limit, or it couldn't be filed. undone: taken back.
   */
  did: 'noted' | 'added' | 'would-note' | 'held' | 'undone'
  line: string
  /** The note it made. */
  note?: string
  url?: string
}

/** The most a listener takes in an hour: past it, what comes is held, and its admins can see why. */
export const heardPerHour = 120
/** How long what was heard is remembered, and how many rows "Came in" keeps. */
export const heardDays = 30
export const heardKept = 500
/** The most of one thing's words that are kept. */
export const heardMost = 20_000

/** How strongly something was said, from the listener it came through and who sent it. `member`: whether a login is in the Binder. */
export function strengthOf(listener: Pick<Listener, 'kind' | 'from'>, heard: Pick<Heard, 'sender'>, member: (login: string) => boolean): Strength {
  if (heard.sender?.bot) return 'outside'
  if (listener.kind === 'github') return heard.sender?.login && member(heard.sender.login) ? 'heard' : 'outside'
  if (reachedKinds.includes(listener.kind)) return listener.from === 'binder' ? 'heard' : 'outside'
  return 'outside'
}

/** The weaker of two: what's in a note is as strong as the weakest thing in it. */
export const weakest = (a: Strength, b: Strength): Strength => (a === 'outside' || b === 'outside' ? 'outside' : a === 'heard' || b === 'heard' ? 'heard' : 'asked')

/** Whether a note's folder rule may distill it without a person: not one from outside until someone has let it through. */
export const mayDistill = (from: NoteFrom | undefined) => !from || from.strength !== 'outside' || !!from.passed

/** Whether work from a note may be accepted without a person: only what was asked of the hub, by someone in the Binder. */
export const mayAccept = (from: NoteFrom | undefined) => !from || from.strength === 'asked'
