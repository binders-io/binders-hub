import { randomBytes } from 'node:crypto'

// Questions a person's Brain puts to one of their own agents, answered by its runner on their machine, with whatever
// model that agent signs in to there. They're kept in the hub's memory alone: never in the change log, the Binder's
// state or anyone else's page, so only the person who asked and their own agent's runner ever see one. A question not
// answered in time fails, and the Brain says so in words.

/** Why an agent gave no answer, in words for the person who asked. */
export class AgentAskFailed extends Error {}

/** A question as its runner gets it: what to go by, and what's asked with the passages found for it. */
export interface AgentAsk {
  id: string
  system: string
  prompt: string
}

interface Waiting extends AgentAsk {
  agentId: string
  /** A runner has it: it isn't handed out twice. */
  taken: boolean
  resolve: (text: string) => void
  reject: (error: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** How long a runner's wait for work can be: one heard from within two of them is listening. */
const heardWithinMs = 110_000
/**
 * How long an agent has to answer before the Brain says it didn't: short of the hundred seconds a proxy in front of a
 * hub (Cloudflare's) gives a request, so the person is told in words rather than cut off. A runner stops its own run
 * sooner still (runner/src/runner.ts, answer).
 */
export const agentAnswerMs = 90_000

export class AgentAsks {
  private waiting = new Map<string, Waiting>()
  /** When a runner of each agent last waited for work saying it answers questions. */
  private heard = new Map<string, number>()
  private wakers = new Map<string, Set<() => void>>()

  /** A runner of this agent is waiting for work, and answers questions. */
  seen(agentId: string) {
    this.heard.set(agentId, Date.now())
  }

  /** Whether a runner of this agent that answers questions has been heard from lately. */
  answers(agentId: string) {
    const at = this.heard.get(agentId)
    return at !== undefined && Date.now() - at < heardWithinMs
  }

  /** Puts a question to an agent, and waits for its runner's answer. */
  ask(agentId: string, system: string, prompt: string, ms = agentAnswerMs): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const id = `ask-${randomBytes(9).toString('base64url')}`
      const timer = setTimeout(() => {
        const was = this.waiting.get(id)
        this.waiting.delete(id)
        reject(new AgentAskFailed(was?.taken ? 'Your agent took the question and didn’t answer in time.' : 'Your agent’s runner didn’t pick the question up: check it’s running.'))
      }, ms)
      // A question nobody answers doesn't keep a stopping hub up.
      timer.unref?.()
      this.waiting.set(id, { id, agentId, system, prompt, taken: false, resolve, reject, timer })
      for (const wake of this.wakers.get(agentId) ?? []) wake()
    })
  }

  /** The next question for an agent that no runner has yet, taken by whoever asks. */
  next(agentId: string): AgentAsk | undefined {
    for (const one of this.waiting.values()) {
      if (one.agentId !== agentId || one.taken) continue
      one.taken = true
      return { id: one.id, system: one.system, prompt: one.prompt }
    }
    return undefined
  }

  /** An agent's answer to a question it took, or why it has none. False when the question is gone (it took too long). */
  reply(agentId: string, id: string, text?: string, failed?: string) {
    const one = this.waiting.get(id)
    if (!one || one.agentId !== agentId) return false
    clearTimeout(one.timer)
    this.waiting.delete(id)
    if (text?.trim()) one.resolve(text)
    else one.reject(new AgentAskFailed(failed?.trim() ? `Your agent couldn’t answer: ${failed.trim().slice(0, 300)}` : 'Your agent gave no answer.'))
    return true
  }

  /** Tells a waiting runner when a question comes for its agent. Gives back the way to stop being told. */
  onAsk(agentId: string, wake: () => void) {
    const set = this.wakers.get(agentId) ?? new Set()
    set.add(wake)
    this.wakers.set(agentId, set)
    return () => {
      set.delete(wake)
      if (!set.size) this.wakers.delete(agentId)
    }
  }
}
