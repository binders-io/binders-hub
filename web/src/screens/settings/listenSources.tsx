import { useId, useState, type ReactNode } from 'react'
import { AtSign, CircleCheck, ExternalLink, Hash, KeyRound, Mail, MessageSquareText, Rss, TriangleAlert, Webhook } from 'lucide-react'
import { call } from '../../data/api'
import type { ListenerView } from '../../data/listen'
import { eitherWay, listenerKeys, reachedKinds, type Hearing, type Listener, type ListenerKind } from '../../../../shared/listen.ts'
import { attempt } from '../../components/Toast'
import { Github } from '../../components/Github'
import { Choice, CopyButton, SavedText } from './listenParts'

// Each kind of listener, as the settings show it: its name, icon and one line; who can reach it; and for a service
// (Slack, Microsoft Teams, text messages, email) how the hub hears it, the address to give it, the steps to set it up,
// its keys (typed in, never shown again) and a check of them. The hub says what it took and why it couldn't.

export const kindName: Record<ListenerKind, string> = {
  slack: 'Slack', teams: 'Microsoft Teams', email: 'Email', sms: 'Text messages',
  post: 'An address to post to', feed: 'A feed the hub reads', github: 'GitHub issues',
}

export const kindHint: Record<ListenerKind, string> = {
  slack: 'What’s said in the channels a Slack app of yours is in, or what mentions it.',
  teams: 'Messages that mention it in a team’s channels, through an outgoing webhook.',
  email: 'Mail to a mailbox the hub reads, or forwarded by a mail service.',
  sms: 'Texts and WhatsApp messages to a Twilio number.',
  post: 'Another tool posts to an address the hub gives you.',
  feed: 'An RSS, Atom or JSON feed the hub reads every so often.',
  github: 'Issues opened in this binder’s repos that the hub didn’t make.',
}

/** The order they're offered in: the services people talk in first. */
export const kindOrder: ListenerKind[] = ['slack', 'teams', 'email', 'sms', 'post', 'feed', 'github']

/** A listener's kind, as an icon. */
export const kindIcon = (kind: ListenerKind, size = 16): ReactNode => {
  switch (kind) {
    case 'slack': return <Hash size={size} />
    case 'teams': return <AtSign size={size} />
    case 'email': return <Mail size={size} />
    case 'sms': return <MessageSquareText size={size} />
    case 'post': return <Webhook size={size} />
    case 'feed': return <Rss size={size} />
    default: return <Github size={size} />
  }
}

/** Whether a listener is told by its source, so it has an address to give out. */
export const isTold = (listener: Pick<Listener, 'kind' | 'hearing'>) => listener.kind === 'post' || listener.kind === 'teams' || (eitherWay.includes(listener.kind) && listener.hearing !== 'asked')

/** Whether a listener is let in with a secret the hub made: an address to post to, and forwarded mail. */
export const hasSecret = (listener: Pick<Listener, 'kind' | 'hearing'>) => listener.kind === 'post' || (listener.kind === 'email' && listener.hearing !== 'asked')

export type ListenerChange = Partial<Pick<ListenerView, 'mode' | 'folder' | 'from' | 'url' | 'everyMinutes' | 'hearing' | 'takes' | 'mailbox' | 'number'>>

// Who can reach it ---------------------------------------------------------------------------------------------------

const reachWords: Partial<Record<ListenerKind, { legend: string; anyone: string; binder: string; binderHint: string }>> = {
  post: { legend: 'Who has its address', anyone: 'Anyone', binder: 'Only people in this Binder', binderHint: 'What comes counts as said by someone here.' },
  slack: { legend: 'Who can talk where it listens', anyone: 'Anyone', binder: 'Only people in this Binder', binderHint: 'Your team’s own channels: what’s said there counts as said by someone here.' },
  teams: { legend: 'Who can mention it', anyone: 'Anyone in the team', binder: 'Only people in this Binder', binderHint: 'A team of only your people: what they say counts as said by someone here.' },
  sms: { legend: 'Who texts the number', anyone: 'Anyone', binder: 'Only people in this Binder', binderHint: 'A number only your people have: what comes counts as said by someone here.' },
  email: { legend: 'Who sends it mail', anyone: 'Anyone', binder: 'Only people in this Binder', binderHint: 'An address only your people use: what comes counts as said by someone here.' },
}

