import type { CatalogueModel } from '../../../shared/inference.ts'
import type { Outcome } from '../../../shared/listen.ts'
import { call } from './api'
import { HubCopy } from './hubCopy'

// What the Brain shows from the hub besides the state: who answers your questions, the models it may ask, your
// conversation with it, and what came in through the listeners (its rail's Came in). The store keeps them for the visit (hubCopy.ts), so the Brain is drawn with them when you come
// back; its link in the sidebar asks for them as it's pointed at, so it's drawn with them the first time too. Before, each
// came a round trip after the screen, and the box and everything above it moved up when the menu of who answers came.

/**
 * Who answers this person's questions in this Binder (the hub's /api/brain/mine): what they chose ('auto', 'hub' or one
 * of their own agents), their own agents and whether each can answer now, the hub's model when it has one, and who
 * that comes to.
 */
export interface MyBrain {
  choice: string
  agents: { id: string; name: string; able: boolean; why?: string }[]
  hub: { label: string } | null
  using: { kind: 'agent'; id: string; name: string; able: boolean; why?: string } | { kind: 'hub'; label: string } | { kind: 'none' }
}

/** What the hub keeps of a turn: its question and what came of it. */
export interface KeptTurn<R = unknown> {
  question: string
  result: R
  everywhere: boolean
}

export function brainCopies() {
  return {
    mine: new HubCopy<MyBrain>(async () => {
      const got = await call<MyBrain>('GET', '/api/brain/mine')
      // A hub from before this has none of it.
      return Array.isArray(got?.agents) ? got : undefined
    }),
    models: new HubCopy<CatalogueModel[]>(async () => {
      const got = await call<{ models?: CatalogueModel[] }>('GET', '/api/inference')
      return Array.isArray(got?.models) ? got.models : undefined
    }),
    conversation: new HubCopy<KeptTurn[]>(async () => {
      const got = await call<{ turns?: KeptTurn[] }>('GET', '/api/brain/conversation')
      return Array.isArray(got?.turns) ? got.turns : undefined
    }),
    /** What came in, newest first (listen.ts). */
    feed: new HubCopy<Outcome[]>(async () => {
      const got = await call<{ rows?: Outcome[] } | undefined>('GET', '/api/listen/feed')
      return Array.isArray(got?.rows) ? got.rows : []
    }),
  }
}

export type BrainCopies = ReturnType<typeof brainCopies>

/** The Brain about to be opened: what it shows from the hub is asked for now. */
export function preloadBrain(brain: BrainCopies) {
  void brain.mine.ask()
  void brain.models.ask()
  void brain.conversation.ask()
  void brain.feed.ask()
}
