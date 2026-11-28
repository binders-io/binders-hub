import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig } from 'motion/react'
import { AlertTriangle, Bot, Brain, ChartGantt, FileText, LayoutDashboard, GitPullRequestArrow, Menu, Monitor, Moon, Rocket, Search, Settings as SettingsIcon, SquareTerminal, Sun, Workflow, X } from 'lucide-react'
import { isOnline, sameValues, useActions, useClock, useHub, type State } from './data/store'
import { Kbd, PersonAvatar, leaveCard, usePhone } from './components/bits'
import { Github } from './components/Github'
import { BinderSwitcher } from './components/BinderSwitcher'
import { useBinderName } from './components/useBinderName'
import { poppedOut } from './components/notesLayout'
import { Palette } from './components/Palette'
import { ReaderLine } from './components/ReaderLine'
import { useMayChangeBinder } from './screens/settings/access'
import { Toast } from './components/Toast'
import { SideAgents } from './components/SideAgents'
import { openRow, useNotifications, useWaiting, waitingFor } from './data/notify'
import { Account, AgentTerminal, Agents, BrainScreen, ChangeSets, Delivery, Flow, Home, KitPage, Notes, prefetchScreens, Settings, Terminals, Timeline, Work } from './lazyScreens'
import { ErrorBoundary } from './components/ErrorBoundary'
import { UIContext, type UI } from './ui'
import { SignIn } from './screens/SignIn'
import { go, href, useRoute, type Route } from './route'
import { ContextMenuHost } from './components/ContextMenu'
import { useModal } from './components/useModal'
import { SwarmDialog } from './components/SwarmDialog'
import { ClaudeCodeDialog } from './components/ClaudeCode'
import { forAttention, screenOf } from '../../shared/waiting.ts'

/** The binder you're in, remembered in this browser; one that's gone falls back to the first. */
function useBinder(ids: string[]) {
  const [chosen, setChosen] = useState<string>(() => {
    try { return window.localStorage.getItem('binders-current') ?? '' } catch { return '' }
  })
  const binder = chosen === 'all' || ids.includes(chosen) ? chosen : (ids[0] ?? 'all')
  const setBinder = useCallback((id: string) => {
    setChosen(id)
    try { window.localStorage.setItem('binders-current', id) } catch { /* only a convenience */ }
  }, [])
  return [binder, setBinder] as const
}

// In the order the work runs: a question, a note, the board, what the board made, where it went. The number keys follow.
const nav: { route: Route; label: string; icon: typeof Workflow; key: string }[] = [
  { route: { screen: 'home' }, label: 'Home', icon: LayoutDashboard, key: '1' },
  { route: { screen: 'brain' }, label: 'Brain', icon: Brain, key: '2' },
  { route: { screen: 'notes', id: '' }, label: 'Notes', icon: FileText, key: '3' },
  { route: { screen: 'flow' }, label: 'Board', icon: Workflow, key: '4' },
  { route: { screen: 'changes', id: '' }, label: 'Change sets', icon: GitPullRequestArrow, key: '5' },
  { route: { screen: 'timeline' }, label: 'Timeline', icon: ChartGantt, key: '' },
  { route: { screen: 'delivery' }, label: 'Delivery', icon: Rocket, key: '6' },
  { route: { screen: 'agents' }, label: 'Agents', icon: Bot, key: '7' },
  { route: { screen: 'terminals' }, label: 'Terminals', icon: SquareTerminal, key: '8' },
  { route: { screen: 'settings' }, label: 'Settings', icon: SettingsIcon, key: '9' },
]

/**
 * A phone's tab bar: the screens a thumb wants most, the Brain second as the place to ask and decide. Change sets,
 * Delivery and Settings are in the menu, whose button says when something waits there.
 */
const tabs: { screen: Route['screen']; label: string }[] = [{ screen: 'home', label: 'Home' }, { screen: 'brain', label: 'Brain' }, { screen: 'flow', label: 'Board' }, { screen: 'notes', label: 'Notes' }, { screen: 'agents', label: 'Agents' }]

