import { useEffect, useRef, useState, type ReactNode } from 'react'
import { CopyButton, SavedText } from './listenParts'
import { HearingPart, ReachPart, SourcePart, hasSecret, kindHint, kindIcon, kindName, kindOrder, type ListenerChange } from './listenSources'
import { AnimatePresence } from 'motion/react'
import { Inbox, Plus, TriangleAlert } from 'lucide-react'
import { call } from '../../data/api'
import { loadListeners, type ListenerView, type ListenView } from '../../data/listen'
import { eitherWay, type Hearing, type ListenerKind } from '../../../../shared/listen.ts'
import { useHub } from '../../data/store'
import { useUI } from '../../ui'
import { ConfirmButton } from '../../components/ConfirmButton'
import { attempt, toast } from '../../components/Toast'
import { Dialog, EmptyState, Guided, Row, Rows, Section, Skeleton, Status, type GuidedOption, type GuidedStep } from '../../kit'
import { Saved, WhoCan } from './shared'
import { useBinderAccess, useSaved } from './access'

type Mode = 'off' | 'watch' | 'on'

const modes: [Mode, string][] = [['off', 'Off'], ['watch', 'Watch'], ['on', 'On']]

/** What the choice a listener is in means, in one line. */
const modeLine = (mode: Mode, folder: string) =>
  mode === 'off' ? 'It hears nothing.'
    : mode === 'watch' ? 'The hub says what it would file in Came in, and files nothing.'
      : `Each thing it hears becomes a note in ${folder}.`

/** A secret the hub has just made: said once, and kept only here until it's dismissed. */
interface NewSecret { id: string; name: string; address: string; secret: string; kind: ListenerKind }

/** Off, Watch or On, as a state. A feed it can't read is failing whatever it's in. */
function modeStatus(listener: ListenerView) {
  if (listener.failing) return <Status tone="bad" title={listener.failing}>Can’t read it</Status>
  if (listener.mode === 'on') return <Status tone="ok">On</Status>
  if (listener.mode === 'watch') return <Status tone="waiting">Watch</Status>
  return <Status tone="off">Off</Status>
}

/**
 * This binder's listeners: what brings things into it from outside, each a row in Off, Watch or On with where its notes
 * go, opening to change it. Add a listener is one button, guided: what kind, then its name and folder, then for an
 * address to post to, its secret. Everyone here can read them; the hub says who may change them. A post address's
 * secret is shown once, when it is made or remade, and is held only in this component's state, never written down or
 * put in an address: in the dialog it was made in, or on the page if that dialog is closed before it's dismissed.
 */