/** Who can reach a listener, which says how strongly what it hears was said. Bots are always from outside. */
export function ReachPart({ listener, may, onChange, saved }: { listener: ListenerView; may: boolean; onChange: (fields: ListenerChange, key: string) => Promise<boolean>; saved: (key: string) => ReactNode }) {
  const words = reachWords[listener.kind]
  if (!words || !reachedKinds.includes(listener.kind)) return null
  const from = listener.from ?? 'anyone'
  const group = `listen-from-${listener.id}`
  if (!may) return <p className="listen-fact"><span className="field-label">{words.legend}</span> {from === 'binder' ? words.binder : words.anyone}</p>
  return (
    <fieldset className="field listen-from">
      <legend className="field-label">{words.legend}</legend>
      <Choice name={group} id={`${group}-anyone`} checked={from === 'anyone'} label={words.anyone} hint="What comes is from outside, and waits for someone here to let it through." onPick={() => void onChange({ from: 'anyone' }, 'from')} />
      <Choice name={group} id={`${group}-binder`} checked={from === 'binder'} label={words.binder} hint={words.binderHint} onPick={() => void onChange({ from: 'binder' }, 'from')} />
      {saved('from')}
    </fieldset>
  )
}

// How it's heard -----------------------------------------------------------------------------------------------------

const hearingWords: Partial<Record<ListenerKind, Record<Hearing, [string, string]>>> = {
  slack: {
    told: ['Slack posts to the hub', 'Slack sends each message to this hub’s address. Something on the internet must be able to reach the hub.'],
    asked: ['The hub keeps a line open', 'The hub connects to Slack itself (Socket Mode), so it hears even when nothing can reach it.'],
  },
  sms: {
    told: ['Twilio posts to the hub', 'Twilio sends each text to this hub’s address as it comes. Something on the internet must be able to reach the hub.'],
    asked: ['The hub reads Twilio', 'The hub reads the number’s new texts from Twilio every few minutes, so it hears even when nothing can reach it.'],
  },
  email: {
    told: ['A mail service forwards it', 'Postmark, Mailgun, SendGrid or a script of yours posts each mail to this hub’s address.'],
    asked: ['The hub reads a mailbox', 'The hub signs in to a mailbox (IMAP) every few minutes and reads what’s new, leaving it unread.'],
  },
}

/** Told or asked, for a service that can be either. */
export function HearingPart({ listener, may, onChange, saved, picked, onPick }: {
  listener: Pick<ListenerView, 'id' | 'kind' | 'hearing'>
  may: boolean
  onChange?: (fields: ListenerChange, key: string) => Promise<boolean>
  saved?: (key: string) => ReactNode
  /** In a form that hasn't made the listener yet: the choice is kept here until it's made. */
  picked?: Hearing
  onPick?: (hearing: Hearing) => void
}) {
  const words = hearingWords[listener.kind]
  if (!words) return null
  const hearing = picked ?? listener.hearing ?? 'told'
  const group = `listen-hearing-${listener.id}`
  if (!may) return <p className="listen-fact"><span className="field-label">How it connects</span> {words[hearing][0]}</p>
  return (
    <fieldset className="field listen-from">
      <legend className="field-label">How it connects</legend>
      {(['told', 'asked'] as Hearing[]).map((way) => (
        <Choice key={way} name={group} id={`${group}-${way}`} checked={hearing === way} label={words[way][0]} hint={words[way][1]}
          onPick={() => { if (onPick) onPick(way); else if (way !== listener.hearing) void onChange?.({ hearing: way }, 'hearing') }} />
      ))}
      {saved?.('hearing')}
    </fieldset>
  )
}

