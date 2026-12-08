import { framed, notAPerson } from '../../../shared/agent.ts'
import type { Entry } from '../../../shared/state.ts'
import type { Activity } from '../../../shared/work.ts'
import type { Hub } from '../hub.ts'

/**
 * A card an agent the hub runs is working on, watched while it works, as a runner watches a card for its agent: a person
 * who moves it (Stop, Blocked, back to Ready), deletes it or gives it to another agent stops the agent, between steps or
 * in the middle of one; what people write on it, and what other agents send it there, the agent reads at its next step.
 */
export function watchCard(hub: Hub, cardId: string, agentId: string) {
  const stop = new AbortController()
  const heard: { by: string; text: string }[] = []
  const agent = (id: string) => hub.state.agents.find((a) => a.id === id)
  const person = (by: string) => by !== 'hub' && !agent(by)
  const follow = (entries: Entry[]) => {
    for (const { change } of entries) {
      if (stop.signal.aborted) return
      if (change.type === 'card.delete' && change.id === cardId) {
        stop.abort(new Error('Its card was deleted.'))
        return
      }
      if (change.type !== 'card.update' && change.type !== 'card.activity') continue
      if (change.id !== cardId) continue
      const given = change.type === 'card.update' ? change.fields.agentId : undefined
      if (given && given !== agentId) {
        stop.abort(new Error(`Its card was given to ${agent(given)?.name ?? 'another agent'}.`))
        return
      }
      const activity: Activity | undefined = change.activity
      if (!activity) continue
      if (activity.kind === 'moved' && person(activity.by)) {
        stop.abort(new Error(`${activity.by} moved its card${activity.text ? `: ${activity.text}` : '.'}`))
        return
      }
      if ((activity.kind === 'comment' || activity.kind === 'answer') && person(activity.by)) heard.push({ by: activity.by, text: activity.text })
      else if (activity.kind === 'message' && activity.to === agentId && activity.by !== agentId) heard.push({ by: `${agent(activity.by)?.name ?? activity.by} ${notAPerson}`, text: activity.text })
    }
  }
  hub.on('entries', follow)
  return {
    signal: stop.signal,
    /** What was written on the card since it last looked, as words for its next step, or nothing. */
    hear: async () => (heard.length ? framed(heard.splice(0)) : undefined),
    close: () => { hub.off('entries', follow) },
  }
}
