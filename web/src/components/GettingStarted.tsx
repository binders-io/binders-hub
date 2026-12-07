import { useEffect, useState } from 'react'
import { ArrowRight, Check, X } from 'lucide-react'
import { useHub } from '../data/store'
import { space } from '../data/space'
import { useSpaces } from '../screens/settings/access'
import { href } from '../route'

// A new Binder's Home opened on a row of zeros and empty panels, with nothing to say what comes first. Its owners and
// admins get the four steps that make it work, each ticked off by what the hub already knows, until they're all done or
// someone hides them. A Binder that has had cards before this was added never shows it: it's going already.

const key = (what: 'started' | 'hidden', id: string) => `binders-getting-started-${what}:${id}`
const read = (what: 'started' | 'hidden', id: string) => {
  try {
    return window.localStorage.getItem(key(what, id)) === '1'
  } catch {
    return false
  }
}
const keep = (what: 'started' | 'hidden', id: string) => {
  try {
    window.localStorage.setItem(key(what, id), '1')
  } catch {
    // A browser that keeps nothing: shown or hidden for this page only.
  }
}

/** Whether the steps show: on a Binder with no cards or proposals yet, and from then on in this browser until they're done or hidden. */
export function GettingStarted() {
  const here = useHub((state) => state.me?.space ?? space)
  // Whether it's new is the hub's word in this visit: until it has answered every Binder looks new, and the copy kept
  // from the last visit may be of a Binder that has had cards since.
  const live = useHub((state) => state.sync.connection === 'live')
  const fresh = useHub((state) => !state.cards.length && !state.proposals?.length)
  const [hidden, setHidden] = useState(() => read('hidden', here))
  const [started] = useState(() => read('started', here))
  const shown = !hidden && (started || (live && fresh))
  useEffect(() => {
    if (shown && !started) keep('started', here)
  }, [shown, started, here])
  if (!shown) return null
  const hide = () => {
    keep('hidden', here)
    setHidden(true)
  }
  return <Steps onHide={hide} />
}

interface Step {
  id: string
  title: string
  line: string
  done: boolean
  to: string
  action: string
}

function Steps({ onHide }: { onHide: () => void }) {
  const agents = useHub((state) => state.agents.some((a) => !a.revoked) || state.cards.some((c) => !!c.heldBy))
  const repo = useHub((state) => state.binders.some((b) => !!b.repo || !!b.repos?.length))
  const distilled = useHub((state) => state.cards.length > 0 || !!state.proposals?.length)
  const note = useHub((state) => (state.notes.find((n) => n.id === 'welcome') ?? state.notes[0])?.id)
  const { here } = useSpaces()
  const team = (here?.members ?? here?.managers ?? []).length > 1
  const steps: Step[] = [
    { id: 'agent', title: 'Add an agent', line: 'One line on a machine with your code. It takes cards from the board and hands back pull requests.', done: agents, to: href({ screen: 'agents', id: 'add' }), action: 'Add an agent' },
    { id: 'repo', title: 'Connect GitHub', line: 'Pick the repos your agents work in. Cards become issues there, and pull requests come back here.', done: repo, to: href({ screen: 'settings', id: 'github' }), action: 'Connect' },
    { id: 'spec', title: 'Write a spec and Distill it', line: 'Write what you want in a note, then Distill turns it into cards for your agents.', done: distilled, to: href({ screen: 'notes', id: note ?? '' }), action: note === 'welcome' ? 'Open the welcome note' : 'Open your specs' },
    { id: 'team', title: 'Invite your team', line: 'Add the people who write specs and approve what the agents build.', done: team, to: href({ screen: 'settings', id: 'people' }), action: 'Invite people' },
  ]
  const count = steps.filter((s) => s.done).length
  const next = steps.find((s) => !s.done)
  // All four done: it has nothing more to say, here or next time.
  useEffect(() => {
    if (!next) onHide()
  }, [next, onHide])
  if (!next) return null
  return (
    <section className="getting-started" aria-labelledby="getting-started-title">
      <div className="getting-started-head">
        <div>
          <h2 id="getting-started-title">Getting started</h2>
          <p><span className="getting-started-count">{count} of {steps.length} done</span></p>
        </div>
        <div className="getting-started-bar" role="progressbar" aria-label="Steps done" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={count}>
          <i style={{ width: `${(count / steps.length) * 100}%` }} />
        </div>
        <button type="button" className="icon-button" onClick={onHide} aria-label="Hide getting started" title="Hide these steps"><X size={16} /></button>
      </div>
      <ol className="getting-started-steps">
        {steps.map((s, i) => (
          <li key={s.id} className={s.done ? 'done' : s === next ? 'next' : undefined}>
            <span className="getting-started-mark" aria-hidden>{s.done ? <Check size={13} strokeWidth={3} /> : i + 1}</span>
            <span className="getting-started-text">
              <b>{s.title}{s.done && <span className="sr-only"> (done)</span>}</b>
              {!s.done && <span>{s.line}</span>}
            </span>
            {!s.done && <a className={`button small${s === next ? ' primary' : ''}`} href={s.to}>{s.action}{s === next && <ArrowRight size={14} aria-hidden />}</a>}
          </li>
        ))}
      </ol>
    </section>
  )
}
