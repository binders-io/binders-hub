import { useEffect, useState, useTransition } from 'react'

export type Route =
  | { screen: 'home' }
  | { screen: 'flow' }
  | { screen: 'notes'; id: string }
  | { screen: 'changes'; id: string }
  | { screen: 'delivery' }
  /** Every card on its way to production, as rows of stages over time. */
  | { screen: 'timeline' }
  | { screen: 'work'; id: string }
  /** The agents; `add` opens adding one. */
  | { screen: 'agents'; id?: 'add' }
  /** A section of Settings, each with an address of its own; none is the one this browser last had open. */
  | { screen: 'settings'; id?: string }
  /** The Brain: questions answered from the binders' notes and cards, and what needs you and the agents beside them. */
  | { screen: 'brain' }
  /** The agent network, live: people, agents and the work moving between them, from a note to production. */
  | { screen: 'network' }
  /** You: who you're signed in as, your GitHub and your apps, the same in every binder. */
  | { screen: 'account' }
  /** The style guide: every piece of the kit and every base class in its states. Linked from nowhere. */
  | { screen: 'kit' }

export function parse(hash: string): Route {
  const [screen, id] = hash.replace(/^#\/?/, '').split('/')
  if (screen === 'notes') return { screen, id: id ?? '' }
  if (screen === 'changes') return { screen, id: id ?? '' }
  if (screen === 'settings') return { screen, id: id ?? '' }
  if (screen === 'agents') return id === 'add' ? { screen, id } : { screen }
  if (screen === 'account') return { screen }
  // The page was called Ask before it was the Brain: an address that ends in /ask still opens it.
  if (screen === 'brain' || screen === 'ask') return { screen: 'brain' }
  if (screen === 'delivery' || screen === 'kit' || screen === 'timeline' || screen === 'network') return { screen }
  if (screen === 'work' && id) return { screen, id }
  if (screen === 'flow') return { screen }
  return { screen: 'home' }
}

export function href(route: Route) {
  return '#/' + route.screen + ('id' in route && route.id ? `/${route.id}` : '')
}

export function go(route: Route) {
  window.location.hash = href(route)
}

/**
 * The route, and whether the next screen is still on its way: until its code is here, the one you're on stays. A screen
 * whose code is here (`drawnAtOnce`) is drawn in the task the address changed in: going through a transition cost it
 * React's interruptible rendering, a third more script, and twice the time until it stopped changing. App's alone: a
 * screen takes its part of the address from App, as a prop. A second copy kept its own listener, which App's drawing
 * the new address took away before the browser got to it, so that screen never heard of the change.
 */
export function useRoute(drawnAtOnce: (screen: Route['screen']) => boolean) {
  const [route, setRoute] = useState(() => parse(window.location.hash))
  const [moving, startMoving] = useTransition()
  useEffect(() => {
    // A screen fades in by its own style (99-design.css).
    const changed = () => {
      const next = parse(window.location.hash)
      if (drawnAtOnce(next.screen)) setRoute(next)
      else startMoving(() => setRoute(next))
    }
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [drawnAtOnce])
  return [route, moving] as const
}
