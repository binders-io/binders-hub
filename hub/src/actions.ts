import { BriefService } from './actions/briefs.ts'
import { MemoryKV } from './kv.ts'
import { SharedTrees } from './sharedTrees.ts'
import { Refused } from './hub.ts'
import { stamped } from './history.ts'
import type { Change } from '../../shared/state.ts'
import { handMove, type Card, type PullRequest } from '../../shared/work.ts'

export { mergeableOf, type GitHubAccess } from './actions/base.ts'

/**
 * What people and agents do that's more than one change. It's one object to the routes, MCP and webhooks, and a file for
 * each part of the work, each building on the one before: base, cards, rules, environments, change sets, debriefs,
 * Challenges, repo briefs.
 */
export class Actions extends BriefService {
  /** Swarms' shared trees, in the Binder's own store: main.ts gives it Redis; tests keep it in memory. */
  trees = new SharedTrees(this.hub, new MemoryKV(), this)

  /** A shared tree's part that isn't being worked now, and the card it's a part of. */
  private treePart(id: string) {
    const part = this.card(id)
    const parent = part.parent ? this.hub.state.cards.find((c) => c.id === part.parent) : undefined
    if (!parent?.sharedTree) throw new Refused('That card isn’t a part of a shared tree.')
    if ((part.stage === 'working' || part.stage === 'blocked') && part.agentId) throw new Refused(`“${part.title}” is being worked on: stop it first.`)
    return { part, parent }
  }

  /** What was taken out of the tree, said on the card. */
  private takenOut(said: { reverted: string[]; kept: string[] }) {
    const files = (list: string[]) => list.map((f) => f.split(':').slice(1).join(':')).join(', ')
    return [
      said.reverted.length ? `Its changes to ${files(said.reverted)} are taken out of the tree.` : 'It hadn’t changed any file in the tree.',
      said.kept.length ? `${files(said.kept)} ${said.kept.length === 1 ? 'was' : 'were'} changed by another part after it, and ${said.kept.length === 1 ? 'is' : 'are'} kept as ${said.kept.length === 1 ? 'it is' : 'they are'}.` : '',
    ].filter(Boolean).join(' ')
  }

  /**
   * A part dropped: its changes taken out of the tree, and the part deleted to the trash. Once the parts left are all
   * done, the tree ships without it.
   */
  async dropPart(login: string, id: string) {
    const { part, parent } = this.treePart(id)
    const said = await this.trees.takeOut(part.id)
    const at = this.now()
    await this.hub.record({ kind: 'user', login }, stamped({ type: 'card.delete', id: part.id }, login, at))
    await this.hub.record({ kind: 'user', login }, { type: 'card.activity', id: parent.id, activity: { at, by: login, kind: 'said', text: `Dropped the part “${part.title}”. ${this.takenOut(said)}` } })
    const left = this.hub.state.cards.filter((c) => c.parent === parent.id)
    if (left.length && left.every((c) => c.stage === 'live')) await this.trees.shipAgain(login, parent.id).catch(() => undefined)
    return said
  }

  /** A part worked again from the start: its changes taken out of the tree, and the part back in Ready. */
  async rerunPart(login: string, id: string) {
    const { part } = this.treePart(id)
    const said = await this.trees.takeOut(part.id)
    await this.hub.record({ kind: 'user', login }, { type: 'card.update', id: part.id, fields: { ...handMove(part, 'ready'), progress: undefined, plan: undefined }, activity: { at: this.now(), by: login, kind: 'moved', text: `To be worked again from the start. ${this.takenOut(said)}` } })
    return said
  }

  /** A shared tree whose parts are all done, shipped again. */
  shipAgain(login: string, id: string) {
    return this.trees.shipAgain(login, id)
  }

  /**
   * A shared tree's pull requests whose checks failed, once each one's have all finished: the tree is opened again, and
   * each failing repo's part (the one that wrote most of it there) goes back to Ready, meant for its agent while it's
   * set up, told which failed and where. The card waits in Ready with its parts and ships again, to the same pull
   * requests, when they're done. Once for each commit at a pull request's head, and three times at most; after that, or
   * when the hub no longer has the tree, it's said on the card for a person.
   */
  /**
   * A shared tree's card in review sent back by a person, with what to change: its tree opened again, each repo with
   * an open pull request given to the part that wrote most of it there, and those parts put back on the board (for `to`,
   * else the agent each had while it's still here, else any agent), each told the person's words and which repos are
   * its to fix. When they're done the tree ships again, to the same pull requests.
   */
  protected override async sendTreeBackFromReview(login: string, card: Card, text?: string, to?: string): Promise<Card> {
    const words = (text ?? '').trim().slice(0, 8000)
    if (!words) throw new Refused('Say what to change: its parts carry on from your words.')
    const pulls = this.hub.state.pulls.filter((p) => p.cardId === card.id && p.state === 'open')
    if (!pulls.length) throw new Refused('Its pull requests aren’t open, so there’s nothing to send back.')
    const other = to ? this.liveAgentIn(card, to) : undefined
    const chosen = await this.trees.reopen(card.id, pulls.map((p) => p.repo))
    if (!chosen) throw new Refused('The hub no longer has this card’s shared tree: fix it on its branches.')
    const live = (id?: string) => (id && this.hub.state.agents.some((a) => a.id === id && !a.revoked) ? id : undefined)
    const short = (repo: string) => repo.split('/')[1] ?? repo
    const byPart = new Map<string, string[]>()
    for (const [repo, partId] of chosen) byPart.set(partId, [...(byPart.get(partId) ?? []), repo])
    const heads = pulls.filter((p) => p.head).map((p) => `${short(p.repo)}#${p.number} at ${p.head!.slice(0, 12)}`).join(', ')
    const at = this.now()
    const changes: Change[] = []
    for (const [partId, repos] of byPart) {
      const part = this.card(partId)
      const agentId = other ?? live(part.agentId) ?? live(part.meantFor)
      const yours = repos.map((repo) => { const p = pulls.find((x) => x.repo === repo)!; return `${short(repo)}#${p.number}` }).join(', ')
      const instructions = `Yours to fix in the shared tree: ${yours}${byPart.size > 1 ? ' (other parts were sent back for the rest of the tree’s pull requests)' : ''}. Fix what’s said above that falls in them, in the tree, then finish this part again with complete_task and a summary that answers each point: fixed, or why not. When every part is done the tree ships again, to the same pull requests, and their checks run again${heads ? ` (${heads})` : ''}.`
      changes.push({ type: 'card.update', id: part.id, fields: { ...handMove(part, 'ready'), meantFor: agentId, progress: undefined }, activity: { at, by: login, kind: 'comment', text: `${words}\n\n${instructions}` } })
    }
    const titles = [...byPart.keys()].map((id) => `“${this.card(id).title}”`).join(', ')
    changes.push({ type: 'card.update', id: card.id, fields: { ...handMove(card, 'ready') }, activity: { at, by: login, kind: 'comment', text: `@${login} sent it back to ${titles}, in its shared tree: it ships again when ${byPart.size === 1 ? 'that part is' : 'they’re'} done.` } })
    await this.hub.recordAll({ kind: 'user', login }, changes)
    return this.card(card.id)
  }