// Its keys -----------------------------------------------------------------------------------------------------------

interface KeyField {
  label: string
  hint: string
  placeholder?: string
  /** Only for one way of hearing; both when it isn't said. */
  hearing?: Hearing
}

const keyFields: Record<string, KeyField> = {
  'slack.signingSecret': { label: 'Signing secret', hint: 'On the app’s Basic Information page, under App Credentials. Slack signs each post with it.', hearing: 'told' },
  'slack.appToken': { label: 'App-level token', placeholder: 'xapp-…', hint: 'On the app’s Basic Information page: generate one under App-Level Tokens, with connections:write.', hearing: 'asked' },
  'slack.botToken': { label: 'Bot token', placeholder: 'xoxb-…', hint: 'On OAuth & Permissions, once the app is installed. With it, notes say who said what and in which channel, and link to it.' },
  'teams.securityToken': { label: 'Security token', hint: 'Teams shows it once, when the outgoing webhook is made. Teams signs each post with it.' },
  'sms.accountSid': { label: 'Account SID', placeholder: 'AC…', hint: 'On the Twilio console’s home page, under Account Info.' },
  'sms.authToken': { label: 'Auth token', hint: 'Next to the Account SID. Twilio signs each post with it.' },
  'email.password': { label: 'Password', hint: 'The mailbox’s password: for Gmail, iCloud and Fastmail, an app password made for the hub.', hearing: 'asked' },
  'email.signingKey': { label: 'Mailgun signing key', hint: 'Only for Mailgun, and only if you’d rather it signed its posts than used the secret: its HTTP webhook signing key.', hearing: 'told' },
}

/** The keys a listener is set up with, as fields: typed in and saved, said only to be set, never shown again. */
function KeysPart({ listener, onKeys }: { listener: ListenerView; onKeys: (keys: string[]) => void }) {
  const id = useId()
  const names = (listenerKeys[listener.kind] ?? []).filter((name) => {
    const field = keyFields[`${listener.kind}.${name}`]
    return field && (!field.hearing || field.hearing === (listener.hearing ?? 'told'))
  })
  const [typed, setTyped] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  if (!names.length) return null
  const set = new Set(listener.keys ?? [])
  const changed = Object.entries(typed).filter(([, value]) => value.trim())
  const save = async () => {
    setSaving(true)
    const done = await attempt(() => call<{ keys: string[] }>('PUT', `/api/listen/${listener.id}/keys`, Object.fromEntries(changed)))
    setSaving(false)
    if (!done) return
    setTyped({})
    onKeys(done.keys)
  }
  return (
    <form className="listen-keys" onSubmit={(e) => { e.preventDefault(); if (changed.length && !saving) void save() }} aria-label="Its keys">
      <p className="field-label listen-keys-head"><KeyRound size={14} aria-hidden="true" />Keys</p>
      {names.map((name) => {
        const field = keyFields[`${listener.kind}.${name}`]!
        const fieldId = `${id}-${name}`
        return (
          <div className="field" key={name}>
            <div className="field-head">
              <label className="field-label" htmlFor={fieldId}>{field.label}</label>
              <span className={`listen-key-state${set.has(name) ? ' set' : ''}`}>{set.has(name) ? 'Set' : 'Not set'}</span>
            </div>
            <input id={fieldId} type="password" className="mono" value={typed[name] ?? ''} placeholder={set.has(name) ? 'Type a new one to replace it' : field.placeholder} autoComplete="off" spellCheck={false}
              aria-describedby={`${fieldId}-hint`} onChange={(e) => setTyped((was) => ({ ...was, [name]: e.target.value }))} />
            <span className="field-hint" id={`${fieldId}-hint`}>{field.hint}</span>
          </div>
        )
      })}
      <div className="listen-actions"><button type="submit" className="button small" disabled={!changed.length || saving}>{saving ? 'Saving…' : 'Save keys'}</button></div>
    </form>
  )
}

