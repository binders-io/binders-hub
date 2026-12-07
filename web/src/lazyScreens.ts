import { createElement, lazy, useState, type ComponentType } from 'react'
import { loadDocs } from './data/liveNote'
import type { Route } from './route'

// Each screen on its own, with what only it needs: the editor with Notes, the diagrams with the Brain. Opening the
// app takes the shell, and the rest follows.

const loaders: (() => Promise<unknown>)[] = []

/**
 * A screen whose code comes when it's first needed. Once it's here, fetched ahead or opened before, the screen is drawn
 * at once: a lazy one suspends the first time it's drawn even then, and React holds a suspended screen back for up to
 * 300 ms, so the first visit to every screen waited that long. Each time it's opened it stays what it opened as, so one
 * opened before its code came isn't drawn again from the start when it does.
 */
export function lazyScreen<K extends string, P extends object>(load: () => Promise<Record<K, ComponentType<P>>>, name: K) {
  let here: ComponentType<P> | undefined
  const fetch = () => load().then((module) => { here = module[name]; return module })
  const Lazy = lazy(() => fetch().then((module) => ({ default: module[name] })))
  function Screen(props: P) {
    const [type] = useState<ComponentType<P>>(() => here ?? (Lazy as unknown as ComponentType<P>))
    return createElement(type, props)
  }
  /** Fetches its code ahead, so it's drawn at once when it's opened. */
  Screen.preload = fetch
  /** Whether its code is here, so opening it draws it at once. */
  Screen.here = () => here !== undefined
  return Screen
}

function screen<K extends string, P extends object>(load: () => Promise<Record<K, ComponentType<P>>>, name: K) {
  const made = lazyScreen(load, name)
  loaders.push(made.preload)
  return made
}

export const Home = screen(() => import('./screens/Home'), 'Home')
export const Flow = screen(() => import('./screens/Flow'), 'Flow')
export const Notes = screen(() => import('./screens/Notes'), 'Notes')
export const ChangeSets = screen(() => import('./screens/ChangeSets'), 'ChangeSets')
export const Delivery = screen(() => import('./screens/Delivery'), 'Delivery')
export const Timeline = screen(() => import('./screens/Timeline'), 'Timeline')
export const Work = screen(() => import('./screens/Work'), 'Work')
export const Agents = screen(() => import('./screens/Agents'), 'Agents')
export const Settings = screen(() => import('./screens/Settings'), 'Settings')
export const Account = screen(() => import('./screens/Account'), 'Account')
export const BrainScreen = screen(() => import('./screens/Brain'), 'BrainScreen')
export const Network = screen(() => import('./screens/Network').then((m) => ({ Network: m.Network })), 'Network')

const byScreen: Partial<Record<Route['screen'], { preload: () => Promise<unknown>; here: () => boolean }>> = {
  home: Home, flow: Flow, notes: Notes, changes: ChangeSets, delivery: Delivery, timeline: Timeline, work: Work,
  agents: Agents, settings: Settings, account: Account, brain: BrainScreen, network: Network,
}

/** Fetches the code of the screen an address opens as the page starts (main.tsx), alongside who you are and the state. */
export function preloadScreen(screen: Route['screen']) {
  // One that fails is tried again as it's drawn, and says so then.
  void byScreen[screen]?.preload().catch(() => undefined)
}

/** Whether a screen's code is here: going to it then draws it at once, where one still on its way keeps the last. */
export const screenIsHere = (screen: Route['screen']) => !!byScreen[screen]?.here()

/** The style guide, for whoever looks for it: never fetched ahead with the screens. */
export const KitPage = lazy(() => import('./kit/KitPage').then((module) => ({ default: module.KitPage })))

/**
 * Fetches every screen once the page is quiet. There's no service worker, so an open tab works offline only with what
 * it has already loaded: without this, going offline would leave the screens not yet opened out of reach, and notes
 * unable to merge. On a connection that asks to save data, a screen comes when it's opened.
 */
export function prefetchScreens() {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
  if (connection?.saveData) return () => {}
  let stopped = false
  const idle = window.requestIdleCallback ?? ((work: () => void) => window.setTimeout(work, 1500))
  const run = async () => {
    for (const load of [...loaders, loadDocs]) {
      if (stopped) return
      // One that fails is tried again when it's opened, and says so then.
      await load().catch(() => undefined)
    }
    // Then, quiet again, the first note's editor and document are made once where no one sees them (editor/warm.tsx).
    const quiet = () => new Promise((done) => idle(done))
    await quiet()
    if (!stopped) await import('./editor/warm').then((module) => module.warmNotes(quiet)).catch(() => undefined)
  }
  idle(() => void run())
  return () => { stopped = true }
}