  protected override async sendTreeBack(card: Card, most: number) {
    const sent = card.checksSentBack ?? []
    const failedOf = (p: PullRequest) => p.checks.filter((c) => c.state === 'failed')
    const keyOf = (p: PullRequest) => `tree:${p.id}@${p.head ?? failedOf(p).map((c) => c.name).join(',')}`
    const failing = this.hub.state.pulls.filter((p) => p.cardId === card.id && p.state === 'open' && failedOf(p).length && !p.checks.some((c) => c.state === 'queued' || c.state === 'running') && !sent.includes(keyOf(p)))
    if (!failing.length) return
    const short = (p: PullRequest) => `${p.repo.split('/')[1]}#${p.number}`
    const names = failing.map((p) => `${short(p)}’s checks (${failedOf(p).map((c) => c.name).join(', ')})`).join('; ')
    const checksSentBack = [...sent, ...failing.map(keyOf)].slice(-60)
    const at = this.now()
    const goes = Math.max(...failing.map((p) => sent.filter((k) => k.startsWith(`tree:${p.id}@`)).length))
    const chosen = goes < most ? await this.trees.reopen(card.id, failing.map((p) => p.repo)) : undefined
    if (!chosen) {
      const why = goes >= most ? `They failed after ${most} goes, so it stays in review for a person to look at.` : 'The hub no longer has its shared tree to send it back to its parts: fix it on the branches.'
      await this.hub.record({ kind: 'hub' }, { type: 'card.update', id: card.id, fields: { checksSentBack }, activity: { at, by: 'hub', kind: 'said', text: `${names} failed. ${why}` } })
      return
    }
    const byPart = new Map<string, PullRequest[]>()
    for (const p of failing) byPart.set(chosen.get(p.repo)!, [...(byPart.get(chosen.get(p.repo)!) ?? []), p])
    const live = (id?: string) => (id && this.hub.state.agents.some((a) => a.id === id && !a.revoked) ? id : undefined)
    const heads = this.hub.state.pulls.filter((p) => p.cardId === card.id && p.state === 'open' && p.head).map((p) => `${short(p)} at ${p.head!.slice(0, 12)}`).join(', ')
    const changes: Change[] = []
    for (const [partId, pulls] of byPart) {
      const part = this.card(partId)
      const agentId = live(part.agentId) ?? live(part.meantFor)
      const name = agentId ? this.hub.state.agents.find((a) => a.id === agentId)?.name : undefined
      const which = pulls.map((p) => `${short(p)}: ${failedOf(p).map((c) => (c.url ? `${c.name} (${c.url})` : c.name)).join(', ')}`).join('; ')
      const text = `The shared tree’s pull requests failed their checks: ${which}. Find out why, fix it in the tree, and finish this part again with complete_task and a summary: when every part is done the tree ships again, to the same pull requests, and their checks run again. A repo whose files don’t change keeps its commits, so a pin to one of them holds${heads ? ` (${heads})` : ''}. If a failure isn’t this tree’s, say so in the summary, and why. (The hub sent it back${name ? ` to ${name}` : ''}.)`
      changes.push({ type: 'card.update', id: part.id, fields: { ...handMove(part, 'ready'), meantFor: agentId, progress: undefined }, activity: { at, by: 'hub', kind: 'comment', text } })
    }
    const titles = [...byPart.keys()].map((id) => `“${this.card(id).title}”`).join(', ')
    changes.push({ type: 'card.update', id: card.id, fields: { ...handMove(card, 'ready'), checksSentBack }, activity: { at, by: 'hub', kind: 'said', text: `${names} failed. Sent back to ${titles}, in its shared tree: it ships again when ${byPart.size === 1 ? 'that part is' : 'they’re'} done.` } })
    await this.hub.recordAll({ kind: 'hub' }, changes)
  }
}