export function Listeners() {
  const { managers } = useBinderAccess()
  const binders = useHub((state) => state.binders)
  const { binder: shownBinder } = useUI()
  const { saved, shown } = useSaved()
  const [view, setView] = useState<ListenView>()
  const [failed, setFailed] = useState(false)
  const [secret, setSecret] = useState<NewSecret>()
  const [open, setOpen] = useState<string>()
  const [adding, setAdding] = useState(false)
  const several = binders.length > 1
  const load = () => void loadListeners().then((found) => { setView(found); setFailed(false) }).catch(() => setFailed(true))
  useEffect(load, [])
  if (!view) {
    return failed
      ? <EmptyState icon={<TriangleAlert size={20} />} title="Couldn’t load the listeners" line="The hub didn’t answer just now." action={<button type="button" className="button" onClick={load}>Try again</button>} />
      : <div className="section-card listen-loading" aria-busy="true"><Skeleton lines={3} /></div>
  }
  const may = view.mayManage

  const replace = (listener: ListenerView) => setView((was) => was && { ...was, listeners: was.listeners.map((l) => (l.id === listener.id ? { ...l, ...listener } : l)) })
  const change = async (id: string, fields: ListenerChange, key: string) => {
    const done = await attempt(() => call<{ listener: ListenerView }>('PUT', `/api/listen/${id}`, fields))
    if (!done?.listener) return false
    replace(done.listener)
    saved(`${id}-${key}`)
    return true
  }
  const remove = async (listener: ListenerView) => {
    const done = await attempt(async () => { await call('DELETE', `/api/listen/${listener.id}`); return true })
    if (!done) return
    setOpen(undefined)
    setView((was) => was && { ...was, listeners: was.listeners.filter((l) => l.id !== listener.id) })
    setSecret((was) => (was?.id === listener.id ? undefined : was))
  }
  const remake = async (listener: ListenerView) => {
    const done = await attempt(() => call<{ secret: string }>('POST', `/api/listen/${listener.id}/secret`))
    if (done?.secret && listener.address) setSecret({ id: listener.id, name: listener.name, address: listener.address, secret: done.secret, kind: listener.kind })
  }
  const added = (listener: ListenerView, made?: string) => {
    setView((was) => was && { ...was, listeners: [...was.listeners, listener] })
    if (made && listener.address) setSecret({ id: listener.id, name: listener.name, address: listener.address, secret: made, kind: listener.kind })
  }
  const binderName = (id: string) => binders.find((b) => b.id === id)?.name ?? 'Another binder'
  const opened = view.listeners.find((l) => l.id === open)
  const addButton = <button type="button" className="button small" onClick={() => setAdding(true)}><Plus size={14} aria-hidden="true" />Add a listener</button>

  return (
    <div className="gh-sections">
      <WhoCan may={may} managers={managers} />
      {/* A secret whose dialog was closed before it was dismissed stays here, unmissable, until it is. */}
      {secret && !adding && open !== secret.id && <SecretBlock key={secret.id + secret.secret} {...secret} onDone={() => setSecret(undefined)} />}
      <Section title="Your listeners" lead="Each thing a listener hears becomes a note in a folder here." action={may && view.listeners.length ? addButton : undefined}
        more={<p>A new one starts in Watch: the hub says what it would file in Came in, and files nothing, until you turn it On. What comes from outside this binder waits for someone here to let it through before a folder’s rule starts work from it.</p>}>
        {view.listeners.length ? (
          <Rows label="Listeners">
            {view.listeners.map((listener) => {
              // Only one that's On files anything: the row said its notes went to the folder in Watch and Off too.
              const where = `${listener.folder}${several ? ` in ${binderName(listener.binderId)}` : ''}`
              const goes = listener.mode === 'on' ? `Notes go to ${where}` : listener.mode === 'watch' ? `Files nothing yet, would file in ${where}` : `Would file in ${where}`
              return (
                <Row key={listener.id} icon={kindIcon(listener.kind)} title={listener.name} meta={`${goes} · ${kindName[listener.kind]}`}
                  status={modeStatus(listener)} onPress={() => setOpen(listener.id)} />
              )
            })}
          </Rows>
        ) : <EmptyState compact icon={<Inbox size={18} />} title="No listeners yet" line="Nothing comes into this binder from outside it." action={may ? addButton : undefined} />}
      </Section>
      <AnimatePresence>
        {opened && (
          <ListenerDialog key={opened.id} listener={opened} may={may} where={several ? binderName(opened.binderId) : undefined}
            secret={secret?.id === opened.id ? secret : undefined} onSecretDone={() => setSecret(undefined)}
            saved={(key) => <Saved show={shown(`${opened.id}-${key}`)} />}
            onChange={(fields, key) => change(opened.id, fields, key)} onListener={replace} onRemove={() => void remove(opened)} onRemake={() => void remake(opened)} onClose={() => setOpen(undefined)} />
        )}
        {adding && <AddListener key="add" binders={binders} first={shownBinder !== 'all' && binders.some((b) => b.id === shownBinder) ? shownBinder : binders[0]?.id} secret={secret} onAdded={added} onListener={replace} onSecretDone={() => setSecret(undefined)} onClose={() => setAdding(false)} />}
      </AnimatePresence>
    </div>
  )
}