// Setting it up ------------------------------------------------------------------------------------------------------

/** The address Slack makes an app from, with the hub's manifest in it. */
const slackCreate = (manifest: unknown) => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(manifest))}`

/** The steps to set a service up, in order, for how the hub hears it. */
function setupSteps(listener: ListenerView): ReactNode[] {
  const asked = listener.hearing === 'asked'
  const outside = (href: string, words: string) => <a href={href} target="_blank" rel="noreferrer">{words}<ExternalLink size={12} aria-hidden="true" className="listen-out" /></a>
  switch (listener.kind) {
    case 'slack': return [
      <><b>Make the app.</b> {listener.manifest ? outside(slackCreate(listener.manifest), 'Create the Slack app') : 'Create a Slack app'}, choose your workspace and press Create: Slack makes it with everything the hub needs.</>,
      asked
        ? <><b>Give it a line.</b> On its Basic Information page, under App-Level Tokens, generate a token with <code>connections:write</code> and paste it below.</>
        : <><b>Copy its signing secret</b> from its Basic Information page, under App Credentials, and paste it below.</>,
      <><b>Install it</b> to your workspace from its Install App page, and paste the bot token below.</>,
      ...(asked ? [] : [<><b>Let Slack check the address.</b> On its Event Subscriptions page, press Retry if the address isn’t verified yet.</>]),
      <><b>Add it to channels.</b> Type <code>/invite @{listener.manifest ? (listener.manifest.features?.bot_user?.display_name ?? 'Binders') : 'Binders'}</code> in each channel it should hear. People can also message it directly.</>,
    ]
    case 'teams': return [
      <><b>Make the webhook.</b> In Teams, open the team’s ⋯ menu, then Manage team, Apps, and Create an outgoing webhook.</>,
      <><b>Name it</b> what people will mention, such as Binders, paste the address above as its callback URL, and create it.</>,
      <><b>Copy the security token</b> Teams shows (it shows it once) and paste it below.</>,
      <><b>Try it.</b> In a channel of that team, mention it with what you want filed. Teams shows the hub’s answer under the message.</>,
    ]
    case 'sms': return asked ? [
      <><b>Give the number</b> above, as Twilio writes it.</>,
      <><b>Copy the Account SID and auth token</b> from the {outside('https://console.twilio.com', 'Twilio console')} and paste them below.</>,
      <><b>That’s all.</b> The hub reads the number’s new texts every few minutes. Texts already there are left alone.</>,
    ] : [
      <><b>Open your number</b> in the {outside('https://console.twilio.com', 'Twilio console')}: Phone Numbers, Manage, Active numbers.</>,
      <><b>Point its texts here.</b> Under Messaging, set “A message comes in” to Webhook, HTTP POST, and paste the address above.</>,
      <><b>Copy the Account SID and auth token</b> from the console’s home page and paste them below. Twilio signs each text with the auth token.</>,
      <><b>For WhatsApp,</b> set the same address on your WhatsApp sender in Twilio.</>,
    ]
    case 'email': return asked ? [
      <><b>Give the mailbox</b> above: its IMAP server, who the hub signs in as, and the folder to read.</>,
      <><b>Make an app password</b> for the hub, and paste it below. Gmail: <span className="mono">imap.gmail.com</span>, an app password from your Google Account’s security page. iCloud: <span className="mono">imap.mail.me.com</span>, an app-specific password. Fastmail: <span className="mono">imap.fastmail.com</span>.</>,
      <><b>Microsoft 365</b> doesn’t let a mailbox be read with a password. Forward its mail to a mail service instead, and choose “A mail service forwards it”.</>,
    ] : [
      <><b>Choose a mail service</b> that receives mail for an address and posts it on. Each lets the hub in with this listener’s secret, made when it was added (New secret makes another).</>,
      <><b>Postmark:</b> in your server’s Inbound settings, set the webhook URL to the address above with <span className="mono">binders:SECRET@</span> after <span className="mono">https://</span>.</>,
      <><b>Mailgun:</b> make a route that forwards to the address above with <span className="mono">?key=SECRET</span> on the end, or paste Mailgun’s signing key below.</>,
      <><b>SendGrid:</b> in Inbound Parse, set the destination URL to the address above with <span className="mono">?key=SECRET</span> on the end.</>,
      <><b>Anything else:</b> post the whole mail as <span className="mono">message/rfc822</span> with the secret as a bearer token.</>,
    ]
    default: return []
  }
}

/** What the hub last found: what it's connected to, or why it can't hear. */
function SourceState({ listener, line }: { listener: ListenerView; line?: { ok: boolean; words: string } }) {
  if (line && !line.ok) return <p className="setup-warning listen-failing" role="status"><TriangleAlert size={15} aria-hidden="true" /><span>{line.words}</span></p>
  if (listener.failing) return <p className="setup-warning listen-failing" role="status"><TriangleAlert size={15} aria-hidden="true" /><span>{listener.failing}</span></p>
  if (listener.account || line?.ok) {
    return (
      <p className="listen-connected" role="status">
        <CircleCheck size={15} aria-hidden="true" />
        <span>{listener.account ? <>Connected to <b>{listener.account}</b>.</> : 'It works.'}{line?.words ? ` ${line.words}` : ''}</span>
      </p>
    )
  }
  return null
}

/**
 * A service, set up: what it's connected to or why it can't hear, how the hub hears it, what it takes, the mailbox or
 * number it reads, the address to give it, the steps, its keys, and Check it.
 */
export function SourcePart({ listener, may, onChange, saved, onListener }: {
  listener: ListenerView
  may: boolean
  onChange: (fields: ListenerChange, key: string) => Promise<boolean>
  saved: (key: string) => ReactNode
  /** The listener as the hub has it now, after its keys were saved or it was checked. */
  onListener: (listener: ListenerView) => void
}) {
  const [line, setLine] = useState<{ ok: boolean; words: string }>()
  const [checking, setChecking] = useState(false)
  const id = `listen-${listener.id}`
  const asked = listener.hearing === 'asked'
  const steps = setupSteps(listener)
  const check = async () => {
    setChecking(true)
    setLine(undefined)
    const done = await attempt(() => call<{ ok: boolean; account?: string; note?: string; line?: string; listener: ListenerView }>('POST', `/api/listen/${listener.id}/check`))
    setChecking(false)
    if (!done) return
    onListener(done.listener)
    setLine(done.ok ? { ok: true, words: done.note ?? '' } : { ok: false, words: done.line ?? 'It didn’t work.' })
  }
  return (
    <>
      <SourceState listener={listener} line={line} />
      {eitherWay.includes(listener.kind) && <HearingPart listener={listener} may={may} onChange={onChange} saved={saved} />}
      {listener.kind === 'slack' && (may ? (
        <fieldset className="field listen-from">
          <legend className="field-label">What it takes</legend>
          <Choice name={`${id}-takes`} id={`${id}-takes-all`} checked={(listener.takes ?? 'all') === 'all'} label="Everything said where it’s been added" hint="Each message in its channels. A reply in a thread joins the note its thread started." onPick={() => void onChange({ takes: 'all' }, 'takes')} />
          <Choice name={`${id}-takes`} id={`${id}-takes-mentions`} checked={listener.takes === 'mentions'} label="Only what mentions it" hint="For busy channels: only a message that @mentions the app, and direct messages to it." onPick={() => void onChange({ takes: 'mentions' }, 'takes')} />
          {saved('takes')}
        </fieldset>
      ) : <p className="listen-fact"><span className="field-label">What it takes</span> {listener.takes === 'mentions' ? 'Only what mentions it' : 'Everything said where it’s been added'}</p>)}
      {listener.kind === 'email' && asked && <MailboxPart listener={listener} may={may} onChange={onChange} saved={saved} />}
      {listener.kind === 'sms' && asked && (may
        ? <SavedText id={`${id}-number`} label="Twilio number" value={listener.number ?? ''} mono onSave={(number) => onChange({ number }, 'number')} hint="As Twilio writes it, with + and the country code: +15550100123." saved={saved('number')} />
        : <p className="listen-fact"><span className="field-label">Twilio number</span> <span className="mono">{listener.number}</span></p>)}
      {(listener.kind === 'email' || listener.kind === 'sms') && asked && may && (
        <SavedText id={`${id}-every`} label="Read it every (minutes)" value={String(listener.everyMinutes ?? (listener.kind === 'sms' ? 2 : 5))} type="number" min={1} max={1440} hint="Between every minute and once a day (1440)." onSave={(text) => onChange({ everyMinutes: Number.isFinite(Number(text)) && text !== '' ? Number(text) : 0 }, 'every')} saved={saved('every')} />
      )}
      {isTold(listener) && listener.address && (
        <div className="copy-row">
          <span className="field-label" id={`${id}-address`}>Address</span>
          <div className="token-value mono" aria-labelledby={`${id}-address`}><span>{listener.address}</span><CopyButton text={listener.address} what="the address" /></div>
        </div>
      )}
      {may && steps.length > 0 && (
        <details className="listen-steps" open={!listener.account}>
          <summary>How to set it up</summary>
          <ol>{steps.map((step, i) => <li key={i}>{step}</li>)}</ol>
        </details>
      )}
      {may && <KeysPart listener={listener} onKeys={(keys) => onListener({ ...listener, keys })} />}
      {may && (
        <div className="listen-actions">
          <button type="button" className="button small" onClick={() => void check()} disabled={checking}>{checking ? 'Checking…' : 'Check it'}</button>
          <span className="field-hint">{checking ? `Asking ${kindName[listener.kind] === 'Email' ? 'the mailbox' : kindName[listener.kind]}…` : 'Tries its keys and says what they reach.'}</span>
        </div>
      )}
    </>
  )
}

/** A mailbox the hub reads: its server, port, who it signs in as, and its folder. Kept as a whole when one of them changes. */
function MailboxPart({ listener, may, onChange, saved }: { listener: ListenerView; may: boolean; onChange: (fields: ListenerChange, key: string) => Promise<boolean>; saved: (key: string) => ReactNode }) {
  const id = `listen-${listener.id}-box`
  const box = listener.mailbox ?? { host: '', user: '', port: 993, folder: 'INBOX' }
  if (!may) return <p className="listen-fact"><span className="field-label">Mailbox</span> <span className="mono">{box.user} at {box.host}{box.folder && box.folder !== 'INBOX' ? `, ${box.folder}` : ''}</span></p>
  const put = (fields: Partial<NonNullable<Listener['mailbox']>>, key: string) => onChange({ mailbox: { ...box, ...fields } }, key)
  return (
    <div className="listen-box">
      <SavedText id={`${id}-host`} label="IMAP server" value={box.host} mono onSave={(host) => put({ host }, 'host')} hint="Such as imap.gmail.com." saved={saved('host')} />
      <SavedText id={`${id}-user`} label="Signs in as" value={box.user} mono onSave={(user) => put({ user }, 'user')} saved={saved('user')} />
      <SavedText id={`${id}-folder`} label="Folder" value={box.folder ?? 'INBOX'} onSave={(folder) => put({ folder }, 'boxfolder')} hint="INBOX, or a folder a rule files mail in." saved={saved('boxfolder')} />
      <SavedText id={`${id}-port`} label="Port" value={String(box.port ?? 993)} type="number" min={1} max={65535} hint="993: the hub reads a mailbox over TLS." onSave={(port) => put({ port: Number(port) || 993 }, 'port')} saved={saved('port')} />
    </div>
  )
}