const titles: Record<Route['screen'], string> = { home: 'Home', flow: 'Board', notes: 'Notes', changes: 'Change sets', delivery: 'Delivery', timeline: 'Timeline', work: 'Card', agents: 'Agents', terminal: 'Terminal', terminals: 'Terminals', settings: 'Settings', account: 'Your account', brain: 'Brain', kit: 'Style guide' }

type Theme = 'system' | 'light' | 'dark'

/** White on black or black on white: the system's choice unless you pick one, remembered in this browser. */
function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      return (window.localStorage.getItem('binders-hub-theme') as Theme) || 'system'
    } catch {
      return 'system'
    }
  })
  useEffect(() => {
    const root = document.documentElement
    if (theme === 'system') root.removeAttribute('data-theme')
    else root.setAttribute('data-theme', theme)
    // Diagrams are drawn in the theme's colours; they redraw on this.
    window.dispatchEvent(new Event('binders-theme'))
    try {
      window.localStorage.setItem('binders-hub-theme', theme)
    } catch {
      // Remembered for this tab only.
    }
  }, [theme])
  return [theme, setTheme] as const
}

/** The tab's title: the screen, or the card or note that's open, with how many things wait on you in front of it. */
function usePageTitle(route: Route, signedOut: boolean, waiting: number) {
  const open = useHub((state) => (route.screen === 'work' ? state.cards.find((c) => c.id === route.id)?.title : route.screen === 'notes' ? state.notes.find((n) => n.id === route.id)?.title : undefined))
  const name = signedOut ? '' : open || titles[route.screen]
  const count = signedOut || !waiting ? '' : `(${waiting}) `
  useEffect(() => { document.title = `${count}${name ? `${name} · Binders Hub` : 'Binders Hub'}` }, [name, count])
}

/**
 * Going to another screen moves focus to its heading, for a keyboard or a screen reader: what was focused has gone or is
 * behind them, and the heading says where they are. Not when the screen has put focus in a field of its own.
 */
function useFocusOnScreenChange(screen: Route['screen']) {
  const heading = useRef<HTMLHeadingElement & HTMLParagraphElement>(null)
  const last = useRef(screen)
  useEffect(() => {
    if (last.current === screen) return
    last.current = screen
    const now = document.activeElement
    if (now instanceof HTMLElement && now.closest('.screen') && (now.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(now.tagName))) return
    heading.current?.focus({ preventScroll: true })
  }, [screen])
  return heading
}

/**
 * The counts beside the screens' names. A badge means something here waits on you (or on anyone, which includes you):
 * Board has questions, stopped cards, permissions and findings, Notes proposed cards and changes, Change sets what's to
 * approve, Delivery what's to promote. Agents is the one that isn't a call for attention: how many are online.
 */
function countsIn(state: State, binder: string): Partial<Record<Route['screen'], number>> {
  const counts: Partial<Record<Route['screen'], number>> = {}
  for (const row of forAttention(waitingFor(state, binder))) {
    const screen = screenOf[row.kind]
    counts[screen] = (counts[screen] ?? 0) + 1
  }
  counts.agents = state.agents.filter((a) => !a.revoked && isOnline(a)).length || undefined
  return counts
}

/** What a badge counts, for a hover. */
const countTitle = (screen: Route['screen'], n: number) => (screen === 'agents' ? `${n} online` : `${n} waiting on you`)

/** What waits in the screens a phone keeps in its menu, for a dot on the menu's button. */
const inMenu = (counts: Partial<Record<Route['screen'], number>>) => nav.filter((n) => n.route.screen !== 'agents' && !tabs.some((t) => t.screen === n.route.screen)).reduce((sum, n) => sum + (counts[n.route.screen] ?? 0), 0)