/** One listener: everything about it, to change for whoever may, and to read for anyone else. */
function ListenerDialog({ listener, may, where, secret, onSecretDone, saved, onChange, onListener, onRemove, onRemake, onClose }: {
  listener: ListenerView
  may: boolean
  /** The binder's name, when this binder has more than one. */
  where?: string
  /** Its new secret, while it's showing. */
  secret?: NewSecret
  onSecretDone: () => void
  saved: (key: string) => ReactNode
  onChange: (fields: ListenerChange, key: string) => Promise<boolean>
  onListener: (listener: ListenerView) => void
  onRemove: () => void
  onRemake: () => void
  onClose: () => void
}) {
  const id = `listen-${listener.id}`
  if (secret) {
    return (
      <Dialog title={listener.name} onClose={onClose} closeOnlyFromButton footer={<button type="button" className="button primary" onClick={onSecretDone}>I’ve copied it</button>}>
        <SecretPart {...secret} />
      </Dialog>
    )
  }
  return (
    <Dialog title={listener.name} onClose={onClose} footer={(
      <>
        {may && <ConfirmButton className="button danger dialog-foot-start" question="Remove it? Press again" label={`Remove ${listener.name}`} onConfirm={onRemove}>Remove</ConfirmButton>}
        {may && hasSecret(listener) && <ConfirmButton question="New secret? The old one stops. Press again" label={`New secret for ${listener.name}`} onConfirm={onRemake}>New secret</ConfirmButton>}
        <button type="button" className="button primary" onClick={onClose}>Done</button>
      </>
    )}>
      <div className="listen-card">
        <p className="listen-kind">{kindIcon(listener.kind, 14)}<span>{kindName[listener.kind]}{where ? ` · ${where}` : ''}</span></p>
        <div className="field">
          <span className="field-label" id={`${id}-mode-label`}>Hearing</span>
          {may ? (
            <div className="segmented listen-modes" role="radiogroup" aria-labelledby={`${id}-mode-label`}>
              {modes.map(([mode, label]) => (
                <button key={mode} type="button" role="radio" aria-checked={listener.mode === mode} className={listener.mode === mode ? 'on' : ''} onClick={() => listener.mode !== mode && void onChange({ mode }, 'mode')}>{label}</button>
              ))}
            </div>
          ) : <b className="listen-mode-name">{modes.find(([mode]) => mode === listener.mode)?.[1]}</b>}
          <span className="field-head"><span className="field-hint" id={`${id}-mode-line`}>{modeLine(listener.mode, listener.folder)}</span>{saved('mode')}</span>
        </div>

        {may ? (
          <SavedText id={`${id}-folder`} label="Folder" value={listener.folder} onSave={(folder) => onChange({ folder }, 'folder')} hint="Its notes go here. It’s made at the top of the binder if it isn’t there." saved={saved('folder')} />
        ) : <p className="listen-fact"><span className="field-label">Folder</span> {listener.folder}</p>}

        <ReachPart listener={listener} may={may} onChange={onChange} saved={saved} />
        {listener.kind === 'post' && <PostPart listener={listener} />}
        {(['slack', 'teams', 'sms', 'email'] as ListenerKind[]).includes(listener.kind) && <SourcePart listener={listener} may={may} onChange={onChange} saved={saved} onListener={onListener} />}
        {listener.kind === 'feed' && <FeedPart listener={listener} may={may} onChange={onChange} saved={saved} />}
        {listener.kind === 'github' && <p className="field-hint">It hears issues opened in this binder’s repos that the hub didn’t make. Someone in the Binder is heard, and anyone else is from outside.</p>}
      </div>
    </Dialog>
  )
}

/** An address to post to: the address. Who has it is said above it. */
function PostPart({ listener }: { listener: ListenerView }) {
  if (!listener.address) return null
  return (
    <div className="copy-row">
      <span className="field-label" id={`listen-address-${listener.id}`}>Address</span>
      <div className="token-value mono" aria-labelledby={`listen-address-${listener.id}`}><span>{listener.address}</span><CopyButton text={listener.address} what="the address" /></div>
    </div>
  )
}

/** A feed the hub reads: its address, how often, and why it can't when it can't. */
function FeedPart({ listener, may, onChange, saved }: { listener: ListenerView; may: boolean; onChange: (fields: { url?: string; everyMinutes?: number }, key: string) => Promise<boolean>; saved: (key: string) => ReactNode }) {
  const id = `listen-${listener.id}`
  const every = listener.everyMinutes ?? 15
  return (
    <>
      {listener.failing && <p className="setup-warning listen-failing" role="status"><TriangleAlert size={15} aria-hidden="true" /><span>{listener.failing}</span></p>}
      {may ? (
        <>
          <SavedText id={`${id}-url`} label="Feed address" value={listener.url ?? ''} inputMode="url" mono onSave={(url) => onChange({ url }, 'url')} saved={saved('url')} />
          <SavedText id={`${id}-every`} label="Read it every (minutes)" value={String(every)} type="number" min={5} max={1440} hint="Between 5 minutes and a day (1440)." onSave={(text) => onChange({ everyMinutes: Number.isFinite(Number(text)) && text !== '' ? Number(text) : 0 }, 'every')} saved={saved('every')} />
        </>
      ) : (
        <>
          <p className="listen-fact"><span className="field-label">Feed address</span> <span className="mono">{listener.url}</span></p>
          <p className="listen-fact"><span className="field-label">Read every</span> {every} minutes</p>
        </>
      )}
    </>
  )
}

/**
 * A new secret, shown once: the secret, a line that it won't be shown again, and a command to paste with the real address
 * and secret in it. Focus lands on it, so a keyboard gets there at once.
 */
