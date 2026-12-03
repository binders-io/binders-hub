import { useEffect, useState, useTransition } from 'react'
import { flushSync } from 'react-dom'

export type Route =
  | { screen: 'home' }
  | { screen: 'flow' }
  | { screen: 'notes'; id: string }
  | { screen: 'changes'; id: string }
  | { screen: 'delivery' }
  /** Every card on its way to production, as rows of stages over time. */
  | { screen: 'timeline' }
  | { screen: 'work'; id: string }
  | { screen: 'agents' }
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
  if (screen === 'agents' || screen === 'account') return { screen }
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

/** The route, and whether the next screen is still on its way: until it's here, the one you're on stays. */
export function useRoute() {
  const [route, setRoute] = useState(() => parse(window.location.hash))
  const [moving, startMoving] = useTransition()
  useEffect(() => {
    const changed = () => {
      const next = parse(window.location.hash)
      // Going to another screen crossfades it in, where the browser can and motion is welcome; a note to a note, or a
      // card to a card, is the same screen and just changes.
      const crossing = next.screen !== current.screen && 'startViewTransition' in document && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
      current = next
      if (crossing) (document as Document & { startViewTransition: (update: () => void) => unknown }).startViewTransition(() => flushSync(() => setRoute(next)))
      else startMoving(() => setRoute(next))
    }
    let current = parse(window.location.hash)
    window.addEventListener('hashchange', changed)
    return () => window.removeEventListener('hashchange', changed)
  }, [])
  return [route, moving] as const
}
