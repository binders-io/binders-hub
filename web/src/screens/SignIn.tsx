import { signInHref } from '../data/space'
import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, RotateCw, WifiOff } from 'lucide-react'
import { Github } from '../components/Github'
import { Logo } from '../components/Logo'
import { Skeleton } from '../kit'
import { useStore } from '../data/store'
import { attempt } from '../components/Toast'

/** Signing in: with GitHub, or, on a hub run on this machine with no GitHub app, with a name. */
export function SignIn() {
  const store = useStore()
  if (store.state.unreachable) return <Unreachable />
  return <Options />
}

/**
 * The page every way in is drawn on: the mark, the name, one line, and what to do, in the middle of the screen, with
 * which hub this is at its foot.
 */
export function SignInFrame({ title, line, children, foot }: { title: ReactNode; line?: ReactNode; children: ReactNode; foot?: ReactNode }) {
  return (
    <div className="sign-in">
      <SignInHero />
      <div className="sign-in-side">
        <main className="sign-in-card">
          <Logo size={48} />
          <div className="sign-in-words">
            <h1>{title}</h1>
            {line && <p className="sign-in-line">{line}</p>}
          </div>
          <div className="sign-in-actions">{children}</div>
        </main>
        <footer className="sign-in-foot">{foot ?? window.location.host}</footer>
      </div>
    </div>
  )
}

/**
 * Beside the way in on a wide window: what Binders is, in one line and three steps, over a small drawing of agents in
 * orbit around a hub, as the Network shows them. Only for the eye: the form beside it says all a screen reader needs.
 */
function SignInHero() {
  const orbit = (r: number, n: number, offset: number) => Array.from({ length: n }, (_, i) => {
    const a = offset + (i * Math.PI * 2) / n
    return <circle key={`${r}-${i}`} cx={160 + r * Math.cos(a)} cy={160 + r * Math.sin(a)} r={r > 100 ? 4 : 7} />
  })
  // The inner agents' lines to the hub, turning with them.
  const spokes = Array.from({ length: 4 }, (_, i) => {
    const a = (i * Math.PI * 2) / 4
    return <line key={`spoke-${i}`} className="spoke" x1="160" y1="160" x2={160 + 70 * Math.cos(a)} y2={160 + 70 * Math.sin(a)} />
  })
  return (
    <aside className="sign-in-hero" aria-hidden="true">
      <div className="sign-in-hero-brand"><Logo size={28} /><b>Binders Hub</b></div>
      <svg className="sign-in-orbit" viewBox="0 0 320 320">
        <circle className="ring" cx="160" cy="160" r="70" />
        <circle className="ring" cx="160" cy="160" r="128" />
        <g className="spin slow">{orbit(128, 7, 0.4)}</g>
        <g className="spin">{spokes}{orbit(70, 4, 0)}</g>
        <circle className="pulse" cx="160" cy="160" r="30" />
        <rect className="core" x="138" y="138" width="44" height="44" rx="12" />
        {/* The Binders mark on the hub, its page and lines drawn dark on the light tile. */}
        <g className="core-mark" transform="translate(138 138) scale(0.6875)">
          <rect x="20" y="12" width="29" height="40" rx="4.5" />
          <rect className="line" x="27" y="21" width="15" height="3.2" rx="1.6" />
          <rect className="line" x="27" y="28.5" width="13" height="3.2" rx="1.6" />
          <rect className="line" x="27" y="36" width="9" height="3.2" rx="1.6" />
          <circle cx="20" cy="23" r="4.6" />
          <circle cx="20" cy="41" r="4.6" />
        </g>
      </svg>
      <div className="sign-in-hero-words">
        <p className="sign-in-hero-title">Your agents, building from your specs.</p>
        <ol>
          <li><span><b>Write the spec.</b> Distill proposes the work in it.</span></li>
          <li><span><b>Agents build it</b> in your repos, on your machines.</span></li>
          <li><span><b>You review and ship</b> it, one change set at a time.</span></li>
        </ol>
      </div>
    </aside>
  )
}

/** The hub gave no answer, which isn't the same as being signed out: nothing to sign in to until it does. */
function Unreachable() {
  const store = useStore()
  const [trying, setTrying] = useState(false)
  const again = async () => {
    setTrying(true)
    await store.reconnect()
    setTrying(false)
  }
  return (
    <SignInFrame title="Binders" line={<span className="sign-in-problem" role="alert"><WifiOff size={15} aria-hidden="true" />Couldn’t reach the hub.</span>}>
      <button type="button" className="button primary big" disabled={trying} onClick={() => void again()}><RotateCw size={16} className={trying ? 'spin' : undefined} aria-hidden="true" /> {trying ? 'Trying…' : 'Try again'}</button>
    </SignInFrame>
  )
}

function Options() {
  const store = useStore()
  const [options, setOptions] = useState<{ github: boolean; dev: boolean }>()
  const [name, setName] = useState('')

  useEffect(() => {
    fetch('/auth/options').then((r) => r.json()).then(setOptions).catch(() => setOptions({ github: false, dev: false }))
  }, [])

  const byName = async (event: FormEvent) => {
    event.preventDefault()
    await attempt(() => store.signInByName(name))
  }

  return (
    <SignInFrame title="Sign in to Binders Hub" line="Specs become work, agents do it, and you ship it.">
      {!options && (
        <div className="sign-in-waiting" aria-busy="true">
          <Skeleton height={44} />
          <span className="sr-only" role="status">Reaching the hub…</span>
        </div>
      )}
      {options?.github && (
        <a className="button primary big" href={signInHref}><Github size={18} /> Sign in with GitHub</a>
      )}
      {options?.dev && (
        <form className="sign-in-dev" onSubmit={byName}>
          {options.github
            ? <div className="sign-in-or" aria-hidden="true"><span>or, on this machine</span></div>
            : <p className="sign-in-note">This hub has no GitHub app, so sign in with a name.</p>}
          <label htmlFor="dev-name" className="sr-only">{options.github ? 'Or, on this machine, by name' : 'Your name'}</label>
          <div className="sign-in-name">
            <input id="dev-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="your-name" autoComplete="username" autoCapitalize="none" spellCheck={false} />
            <button className={`button${options.github ? '' : ' primary'}`} disabled={!name.trim()}>Sign in<ArrowRight size={15} aria-hidden="true" /></button>
          </div>
        </form>
      )}
      {options && !options.github && !options.dev && <p className="sign-in-note">This hub has no way to sign in yet: set GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET on it.</p>}
    </SignInFrame>
  )
}
