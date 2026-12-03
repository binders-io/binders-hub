import { BrainUnavailable, answerRules, citeRule, citedParts, type Answer, type BrainModel, type MomentSort, type Passage, type Summary } from './models.ts'
import { takeView } from './viewBlock.ts'
import type { AgentAsks } from './agentAsks.ts'

/**
 * A person's own agent as their Brain's model: the hub finds the passages, as it does for any model, and the agent's
 * runner answers from them on the person's machine, with the model that agent signs in to there. It answers in one go
 * (it doesn't look things up in steps), and only answers: summing up what's captured and talking out loud stay with the
 * hub's own model.
 */
export class AgentModel implements BrainModel {
  readonly label: string
  private asks: AgentAsks
  private agentId: string

  constructor(asks: AgentAsks, agent: { id: string; name: string }) {
    this.asks = asks
    this.agentId = agent.id
    this.label = agent.name
  }

  async answer(question: string, passages: Passage[], more?: string): Promise<Answer> {
    const numbered = passages.map((p, i) => `[${i + 1}] ${p.title}${p.context ? ` (${p.context})` : ''}\n${p.text}`).join('\n\n')
    const all = await this.asks.ask(this.agentId, `${answerRules}\n${citeRule}${more ? `\n${more}` : ''}`, `<documents>\n${numbered}\n</documents>\n\n${question}`)
    // Its view comes out first: the numbers in one read as citations.
    const { words, raw } = takeView(all)
    const parts = citedParts(words, passages.length)
    return { parts, text: parts.map((p) => p.text).join('').trim(), ...(raw ? { view: raw } : {}) }
  }

  summarize(): Promise<Summary> {
    return Promise.reject(new BrainUnavailable('An agent answers questions for its owner; it doesn’t sum up what’s captured.'))
  }

  sortMoment(): Promise<MomentSort> {
    return Promise.reject(new BrainUnavailable('An agent answers questions for its owner; it doesn’t sort moments.'))
  }

  talk(): Promise<string> {
    return Promise.reject(new BrainUnavailable('An agent answers questions for its owner; it doesn’t talk out loud.'))
  }
}