export default function App() {
  const [route, moving] = useRoute()
  const store = useActions()
  const binders = useHub((state) => state.binders)
  const signedOut = useHub((state) => state.signedOut)
  const allAgents = useHub((state) => state.agents)
  const connection = useHub((state) => state.sync.connection)
  const waiting = useHub((state) => state.sync.pending.length)
  const me = useHub((state) => state.me)
  const [palette, setPalette] = useState(false)
  // On a phone the sidebar is a menu, opened from the top bar and closed by going anywhere: it belongs to the screen it
  // was opened on, so the browser's Back closes it as a link in it does.
  const [menuOn, setMenuOn] = useState<string>()
  const setMenu = (open: boolean) => setMenuOn(open ? href(route) : undefined)
  const menu = menuOn === href(route)
  const [theme, setTheme] = useTheme()
  const binderName = useBinderName()
  // A phone has a top bar with the binder's name, a tab bar, and the sidebar as a menu.
  const phone = usePhone()
  const menuOpen = menu && phone
  const menuButton = useRef<HTMLButtonElement>(null)
  const sidebar = useModal<HTMLElement>(() => setMenu(false), { active: menuOpen, returnTo: menuButton })
  const heading = useFocusOnScreenChange(route.screen)
  const content = useRef<HTMLDivElement>(null)
  // Everything that waits on you, in every binder you're in: for the tab's title, the app's icon and notifications, which
  // are for when you're not looking at any one of them.
  const waitingAll = useWaiting()
  useNotifications(waitingAll, openRow)
  usePageTitle(route, signedOut, forAttention(waitingAll).length)
  const [binder, setBinder] = useBinder(useMemo(() => binders.map((b) => b.id), [binders]))
  const [splitting, setSplitting] = useState<string>()
  const [claudeCode, setClaudeCode] = useState(false)
  // What ⌘K asked, for the Brain to answer: not in the address, so a question stays out of the browser's history.
  const [asked, setAsked] = useState<{ question: string; at: number }>()
  // An agent going quiet changes the count with nothing else changing.
  useClock()
  const counts = useHub((state) => countsIn(state, binder), sameValues)
  const agents = useMemo(() => allAgents.filter((a) => !a.revoked), [allAgents])

  // A card opens full screen, with its whole way from the note to production.
  const ui = useMemo<UI>(() => ({ openItem: (id: string) => go({ screen: 'work', id }), openPalette: () => setPalette(true), binder, setBinder, splitCard: (id: string) => setSplitting(id), connectClaudeCode: () => setClaudeCode(true), askQuestion: (question: string) => { setAsked({ question, at: Date.now() }); go({ screen: 'brain' }) } }), [binder, setBinder])

  // A new note in the binder you're looking at, opened.
  const mayChange = useMayChangeBinder()
  const newNote = useCallback(() => {
    if (!mayChange) return
    const target = binder !== 'all' ? binder : binders[0]?.id
    go({ screen: 'notes', id: target ? store.addNote(target) : '' })
  }, [binder, binders, store, mayChange])

  const onKey = useCallback((event: KeyboardEvent) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault()
      setPalette((open) => !open)
      return
    }
    // New note: ⌘N where the browser lets a page have it (the hub installed as an app), ⌥⌘N anywhere. By the key's
    // place, as ⌥N types a character of its own.
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.code === 'KeyN') {
      event.preventDefault()
      newNote()
      return
    }
    const typing = event.target instanceof HTMLElement && (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName))
    if (typing || event.metaKey || event.ctrlKey || event.altKey) return
    // And N on its own, when you're not typing.
    if (event.code === 'KeyN' && !palette) {
      event.preventDefault()
      newNote()
      return
    }
    const target = nav.find((n) => n.key === event.key)
    if (target && !palette) go(target.route)
    // Escape leaves a card only when nothing else is open to take it: a menu, a picker or a dialog (the palette, the
    // phone's menu) closes first, as does a field being edited, which is typing above, and a toast with focus in it.
    if (event.key === 'Escape' && route.screen === 'work' && !palette && !event.defaultPrevented && !(event.target instanceof Element && event.target.closest('.toast')) && !document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) leaveCard()
  }, [palette, route.screen, newNote])

  useEffect(() => {
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onKey])

  useEffect(() => (signedOut ? undefined : prefetchScreens()), [signedOut])

  if (signedOut) {
    return (
      <>
        <SignIn />
        <Toast />
      </>
    )
  }

  const routeKey = href(route)
  // A card's own title is its page's heading.
  const Title = route.screen === 'work' ? 'p' : 'h1'
  // This binder has a GitHub App, but you haven't connected to it: the hub works in its repos, you can't act there as yourself.
  const unlinked = !!me?.github.app && !me.github.token

  // A popped-out note or chat: that alone, live like any other tab.
  if (poppedOut() !== 'none' && route.screen === 'notes') {
    return (
      <UIContext.Provider value={ui}>
        <div className="app popout">
          <main className="main"><div className="screen"><ErrorBoundary resetOn={routeKey}><Suspense fallback={<ScreenLoading />}><Notes id={route.id} /></Suspense></ErrorBoundary></div></main>
          <Toast />
          <ContextMenuHost />
        </div>
      </UIContext.Provider>
    )
  }

  const waitingInMenu = phone ? inMenu(counts) : 0

  return (
    <UIContext.Provider value={ui}>
      {/* Whoever asked for less motion gets fades, with nothing sliding or growing. */}
      <MotionConfig reducedMotion="user">
      <div className={`app${menuOpen ? ' menu-open' : ''}${route.screen === 'terminal' || route.screen === 'terminals' ? ' terminal-open' : ''}`}>
        {/* A button, as a link to #main would be a route. */}
        <button type="button" className="skip-link" onClick={() => content.current?.focus()}>Skip to the content</button>
        {menuOpen && <button type="button" className="menu-scrim" aria-label="Close the menu" onClick={() => setMenu(false)} />}
        <aside ref={sidebar} className="sidebar" aria-label="Sidebar" {...(menuOpen ? { role: 'dialog', 'aria-modal': true, 'aria-label': 'Menu', tabIndex: -1 } : {})} onClick={(e) => { if ((e.target as HTMLElement).closest('a')) setMenu(false) }}>
          <div className="sidebar-top">
            <BinderSwitcher binder={binder} onPick={setBinder} />
            {menuOpen && <button type="button" className="icon-button sidebar-close" onClick={() => setMenu(false)} aria-label="Close the menu"><X size={18} /></button>}
          </div>
          <button type="button" className="search-button" onClick={() => setPalette(true)}>
            <Search size={14} /> <span>Search or ask</span> <Kbd>⌘K</Kbd>
          </button>
          <nav className="nav" aria-label="Screens">
            {nav.map((n) => {
              const Icon = n.icon
              const on = n.route.screen === route.screen || (n.route.screen === 'agents' && route.screen === 'terminal')
              return (
                <a key={n.label} href={href(n.route)} className={on ? 'on' : undefined} aria-current={on ? 'page' : undefined}>
                  <Icon size={16} strokeWidth={2.2} />
                  <span>{n.label}</span>
                  {counts[n.route.screen] ? <em className={`count count-${n.route.screen}`} title={countTitle(n.route.screen, counts[n.route.screen]!)}>{counts[n.route.screen]}</em> : n.key ? <Kbd>{n.key}</Kbd> : null}
                </a>
              )
            })}
          </nav>

          <SideAgents agents={agents} />

          <footer className="side-foot">
            <span className={`sync ${connection}`} title={connection === 'live' ? 'Connected to the hub: changes save as you make them' : waiting ? `${waiting} changes wait in this browser for the hub` : 'The hub isn’t reachable'}>
              <i /> {connection === 'live' ? 'Hub' : connection === 'connecting' ? 'Connecting' : waiting ? `Offline · ${waiting} waiting` : 'Offline'}
            </span>
            <div className="theme-switch" role="group" aria-label="Appearance">
              {([['system', Monitor, 'Match the system'], ['light', Sun, 'Black on white'], ['dark', Moon, 'White on black']] as const).map(([value, Icon, label]) => (
                <button key={value} aria-pressed={theme === value} onClick={() => setTheme(value)} title={label} aria-label={label}>
                  <Icon size={13} />
                </button>
              ))}
            </div>
          </footer>
        </aside>

        <main className="main" inert={menuOpen}>
          <header className="topbar">
            <button type="button" ref={menuButton} className="icon-button menu-button" onClick={() => setMenu(true)} aria-label="Menu" aria-describedby={waitingInMenu ? 'menu-waiting' : undefined} aria-expanded={menuOpen}>
              <Menu size={20} />
              {waitingInMenu > 0 && <i className="menu-dot" />}
            </button>
            {waitingInMenu > 0 && <span id="menu-waiting" className="sr-only">{waitingInMenu === 1 ? '1 thing waits on you in the menu' : `${waitingInMenu} things wait on you in the menu`}</span>}
            <div className="topbar-heading">
              {/* The switcher is in the menu, three taps away: the binder's name says where you are, and opens it. */}
              {phone && <button type="button" className="topbar-binder" onClick={() => setMenu(true)} aria-haspopup="dialog" aria-expanded={menuOpen} aria-label={`${binderName}: open the menu`}>{binderName}</button>}
              <Title key={Title} className="topbar-title" ref={heading} tabIndex={-1}>{titles[route.screen]}</Title>
            </div>
            <span className={`live-pill ${connection === 'signed-out' ? 'offline' : connection}`}><i /> {connection === 'live' ? 'Live' : connection === 'connecting' ? 'Connecting' : 'Offline'}</span>
            <button type="button" className="icon-button topbar-search" onClick={() => setPalette(true)} aria-label="Search or ask"><Search size={18} /></button>
            <div className="presence">
              {unlinked && <a className="gh-pill" href={href({ screen: 'account' })} aria-label="GitHub not connected" title="This binder’s GitHub App is set up, but you haven’t connected to it: you can’t link repos to agents, approve or merge as yourself until you do."><Github size={13} /> <span>GitHub not connected</span></a>}
              {me && <a className={`me${route.screen === 'account' ? ' on' : ''}${unlinked ? ' unlinked' : ''}`} href={href({ screen: 'account' })} aria-current={route.screen === 'account' ? 'page' : undefined} title={`Your account: signed in as ${me.user.login}${unlinked ? ', not connected to this binder’s GitHub' : me.github.token ? ', connected to this binder’s GitHub' : ''}`} aria-label="Your account"><PersonAvatar id={me.user.login} size={32} /></a>}
            </div>
          </header>
          <UpdateFailed />
          <NewVersion />
          <ReaderLine />
          <div ref={content} tabIndex={-1} className={`screen${moving ? ' moving' : ''}`}>
            <ErrorBoundary resetOn={routeKey}>
              <Suspense fallback={<ScreenLoading />}>
                {route.screen === 'home' && <Home />}
                {route.screen === 'flow' && <Flow />}
                {route.screen === 'notes' && <Notes id={route.id} />}
                {route.screen === 'changes' && <ChangeSets id={route.id} />}
                {route.screen === 'delivery' && <Delivery />}
                {route.screen === 'timeline' && <Timeline />}
                {route.screen === 'work' && <Work id={route.id} />}
                {route.screen === 'agents' && <Agents />}
                {route.screen === 'terminal' && <AgentTerminal key={route.id} id={route.id} sid={route.sid} />}
                {route.screen === 'terminals' && <Terminals />}
                {route.screen === 'settings' && <Settings />}
                {route.screen === 'account' && <Account />}
                {route.screen === 'brain' && <BrainScreen asked={asked} />}
                {route.screen === 'kit' && <KitPage />}
              </Suspense>
            </ErrorBoundary>
          </div>
        </main>

        <nav className="tabbar" aria-label="Main screens" inert={menuOpen}>
          {tabs.map((t) => {
            const item = nav.find((n) => n.route.screen === t.screen)!
            const Icon = item.icon
            const on = route.screen === t.screen || (t.screen === 'flow' && route.screen === 'work')
            return (
              <a key={t.screen} href={href(item.route)} className={on ? 'on' : undefined} aria-current={on ? 'page' : undefined}>
                <i className="tab-icon" aria-hidden="true"><Icon size={20} strokeWidth={on ? 2.3 : 2} /></i>
                <span>{t.label}</span>
                {counts[t.screen] ? <em className={`count count-${t.screen}`} title={countTitle(t.screen, counts[t.screen]!)}>{counts[t.screen]}</em> : null}
              </a>
            )
          })}
        </nav>

        <AnimatePresence>{palette && <Palette key="palette" onClose={() => setPalette(false)} />}</AnimatePresence>
        <AnimatePresence>{claudeCode && <ClaudeCodeDialog key="claude-code" onClose={() => setClaudeCode(false)} />}</AnimatePresence>
        {splitting && <SwarmDialog key={splitting} cardId={splitting} onClose={() => setSplitting(undefined)} />}
        <Toast />
        <ContextMenuHost />
      </div>
      </MotionConfig>
    </UIContext.Provider>
  )
}