function SecretPart({ name, address, secret, kind }: NewSecret) {
  const block = useRef<HTMLElement>(null)
  useEffect(() => block.current?.focus(), [])
  const mail = kind === 'email'
  const example = mail
    ? `curl -X POST "${address}" -H "Authorization: Bearer ${secret}" -H "Content-Type: message/rfc822" --data-binary @mail.eml`
    : `curl -X POST "${address}" -H "Authorization: Bearer ${secret}" -H "Content-Type: application/json" -d '{"title":"Hello","text":"Sent from my script"}'`
  return (
    <section className="listen-secret" ref={block} tabIndex={-1} aria-label={`The secret for ${name}`}>
      <p className="listen-secret-once"><TriangleAlert size={15} aria-hidden="true" /><span><b>It won’t be shown again.</b> Copy it now. If it’s lost, make a new one: the old one stops working.</span></p>
      <div className="copy-row">
        <span className="field-label">The secret for {name}</span>
        <div className="token-value mono"><span>{secret}</span><CopyButton text={secret} what="the secret" /></div>
      </div>
      <div className="copy-row">
        <span className="field-label">To try it</span>
        <div className="listen-code mono"><code>{example}</code></div>
        <div><CopyButton text={example} what="the command" /></div>
      </div>
      {mail ? (
        <p className="field-hint">A mail service that can’t set a header can add <span className="mono">?key={secret}</span> to the address, or put it in the address as a password (<span className="mono">https://binders:{secret}@…</span>). Postmark, Mailgun and SendGrid are read as they send; anything else posts the whole mail.</p>
      ) : (
        <p className="field-hint">A tool that can’t set a header can add <span className="mono">?key={secret}</span> to the address. The body can be JSON (<span className="mono">title</span>, <span className="mono">text</span>, <span className="mono">from</span>, <span className="mono">url</span>, <span className="mono">id</span>), a form, or plain text.</p>
      )}
    </section>
  )
}

/** A secret whose dialog was closed before it was dismissed: on the page, with its own way to dismiss it. */
function SecretBlock(props: NewSecret & { onDone: () => void }) {
  return (
    <div className="listen-secret-page">
      <SecretPart {...props} />
      <div className="listen-actions"><button type="button" className="button primary" onClick={props.onDone}>I’ve copied it</button></div>
    </div>
  )
}

/**
 * Add a listener, guided: what it listens to; then its name, the binder and folder its notes go to, and for a service
 * how the hub hears it, and a feed's address, a mailbox or a Twilio number; then, for a service, the steps to set it up
 * with its keys and a check, and for an address to post to or forwarded mail, its secret, shown once.
 */
function AddListener({ binders, first, secret, onAdded, onListener, onSecretDone, onClose }: {
  binders: { id: string; name: string }[]
  first?: string
  secret?: NewSecret
  onAdded: (listener: ListenerView, secret?: string) => void
  onListener: (listener: ListenerView) => void
  onSecretDone: () => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [binderId, setBinderId] = useState<string>()
  const [folder, setFolder] = useState('Inbox')
  const [url, setUrl] = useState('')
  const [hearing, setHearing] = useState<Hearing>('told')
  const [host, setHost] = useState('')
  const [user, setUser] = useState('')
  const [number, setNumber] = useState('')
  const [making, setMaking] = useState(false)
  const [made, setMade] = useState<ListenerView>()
  const chosen = binderId ?? first
  const service = (k: ListenerKind) => k === 'slack' || k === 'teams' || k === 'sms' || k === 'email'
  const create = async (kind: ListenerKind, next: () => void) => {
    setMaking(true)
    const either = eitherWay.includes(kind)
    const done = await attempt(() => call<{ listener: ListenerView; secret?: string }>('POST', '/api/listen', {
      kind, name: name.trim(), ...(chosen ? { binderId: chosen } : {}), folder: folder.trim() || 'Inbox', ...(kind === 'feed' ? { url: url.trim() } : {}),
      ...(either ? { hearing } : {}),
      ...(kind === 'email' && hearing === 'asked' ? { mailbox: { host: host.trim(), user: user.trim() } } : {}),
      ...(kind === 'sms' && hearing === 'asked' ? { number: number.trim() } : {}),
    }))
    setMaking(false)
    if (!done?.listener) return
    onAdded(done.listener, done.secret)
    setMade(done.listener)
    if ((done.secret && done.listener.address) || service(kind)) return next()
    toast(`${done.listener.name} is listening, in Watch.`)
    onClose()
  }
  const options: GuidedOption[] = kindOrder.map((k) => ({ id: k, icon: kindIcon(k, 18), name: kindName[k], line: kindHint[k], recommended: k === 'slack' }))
  const steps = (kind: string): GuidedStep[] => {
    const k = kind as ListenerKind
    const asked = eitherWay.includes(k) && hearing === 'asked'
    const ready = !!name.trim() && !making && (k !== 'feed' || !!url.trim()) && (!(k === 'email' && asked) || (!!host.trim() && !!user.trim())) && (!(k === 'sms' && asked) || !!number.trim())
    const placeholder: Record<ListenerKind, string> = { feed: 'Release notes', github: 'Repo issues', post: 'Support form', slack: 'Team chat', teams: 'Teams', sms: 'Support line', email: 'Support mail' }
    const form: GuidedStep = {
      title: 'Its name and folder', lead: 'It starts in Watch: the hub says what it would file, and files nothing until you turn it On.',
      content: (nav) => (
        <form id="listen-add" className="form listen-add" onSubmit={(e) => { e.preventDefault(); if (ready) void create(k, nav.next) }}>
          <label className="field"><span className="field-label">Name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder={placeholder[k]} maxLength={60} autoComplete="off" />
          </label>
          {binders.length > 1 && (
            <label className="field"><span className="field-label">The binder its notes go in</span>
              <select value={chosen ?? ''} onChange={(e) => setBinderId(e.target.value)}>
                {binders.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
              </select>
            </label>
          )}
          <label className="field"><span className="field-label">Folder</span>
            <input value={folder} onChange={(e) => setFolder(e.target.value)} maxLength={80} autoComplete="off" />
            <span className="field-hint">Its notes go here. It’s made at the top of the binder if it isn’t there.</span>
          </label>
          {k === 'feed' && (
            <label className="field"><span className="field-label">Feed address</span>
              <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://example.com/feed.xml" inputMode="url" autoComplete="off" spellCheck={false} />
            </label>
          )}
          {eitherWay.includes(k) && <HearingPart listener={{ id: 'new', kind: k, hearing }} may picked={hearing} onPick={setHearing} />}
          {k === 'email' && asked && (
            <>
              <label className="field"><span className="field-label">IMAP server</span>
                <input className="mono" value={host} onChange={(e) => setHost(e.target.value)} placeholder="imap.gmail.com" autoComplete="off" spellCheck={false} />
              </label>
              <label className="field"><span className="field-label">Signs in as</span>
                <input className="mono" value={user} onChange={(e) => setUser(e.target.value)} placeholder="support@example.com" autoComplete="off" spellCheck={false} />
                <span className="field-hint">Its password is a key, set on the next step.</span>
              </label>
            </>
          )}
          {k === 'sms' && asked && (
            <label className="field"><span className="field-label">Twilio number</span>
              <input className="mono" value={number} onChange={(e) => setNumber(e.target.value)} placeholder="+15550100123" autoComplete="off" spellCheck={false} />
            </label>
          )}
        </form>
      ),
      footer: <button type="submit" form="listen-add" className="button primary" disabled={!ready}>Create</button>,
    }
    const shown = secret && secret.id === made?.id ? secret : undefined
    const secretStep: GuidedStep = {
      title: k === 'email' ? 'The secret mail services use' : 'Its address and secret',
      content: shown ? <SecretPart {...shown} /> : <p className="faint">The secret was dismissed.</p>,
      footer: (nav) => <button type="button" className="button primary" onClick={() => { onSecretDone(); if (service(k)) nav.next(); else nav.close() }}>I’ve copied it</button>,      noBack: true,
    }
    const setUp: GuidedStep = {
      title: `Set ${kindName[k] === 'Email' ? 'the mail' : kindName[k]} up`,
      lead: 'Follow the steps, save its keys, then check it. You can come back to this from its row.',
      content: made ? (
        <div className="listen-card">
          <SourcePart listener={made} may onChange={async (fields) => {
            const done = await attempt(() => call<{ listener: ListenerView }>('PUT', `/api/listen/${made.id}`, fields))
            if (done?.listener) { setMade(done.listener); onListener(done.listener) }
            return !!done?.listener
          }} saved={() => null} onListener={(listener) => { setMade(listener); onListener(listener) }} />
        </div>
      ) : <p className="faint">It wasn’t made.</p>,
      footer: (nav) => <button type="button" className="button primary" onClick={() => { toast(`${made?.name ?? 'It'} is listening, in Watch.`); nav.close() }}>Done</button>,
      closeOnlyFromButton: true,
      noBack: true,
    }
    if (k === 'post') return [form, secretStep]
    if (k === 'email' && !asked) return [form, secretStep, setUp]
    if (service(k)) return [form, setUp]
    return [form]
  }
  return <Guided title="Add a listener" question="What does it listen to?" options={options} steps={steps} onClose={onClose} />
}
