import type { LoopTurn } from './agent.ts'
import { extrasCut, extrasOf, reasoningOf } from './openaiStep.ts'
import { responsesItems } from './openaiResponses.ts'

// A long conversation, made to fit what's sent to its model: an agent on a machine (the runner) and one the hub runs
// both send theirs this way.

/** The most of the conversation sent to the model: past it, what older tools returned is cut to its first lines. */
export const conversationMost = 400_000

/** How big a conversation is, as it’s sent: its words, its calls, what its tools returned and its reasoning. */
function sizeOf(all: LoopTurn[]) {
  return all.reduce((sum, turn) => sum + (turn.role === 'tool' ? turn.results.reduce((n, r) => n + r.text.length, 0) : turn.text.length + (turn.role === 'assistant' ? JSON.stringify(turn.calls).length + (reasoningOf(turn.raw)?.length ?? 0) + (extrasOf(turn.raw) ? JSON.stringify(extrasOf(turn.raw)).length : 0) + (responsesItems(turn.raw) ? JSON.stringify(turn.raw).length : 0) : 0)), 0)
}

/** The conversation with its turns before `upTo` cut: their reasoning dropped, and what their tools returned cut to its first lines. */
function cutBefore(turns: LoopTurn[], upTo: number): LoopTurn[] {
  return turns.map((turn, i) => {
    if (i >= upTo) return turn
    // Its reasoning dropped: what it said and called, as plain words and calls (a Responses API step's items name the
    // reasoning they came with, and can't go back without it).
    // What its server put on its calls (Gemini's thought signatures) stays, as do encrypted reasoning blocks: a Gemini 3
    // model refuses calls without them. Reasoning in words, as text or blocks, goes.
    if (turn.role === 'assistant') return responsesItems(turn.raw)?.some((item) => item.type === 'reasoning') ? { ...turn, raw: undefined } : reasoningOf(turn.raw) || extrasOf(turn.raw)?.message?.reasoning_details ? { ...turn, raw: extrasCut(turn.raw) } : turn
    if (turn.role !== 'tool') return turn
    return { ...turn, results: turn.results.map((r) => (r.text.length > 400 ? { ...r, text: `${r.text.slice(0, 300)}\n(The rest of what this returned was left out, to make room. Ask again if it’s needed.)` } : r)) }
  })
}

/** The conversation as it’s sent: when it has grown past what’s sent, older turns are cut, oldest first, until it fits. The last few stay whole: they’re what it’s working from now. */
export function fitted(turns: LoopTurn[], most = conversationMost): LoopTurn[] {
  if (sizeOf(turns) <= most) return turns
  let upTo = 0
  let out = turns
  while (upTo < turns.length - 8 && sizeOf(out) > most) out = cutBefore(turns, ++upTo)
  return out
}

/**
 * fitted, for one run’s steps: past what’s sent, it cuts in one go to well under that, and keeps what it cut. What’s
 * sent then starts the same from one step to the next, for many steps, so a model server’s cache of it holds; cutting
 * a little more at each step changed its start every time, and the server read the whole of it again.
 */
export function fitting(most = conversationMost, to = Math.round(most * 0.6)) {
  let upTo = 0
  return (turns: LoopTurn[]): LoopTurn[] => {
    let out = upTo ? cutBefore(turns, upTo) : turns
    if (sizeOf(out) <= most) return out
    while (upTo < turns.length - 8 && sizeOf(out) > to) out = cutBefore(turns, ++upTo)
    return out
  }
}
