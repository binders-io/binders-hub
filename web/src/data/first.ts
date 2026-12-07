import { useEffect, useMemo, useRef, useState } from 'react'
import { gather, type Gathered } from '../../../shared/gather.ts'
import type { Waiting } from '../../../shared/waiting.ts'
import { call } from './api'
import { firstEvent } from './firstEvent'
import { useActions } from './store'

// What the Brain makes of the cards that wait on a person, as the web app talks to the hub about it: a draft under a
// card, and which cards wait for the same thing. The hub drafts and only drafts; nothing goes to an agent until a person
// presses a button, and what is sent goes as that person. The hub's live socket says `first` when a draft is ready;
// sync.ts turns that into a window event, and the list of waiting rows listens for it and asks again.

/** What a draft rests on: a note or a card, with its title to show. */
export interface DraftSource {
  kind: 'note' | 'card'
  id: string
  title: string
}

/** answer: worked out from the Binder's notes. again: another try will probably pass. yours: it is the person's to decide. */
export type DraftKind = 'answer' | 'again' | 'yours'

export interface Draft {
  /** The id of the card it is for. */
  card: string
  for: string
  kind: DraftKind
  words: string
  sources: DraftSource[]
  at: string
  model?: string
}

/** Cards that wait for the same thing: one question asked by several, or three or more cards from one note. */
export type { Gathered }

export interface FirstView {
  drafts: Draft[]
  groups: Gathered[]
}


const none: FirstView = { drafts: [], groups: [] }
const kinds: DraftKind[] = ['answer', 'again', 'yours']

/** The hub's drafts and groups. Anything that isn't shaped as one is left out, so a page never draws half a draft. */
export async function loadFirst(): Promise<FirstView> {
  const found = await call<{ drafts?: unknown; gathered?: unknown } | undefined>('GET', '/api/brain/first')
  const drafts = (Array.isArray(found?.drafts) ? found.drafts : [])
    .filter((d): d is Draft => !!d && typeof d.card === 'string' && typeof d.words === 'string' && kinds.includes(d.kind))
    .map((d) => ({ ...d, sources: Array.isArray(d.sources) ? d.sources.filter((s) => s && typeof s.id === 'string' && (s.kind === 'note' || s.kind === 'card')) : [] }))
  const groups = (Array.isArray(found?.gathered) ? found.gathered : [])
    .filter((g): g is Gathered => !!g && typeof g.key === 'string' && (g.why === 'question' || g.why === 'note') && Array.isArray(g.cards))
  return { drafts, groups }
}

/** Sends `words` to each card as the signed-in person's answer. */
export const sendFirst = (cards: string[], words: string) => call<{ sent: number }>('POST', '/api/brain/first/send', { cards, words })

/** Stops each card, which moves it to Proposed. */
export const stopFirst = (cards: string[]) => call<{ stopped: number }>('POST', '/api/brain/first/stop', { cards })

/**
 * The hub's last answer, the cards waiting when it was asked, and when: a list drawn again starts from it, so Home's
 * cards that wait for the same thing are one row from its first frame, where it drew every row and gathered them as the
 * answer came, a moment later, on every visit. It's one person's for one page, as the hub's answer is.
 */
let kept: { view: FirstView; cards: Set<string>; at: number } | undefined
/** How long an answer stands for the same cards before a list drawn again asks again. The hub says when it drafts. */
const keepMs = 60_000

/** Forgets the last answer: for a test that stands in a new hub. */
export function forgetFirst() {
  kept = undefined
}

const sameView = (a: FirstView, b: FirstView) => a === b || JSON.stringify(a) === JSON.stringify(b)

/**
 * The drafts and groups for the rows shown. It asks when it mounts, unless it was asked about these cards in the last
 * minute; when the hub says a draft is ready; and when the set of waiting cards changes (the hub starts a draft on the
 * first ask for a card). With no card waiting there's nothing to ask. An answer that comes after a newer ask, or an ask
 * that fails, leaves what was there.
 */
export function useFirst(rows: Waiting[]): FirstView {
  const cards = [...new Set(rows.filter((r) => r.about.type === 'card').map((r) => r.about.id))].sort()
  const key = cards.join('\n')
  const [view, setView] = useState<FirstView>(() => (key && kept ? kept.view : none))
  // Until the hub has answered, the groups as it works them out (shared/gather.ts), from this page's state as the cards
  // waiting change: the list's first frame has them, where it drew each card and folded them together a round trip later.
  const store = useActions()
  const guessed = useMemo<FirstView>(() => (key ? { drafts: [], groups: gather(store.current()) } : none), [key, store])
  const latest = useRef(0)
  const ask = useRef((_fresh?: boolean) => {})
  useEffect(() => {
    const asking = key ? key.split('\n') : []
    ask.current = (fresh = false) => {
      if (!asking.length) {
        latest.current += 1
        setView((was) => (was.drafts.length || was.groups.length ? none : was))
        return
      }
      const known = kept
      if (!fresh && known && Date.now() - known.at < keepMs && asking.every((card) => known.cards.has(card))) {
        setView(known.view)
        return
      }
      const turn = ++latest.current
      loadFirst().then((found) => {
        kept = { view: found, cards: new Set(asking), at: Date.now() }
        // Its answer stands from then on, nothing in it as much as something: what was worked out here is only till then.
        if (turn === latest.current) setView((was) => (was !== none && sameView(was, found) ? was : found))
      }).catch(() => {})
    }
    ask.current()
  }, [key])
  useEffect(() => {
    const again = () => ask.current(true)
    window.addEventListener(firstEvent, again)
    return () => {
      window.removeEventListener(firstEvent, again)
      latest.current += 1
    }
  }, [])
  return view === none ? guessed : view
}
