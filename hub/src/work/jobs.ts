import { briefJobFor, challengeFor, chatFor, debriefFor, nextFor, repliesFor, resumeFor, setChallengeFor, setDebriefFor, type Agent, type Card, type ChangeSet, type Chat, type RepoBrief } from '../../../shared/work.ts'
import type { HubState } from '../../../shared/state.ts'

// What an agent should do next, as the hub picks it: for a runner asking (wait_for_work) and for the hub starting a
// machine of its own for the agent (cloud runs), so both hand out work in the same order.

/** A card's stage as an agent is told it: a live card is done, as far as its work goes. */
export type AgentStage = 'proposed' | 'ready' | 'working' | 'blocked' | 'review' | 'done'
export const stageFor = (stage: Card['stage']): AgentStage => (stage === 'live' ? 'done' : stage)

/** A debrief or Challenge to write: of a card, or of a change set (all its pull requests together). */
export type Job = { id: string; title: string; stage: AgentStage; askedBy?: string; effort?: string }

/** One thing for an agent to do. */
export type Found = { chat: Chat } | { debrief: Job } | { challenge: Job } | { replies: Card } | { brief: RepoBrief } | { ship: Card } | { card: Card; resume: boolean }

/** The kinds of work an agent's machine can take, and what it's doing already. */
export interface Wants {
  chats?: boolean
  debriefs?: boolean
  challenges?: boolean
  replies?: boolean
  briefs?: boolean
  ships?: boolean
  /** False for everything but cards. */
  cards?: boolean
  /** Only cards given to it by name. */
  named?: boolean
  /** What it's working on already (cards, chats, debrief:<id>, challenge:<id>, replies:<id>, brief:<id>, ship:<id>). */
  busy?: string[]
}

/**
 * The next thing for an agent: a person waiting in a chat comes first, then a debrief they asked for (a change set's
 * before a card's), then a Challenge, then findings to reply to, a repo's brief, a shared tree to ship again, a card it
 * holds that a person answered, and last a new card. `barred` are cards it was just turned away from.
 */
export function nextJob(state: HubState, agent: Agent, wants: Wants, barred: string[] = []): Found | undefined {
  const { chats, debriefs, challenges, replies, briefs, ships, cards = true, named = false, busy = [] } = wants
  const chat = chats ? chatFor(state, agent, busy) : undefined
  if (chat) return { chat }
  const setOf = (set: ChangeSet, askedBy?: string, effort?: string): Job => ({ id: set.id, title: `Change set #${set.number}: ${set.title}`, stage: 'review', askedBy, effort })
  const cardOf = (card: Card, askedBy?: string, effort?: string): Job => ({ id: card.id, title: card.title, stage: stageFor(card.stage), askedBy, effort })
  const setDebrief = debriefs ? setDebriefFor(state, agent, busy) : undefined
  if (setDebrief) return { debrief: setOf(setDebrief, setDebrief.debrief?.askedBy, setDebrief.debrief?.effort?.level) }
  const debrief = debriefs ? debriefFor(state, agent, busy) : undefined
  if (debrief) return { debrief: cardOf(debrief, debrief.debrief?.askedBy, debrief.debrief?.effort?.level) }
  const setChallenge = challenges ? setChallengeFor(state, agent, busy) : undefined
  if (setChallenge) return { challenge: setOf(setChallenge, setChallenge.challenge?.askedBy, setChallenge.challenge?.effort?.level) }
  const challenge = challenges ? challengeFor(state, agent, busy) : undefined
  if (challenge) return { challenge: cardOf(challenge, challenge.challenge?.askedBy, challenge.challenge?.effort?.level) }
  const replying = replies ? repliesFor(state, agent, busy) : undefined
  if (replying) return { replies: replying }
  const brief = briefs ? briefJobFor(state, agent, busy) : undefined
  if (brief) return { brief }
  // A shared tree a person asked to ship again, that this agent worked a part of.
  const ship = ships ? state.cards.find((c) => c.sharedTree && c.shipWanted && !busy.includes(`ship:${c.id}`) && state.cards.some((p) => p.parent === c.id && p.agentId === agent.id)) : undefined
  if (ship) return { ship }
  if (!cards) return undefined
  const resumed = resumeFor(state, agent, busy)
  if (resumed) return { card: resumed, resume: true }
  // Cards it was just turned away from, for its owner's reach on GitHub, aren't offered again for a while.
  const next = nextFor(state, agent, [...busy, ...barred], named)
  return next ? { card: next, resume: false } : undefined
}

/** The key a job goes by in a runner's busy list, so it isn't handed out twice. */
export function jobKey(found: Found): string {
  if ('chat' in found) return found.chat.id
  if ('debrief' in found) return `debrief:${found.debrief.id}`
  if ('challenge' in found) return `challenge:${found.challenge.id}`
  if ('replies' in found) return `replies:${found.replies.id}`
  if ('brief' in found) return `brief:${found.brief.id}`
  if ('ship' in found) return `ship:${found.ship.id}`
  return found.card.id
}

/**
 * A cloud run's own job, while it's still to do: what nextJob would hand out, asked again past everything else it
 * would hand out first, until it comes to this one or to nothing. Every kind of work is asked for, as the hub chose it.
 */
export function ownJob(state: HubState, agent: Agent, key: string, barred: string[] = []): Found | undefined {
  const busy: string[] = []
  for (let i = 0; i < 100; i++) {
    const found = nextJob(state, agent, { chats: true, debriefs: true, challenges: true, replies: true, briefs: true, ships: true, cards: true, busy }, barred)
    if (!found) return undefined
    const its = jobKey(found)
    if (its === key) return found
    busy.push(its)
  }
  return undefined
}