/** A screen on its way the first time, once it's taken long enough to be worth saying: most arrive before this shows. */
function ScreenLoading() {
  return <p className="screen-loading" role="status">Loading…</p>
}

/** For the hub's admins: a newer commit didn't go in because its tests failed. Hidden for that commit once dismissed. */
/**
 * The page as it was when it was opened: when the hub has a newer one (it was updated since, and the page it serves
 * changed), a word and a reload. Looked at every two minutes, and on coming back to the tab.
 */
function NewVersion() {
  const [newer, setNewer] = useState(false)
  useEffect(() => {
    let first: string | undefined
    const look = async () => {
      try {
        const response = await fetch('/', { method: 'HEAD', cache: 'no-store' })
        const tag = response.headers.get('etag') ?? response.headers.get('last-modified')
        if (!tag) return
        if (first === undefined) first = tag
        else if (tag !== first) setNewer(true)
      } catch { /* the hub is away for a moment: looked at again later */ }
    }
    void look()
    const again = window.setInterval(() => void look(), 120_000)
    const back = () => void look()
    window.addEventListener('focus', back)
    return () => {
      window.clearInterval(again)
      window.removeEventListener('focus', back)
    }
  }, [])
  if (!newer) return null
  return (
    <div className="new-version" role="status">
      <span>A newer version of this page is ready.</span>
      <button type="button" className="button" onClick={() => window.location.reload()}>Reload</button>
    </div>
  )
}

function UpdateFailed() {
  const me = useHub((state) => state.me)
  const failed = me?.updateFailed
  const key = 'binders-hub-update-seen'
  const [seen, setSeen] = useState(() => {
    try {
      return window.localStorage.getItem(key) ?? ''
    } catch {
      return ''
    }
  })
  if (!failed || seen === failed.commit) return null
  const dismiss = () => {
    setSeen(failed.commit)
    try { window.localStorage.setItem(key, failed.commit) } catch { /* only a convenience */ }
  }
  return (
    <div className="update-failed" role="status">
      <AlertTriangle size={15} />
      <span>The hub didn’t update: <span className="mono">{failed.commit.slice(0, 7)}</span>{failed.subject ? ` (${failed.subject})` : ''} failed its tests, so it’s still on {me?.version ? <span className="mono">{me.version.commit.slice(0, 7)}</span> : 'the last good version'}. <a href={href({ screen: 'settings', id: 'status' })}>Settings → Status</a> shows why.</span>
      <button type="button" className="icon-button" onClick={dismiss} aria-label="Dismiss"><X size={14} /></button>
    </div>
  )
}
