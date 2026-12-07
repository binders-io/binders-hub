import type { Merger } from '../merger.ts'
import type { Change } from '../../../shared/state.ts'
import { titleOf } from '../../../shared/notes.ts'
import { cardChangeSet, cardsOfSet, setChangeSet, pullOf } from '../../../shared/changeSet.ts'
import type { ChangeSet, FileDiff, IntegratedRepo, PullRequest, SetIntegration } from '../../../shared/work.ts'
import { GitHubError, type GitHub } from '../github.ts'
import { parseGoMod, pseudoCommit, upstreamFirst, type GoMod } from '../goPins.ts'
import type { Integrated } from '../merger.ts'
import { Refused, type Actor } from '../hub.ts'
import { noted } from '../history.ts'
import { EnvironmentService } from './environments.ts'
import { mergeableOf } from './base.ts'
import { allMergedWith, changeSetName, sameRepo, sameSetName, meantBase, setNameOf } from '../../../shared/work.ts'

// Change sets: a card's work as one thing, pull requests in order, and approving and merging them. Delivery, what GitHub
// then deploys, is the environments' (environments.ts).

export abstract class ChangeSetService extends EnvironmentService {
  /**
   * A card's Change Set: its pull request's diff (read from GitHub if the hub has none of its files yet) or its
   * worktree's, its brief and done-when, and the agent's log.
   */
  async changeSet(cardId: string) {
    if (this.hub.state.changeSets.some((s) => s.id === cardId)) return this.setReview(cardId)
    const card = this.card(cardId)
    const pull = pullOf(this.hub.state, card)
    if (pull && !pull.files.length) {
      const github = await this.github.forRepo(pull.repo).catch(() => undefined)
      const files = await github?.files(pull.repo, pull.number).catch(() => undefined)
      if (files?.length) await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { files } })
    }
    const set = cardChangeSet(this.hub.state, card.id)!
    // New commits since the debrief that's on the card: what they are, so writing it again can say what changed since.
    const gap = set.debrief?.outOfDate
    if (gap && pull) {
      const compared = await this.compareGap(pull.repo, gap.from, gap.to)
      if (compared) set.debrief!.outOfDate = { ...gap, commits: compared.commits, files: compared.files }
    }
    return set
  }

  /** A change set's pull requests together, their files and heads read from GitHub where the hub hasn't them yet. */
  protected async setReview(setId: string) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)!
    for (const id of set.prIds) {
      const pull = this.hub.state.pulls.find((p) => p.id === id)
      if (!pull) continue
      if (!pull.files.length) {
        const github = await this.github.forRepo(pull.repo).catch(() => undefined)
        const files = await github?.files(pull.repo, pull.number).catch(() => undefined)
        if (files?.length) await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { files } })
      }
      if (!pull.head) await this.readHead(pull)
    }
    const review = setChangeSet(this.hub.state, setId)!
    // One pull request: what landed on it since the last debrief, as for a card.
    const gap = review.debrief?.outOfDate
    const only = set.prIds.length === 1 ? this.hub.state.pulls.find((p) => p.id === set.prIds[0]) : undefined
    if (gap && only) {
      const compared = await this.compareGap(only.repo, gap.from, gap.to)
      if (compared) review.debrief!.outOfDate = { ...gap, commits: compared.commits, files: compared.files }
    }
    return review
  }

  /** What landed on a pull request between two commits, when the hub can reach GitHub to read it. */
  protected async compareGap(repo: string, from: string, to: string) {
    const github = await this.github.forRepo(repo).catch(() => undefined)
    const compared = await github?.compare(repo, from, to).catch(() => undefined)
    return compared ? { commits: compared.commits, files: compared.files.map((f) => f.path) } : undefined
  }

  /**
   * The commit at a pull request's head, read from GitHub when the hub hasn't heard of it yet (a pull request opened
   * before the hub kept heads), and recorded so the card can see it move.
   */
  protected async readHead(pull: PullRequest) {
    const github = await this.github.forRepo(pull.repo).catch(() => undefined)
    const info = await github?.pull(pull.repo, pull.number).catch(() => undefined)
    if (!info) return undefined
    if (this.hub.state.pulls.find((p) => p.id === pull.id)?.head !== info.headSha) await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { head: info.headSha } })
    return info.headSha
  }

  /** A pull request into the hub: read from GitHub when it can be, linked to its card, and put in its binder's change set. */
  async linkPull(repo: string, number: number, link: { cardId?: string; agentId?: string }): Promise<PullRequest> {
    // The one the hub has already, however its repo was written (a webhook says it as GitHub does; a person may not).
    const known = this.hub.state.pulls.find((p) => sameRepo(p.repo, repo) && p.number === number)
    const id = known?.id ?? `${repo}#${number}`
    let pull: PullRequest = known ?? { id, repo, number, title: `Pull request ${number}`, branch: '', url: `https://github.com/${repo}/pull/${number}`, state: 'open', checks: [], files: [] }
    const github = await this.github.forRepo(repo).catch(() => undefined)
    if (github) {
      try {
        const info = await github.pull(repo, number)
        const [files, checks] = await Promise.all([github.files(repo, number).catch(() => pull.files), github.checks(repo, info.headSha).catch(() => pull.checks)])
        const moved = !!pull.head && pull.head !== info.headSha
        pull = { ...pull, title: info.title, branch: info.branch, url: info.url, head: info.headSha, openedAt: pull.openedAt ?? info.createdAt, headAt: moved ? new Date().toISOString() : pull.headAt ?? info.createdAt, state: info.merged || (pull.state === 'merged' && info.state === 'closed') ? 'merged' : info.state === 'closed' ? 'closed' : pull.state, ...(info.merged && info.mergeSha ? { mergeSha: info.mergeSha } : {}), additions: info.additions, deletions: info.deletions, files, checks }
      } catch (error) {
        if (!(error instanceof GitHubError)) throw error
      }
    }
    // Read again with its lines: they're back in the state, so it isn't one whose lines were dropped.
    const { linesDropped, ...kept } = pull
    pull = { ...kept, cardId: link.cardId ?? pull.cardId, agentId: link.agentId ?? pull.agentId, ...(linesDropped && !pull.files.some((f) => f.lines.length) ? { linesDropped } : {}) }
    await this.hub.record({ kind: 'hub' }, { type: 'pr.put', pull })
    const card = pull.cardId ? this.hub.state.cards.find((c) => c.id === pull.cardId) : undefined
    // The pull request has the diff now, so the card needn't carry its worktree's too.
    if (card?.worktree && pull.files.length) await this.hub.record({ kind: 'hub' }, { type: 'card.update', id: card.id, fields: { worktree: undefined } })
    if (card && !this.hub.state.changeSets.some((s) => s.prIds.includes(pull.id))) await this.addToSet(card.binderId, pull.id, card.noteId)
    return this.hub.state.pulls.find((p) => p.id === id)!
  }

  /**
   * A pull request's diff with its lines. The state has them until the pull request has been over for a while; after
   * that GitHub does, and they're read from it each time and not put back.
   */
  async pullFiles(pull: PullRequest): Promise<FileDiff[]> {
    if (!pull.linesDropped) return pull.files
    const github = await this.github.forRepo(pull.repo).catch(() => undefined)
    if (!github) throw new Refused('This pull request is old, so its changes are kept on GitHub, and the hub can’t reach GitHub right now. Try again in a moment.')
    try {
      return await github.files(pull.repo, pull.number)
    } catch {
      throw new Refused('This pull request is old, so its changes are kept on GitHub, and GitHub didn’t answer. Try again in a moment.')
    }
  }

  /**
   * When a pull request ended: what its card says (it merged then), else what the hub noted the first time it saw it
   * over. Not known until then.
   */
  private endedOf(pull: PullRequest): number | undefined {
    const card = pull.cardId ? this.hub.state.cards.find((c) => c.id === pull.cardId) : undefined
    const merged = pull.state === 'merged' ? card?.activity.findLast((a) => a.kind === 'merged')?.at : undefined
    const at = Date.parse(pull.endedAt ?? merged ?? '')
    return Number.isFinite(at) ? at : undefined
  }

  /**
   * A pull request that's been merged or closed for longer than `keptMs` keeps its files' names and counts but not
   * their lines: GitHub has those, and the hub asks it when they're opened (`pullFiles`). A pull request over with no
   * date to count from is dated now. At most `batch` pull requests at a time, so one pass never writes a huge change.
   * Gives how many were changed.
   */
  async dropOldDiffs(now: number, keptMs: number, batch = 20): Promise<number> {
    const changes: Change[] = []
    for (const pull of this.hub.state.pulls) {
      if (changes.length >= batch) break
      if ((pull.state !== 'merged' && pull.state !== 'closed') || pull.linesDropped || !pull.files.some((f) => f.lines?.length)) continue
      const ended = this.endedOf(pull)
      if (ended === undefined) changes.push({ type: 'pr.update', id: pull.id, fields: { endedAt: new Date(now).toISOString() } })
      else if (now - ended > keptMs) changes.push({ type: 'pr.update', id: pull.id, fields: { files: pull.files.map((f) => ({ ...f, lines: [] })), linesDropped: true } })
    }
    if (changes.length) await this.hub.recordAll({ kind: 'hub' }, changes)
    return changes.length
  }

  /**
   * A card done, or with a pull request that has its files, needn't carry its worktree's diff too: cleared where it's
   * still there (cards from before it was cleared as they went, and ones a person or GitHub moved on). At most `batch`.
   */
  async clearDoneWorktrees(batch = 20): Promise<number> {
    const changes: Change[] = []
    for (const card of this.hub.state.cards) {
      if (changes.length >= batch) break
      if (card.worktree && this.pullHasDiff(card)) changes.push({ type: 'card.update', id: card.id, fields: { worktree: undefined } })
    }
    if (changes.length) await this.hub.recordAll({ kind: 'hub' }, changes)
    return changes.length
  }

  /**
   * Change sets that can't end on their own any more end here:
   * - a pull request whose card was deleted comes out of its set, as nothing will finish it;
   * - a set in review or merging whose pull requests have all merged or closed (on GitHub, or by a train a restart cut
   *   off) is merged, or goes when none of them merged;
   * - a set left with no pull requests goes.
   * A set still assembling keeps its merged pull requests: it's still taking more. Gives how many sets were changed.
   */
  async finishStuckSets(): Promise<number> {
    const state = this.hub.state
    const changes: Change[] = []
    for (const set of state.changeSets) {
      if (set.state !== 'assembling' && set.state !== 'review' && set.state !== 'merging') continue
      const pulls = new Map(set.prIds.map((id) => [id, state.pulls.find((p) => p.id === id)]))
      const kept = set.prIds.filter((id) => {
        const pull = pulls.get(id)
        if (!pull) return false
        const over = pull.state === 'merged' || pull.state === 'closed'
        return over || !pull.cardId || state.cards.some((c) => c.id === pull.cardId)
      })
      const left = kept.map((id) => pulls.get(id)!)
      const over = left.length > 0 && left.every((p) => p.state === 'merged' || p.state === 'closed')
      if (!left.length || (over && set.state !== 'assembling' && !left.some((p) => p.state === 'merged'))) {
        clearTimeout(this.trainTimers.get(set.id))
        this.trainTimers.delete(set.id)
        changes.push({ type: 'set.delete', id: set.id })
      } else if (over && set.state !== 'assembling') {
        changes.push({ type: 'set.update', id: set.id, fields: { prIds: kept, state: 'merged', waiting: undefined, mergedAt: this.now() } })
      } else if (kept.length !== set.prIds.length) {
        changes.push({ type: 'set.update', id: set.id, fields: { prIds: kept, waiting: set.waiting?.filter((w) => kept.includes(w.prId)) } })
      }
    }
    if (!changes.length) return 0
    await this.hub.recordAll({ kind: 'hub' }, changes)
    await this.settleSets()
    // An approved set that lost a pull request and still has some to merge: its train goes on without it.
    for (const change of changes) {
      const set = change.type === 'set.update' ? this.hub.state.changeSets.find((s) => s.id === change.id) : undefined
      if (set?.state === 'merging') void this.runTrain(set.id).catch(() => undefined)
    }
    return changes.length
  }

  /**
   * Approved sets whose train a restart cut off run it again, once what can't end on its own has: what merged meanwhile
   * is seen, and the rest goes on.
   */
  async resumeTrains() {
    await this.finishStuckSets().catch(() => 0)
    for (const set of this.hub.state.changeSets) if (set.state === 'merging') void this.runTrain(set.id).catch(() => undefined)
  }

  /** Pull requests whose branch the hub couldn't delete (no GitHub, or not allowed): not asked again until it restarts. */
  private branchesKept = new Set<string>()

  /**
   * An agent's branch (binders/…) is deleted on GitHub once its pull request merges, unless another open pull request is
   * built on it. A repo that deletes merged branches itself has done it already, which GitHub says, and that's kept as
   * done. A branch whose pull request closed without merging is kept: its card waits for a person, and the work with it.
   * At most `batch` at a time. Gives how many were settled.
   */
  async deleteMergedBranches(batch = 5): Promise<number> {
    let settled = 0
    for (const pull of this.hub.state.pulls) {
      if (settled >= batch) break
      if (pull.state !== 'merged' || pull.branchDeleted || !pull.branch.startsWith('binders/') || this.branchesKept.has(pull.id)) continue
      const github = await this.github.forRepo(pull.repo).catch(() => undefined)
      if (!github) {
        this.branchesKept.add(pull.id)
        continue
      }
      try {
        if (await github.builtOn(pull.repo, pull.branch)) {
          this.branchesKept.add(pull.id)
          continue
        }
        await github.deleteBranch(pull.repo, pull.branch)
      } catch (error) {
        const status = (error as GitHubError).status
        // 422 and 404: there's no such branch (deleted with the merge, or by hand).
        if (status !== 422 && status !== 404) {
          this.branchesKept.add(pull.id)
          continue
        }
      }
      await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { branchDeleted: true } })
      settled++
    }
    return settled
  }

  /** The binder's change set that's taking pull requests, made when there isn't one. */
  protected async addToSet(binderId: string, prId: string, noteId?: string) {
    // A note named into a set (a release, say) goes to the open set of that name. A note whose work stays together has a
    // set of its own. The set that's open, neither named nor a note's own, takes everything else.
    const name = setNameOf(this.hub.state, noteId)
    const forNote = name ? undefined : this.ownSetNote(noteId)
    const open = this.hub.state.changeSets.find((s) => s.binderId === binderId && s.state === 'assembling' && (name ? sameSetName(s.name, name) : s.forNote === forNote && !s.name))
    if (open) {
      await this.hub.record({ kind: 'hub' }, { type: 'set.update', id: open.id, fields: { prIds: [...open.prIds, prId], noteIds: noteId && !open.noteIds.includes(noteId) ? [...open.noteIds, noteId] : open.noteIds } })
      return
    }
    await this.hub.record({ kind: 'hub' }, { type: 'set.put', set: this.newSet(binderId, [prId], noteId, name, forNote) })
  }

  /** A change set, assembling, with its number: named when it's a named set's, else after its first note. */
  private newSet(binderId: string, prIds: string[], noteId?: string, name?: string, forNote?: string): ChangeSet {
    const number = Math.max(this.hub.state.setsMade ?? 0, ...this.hub.state.changeSets.map((s) => s.number)) + 1
    const note = noteId ? this.hub.state.notes.find((n) => n.id === noteId) : undefined
    const title = name ?? (note ? titleOf(note.text) : `Change set ${number}`)
    return { id: `set-${number}`, binderId, number, title, summary: '', state: 'assembling', prIds, noteIds: noteId ? [noteId] : [], ...(name ? { name } : {}), ...(forNote ? { forNote } : {}) }
  }

  /**
   * The change set a note's work goes to, by name (a release, say), or none to go back to the open one or its own. Its
   * open pull requests still waiting in a set that's assembling move with it, so a set that's been taking them lets
   * them go; merged ones, and those in a set already in review or approved, stay where they are.
   */
  async setNoteSetName(login: string, noteId: string, given: string | null) {
    const note = this.hub.state.notes.find((n) => n.id === noteId)
    if (!note) throw new Refused('That note is gone.')
    const name = given === null ? undefined : changeSetName(given)
    if (given !== null && !name) throw new Refused('Give the change set a name, or none.')
    const was = setNameOf(this.hub.state, noteId)
    if ((was ?? '') === (name ?? '')) return { ok: true, name: name ?? null, moved: 0 }
    // The same name written another way: kept as now written, its pull requests where they are.
    if (sameSetName(was, name)) {
      await this.hub.record({ kind: 'user', login }, { type: 'note.work', noteId, fields: { setName: name } })
      return { ok: true, name: name ?? null, moved: 0 }
    }
    const state = this.hub.state
    const cardIds = new Set(state.cards.filter((c) => c.noteId === noteId).map((c) => c.id))
    const ours = (prId: string) => {
      const pull = state.pulls.find((p) => p.id === prId)
      return !!pull && pull.state === 'open' && !!pull.cardId && cardIds.has(pull.cardId)
    }
    // Where its pull requests go: the open set of the name, else a new one; with no name, the set they'd join anyway.
    const forNote = name ? undefined : this.ownSetNote(noteId)
    const target = state.changeSets.find((s) => s.binderId === note.binderId && s.state === 'assembling' && (name ? sameSetName(s.name, name) : s.forNote === forNote && !s.name))
    const leaving = state.changeSets.filter((s) => s.binderId === note.binderId && s.state === 'assembling' && s.id !== target?.id && s.prIds.some(ours))
    const moving = leaving.flatMap((s) => s.prIds.filter(ours))
    const changes: Change[] = [{ type: 'note.work', noteId, fields: { setName: name } }]
    for (const set of leaving) {
      const prIds = set.prIds.filter((id) => !ours(id))
      // The note stays one of the set's while another of its pull requests is still in it.
      const noteIds = set.noteIds.filter((id) => id !== noteId || prIds.some((pr) => cardIds.has(state.pulls.find((p) => p.id === pr)?.cardId ?? '')))
      if (prIds.length) changes.push({ type: 'set.update', id: set.id, fields: { prIds, noteIds } })
      else {
        // Emptied: gone, as a deleted set is, from the environments that had it too.
        for (const env of state.environments.filter((e) => e.changeSetIds.includes(set.id))) changes.push({ type: 'env.update', id: env.id, fields: { changeSetIds: env.changeSetIds.filter((x) => x !== set.id) } })
        changes.push({ type: 'set.delete', id: set.id })
      }
    }
    if (moving.length) {
      if (target) changes.push({ type: 'set.update', id: target.id, fields: { prIds: [...target.prIds, ...moving], noteIds: target.noteIds.includes(noteId) ? target.noteIds : [...target.noteIds, noteId] } })
      else changes.push({ type: 'set.put', set: this.newSet(note.binderId, moving, noteId, name, forNote) })
    }
    await this.hub.recordAll({ kind: 'user', login }, changes)
    const into = name ? `the change set “${name}”` : 'the change set that’s open'
    await noted(this.hub, { kind: 'user', login }, `“${titleOf(note.text)}”’s work goes to ${into}${moving.length ? `, with its ${moving.length} open pull request${moving.length === 1 ? '' : 's'}` : ''}.`)
    return { ok: true, name: name ?? null, moved: moving.length }
  }

  // Change sets -----------------------------------------------------------------------------------------------------

  async sendForReview(login: string, setId: string) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set) throw new Refused(`No change set ${setId}.`)
    if (set.state !== 'assembling') throw new Refused('That change set isn’t taking pull requests any more.')
    await this.hub.record({ kind: 'user', login }, { type: 'set.update', id: set.id, fields: { state: 'review', reviewAt: this.now() } })
  }

  /**
   * Deletes a change set, in any state. Nothing changes on GitHub: its pull requests stay as they are, and stay out of
   * change sets unless their agent finishes the card again. An approved set's train stops, after any merge under way.
   */
  async deleteSet(login: string, setId: string) {
    if (!this.hub.state.changeSets.some((s) => s.id === setId)) throw new Refused(`No change set ${setId}.`)
    clearTimeout(this.trainTimers.get(setId))
    this.trainTimers.delete(setId)
    const before = this.trains.get(setId) ?? Promise.resolve()
    return before.catch(() => undefined).then(async () => {
      this.trains.delete(setId)
      const set = this.hub.state.changeSets.find((s) => s.id === setId)
      if (!set) return
      const changes: Change[] = [
        ...cardsOfSet(this.hub.state, set).map((card): Change => ({ type: 'card.activity', id: card.id, activity: { at: this.now(), by: login, kind: 'said', text: `Deleted change set #${set.number}. Its pull request stays as it is on GitHub.` } })),
        ...this.hub.state.environments.filter((e) => e.changeSetIds.includes(setId)).map((e): Change => ({ type: 'env.update', id: e.id, fields: { changeSetIds: e.changeSetIds.filter((s) => s !== setId) } })),
        { type: 'set.delete', id: setId },
      ]
      await this.hub.recordAll({ kind: 'user', login }, changes)
      await noted(this.hub, { kind: 'user', login }, `Deleted change set #${set.number} “${set.title}”.`)
    })
  }

  async reorderSet(login: string, setId: string, prIds: string[]) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set || [...prIds].sort().join() !== [...set.prIds].sort().join()) throw new Refused('Give the same pull requests in their new order.')
    await this.hub.record({ kind: 'user', login }, { type: 'set.update', id: set.id, fields: { prIds } })
  }

  /**
   * Whether a pull request merges into its base as things are now. GitHub works it out after each push or merge, so a
   * "not yet" is asked again a few times.
   */
  async checkMergeable(pullId: string, token?: string): Promise<PullRequest['mergeable']> {
    const pull = this.hub.state.pulls.find((p) => p.id === pullId)
    if (!pull || pull.state === 'merged' || pull.state === 'closed') return pull?.mergeable
    const github = await this.githubAs(pull.repo, token)
    if (!github) return pull.mergeable
    let info = await github.pull(pull.repo, pull.number)
    for (let tries = 0; info.mergeable === null && tries < 4; tries++) {
      await new Promise((done) => setTimeout(done, this.mergeWaitMs))
      info = await github.pull(pull.repo, pull.number)
    }
    const mergeable = mergeableOf(info)
    if (mergeable !== pull.mergeable) await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable } })
    return mergeable
  }

  /** How long to wait for GitHub to work out whether a pull request merges (shorter in tests). */
  mergeWaitMs = 1500

  /** When each pull request's mergeability was last asked of GitHub for someone opening its set, by its id. */
  private mergeAskedAt = new Map<string, number>()
  /** How long GitHub's answer stands for the next person to open the set, or the same one coming back to it. */
  lookAgainMs = 30_000

  /**
   * Every pull request in a change set, checked: what a person sees before approving. They're asked about four at a
   * time, where it was one after another, each a round trip to GitHub and up to four waits while it works it out. One
   * asked about in the last half minute isn't asked about again: the page asks each time it's opened.
   */
  async checkSet(setId: string, token?: string) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set) throw new Refused(`No change set ${setId}.`)
    const now = Date.now()
    for (const [id, at] of this.mergeAskedAt) if (now - at >= this.lookAgainMs) this.mergeAskedAt.delete(id)
    const due = set.prIds.filter((id) => !this.mergeAskedAt.has(id))
    for (const id of due) this.mergeAskedAt.set(id, now)
    const next = [...due]
    const check = async (): Promise<void> => {
      const id = next.shift()
      if (!id) return
      // One that couldn't be asked about can be asked again next time.
      await this.checkMergeable(id, token).catch(() => void this.mergeAskedAt.delete(id))
      return check()
    }
    await Promise.all([check(), check(), check(), check()])
    return this.hub.state.changeSets.find((s) => s.id === setId)!
  }

  /** Brings a pull request's branch up to date with its base, when that needs no help. */
  async updateBranch(pullId: string, token?: string) {
    const pull = this.hub.state.pulls.find((p) => p.id === pullId)
    if (!pull) throw new Refused(`No pull request ${pullId}.`)
    const github = await this.githubAs(pull.repo, token)
    if (!github) throw new Refused('GitHub isn’t connected for that repo.')
    try {
      await github.updateBranch(pull.repo, pull.number)
    } catch (error) {
      if ((error as GitHubError).status === 422) {
        await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable: 'conflicts' } })
        throw new Refused(`${pull.repo}#${pull.number} conflicts with its base: it needs resolving, not just updating.`)
      }
      throw error
    }
    await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable: 'unknown' } })
  }

  /**
   * A pull request that conflicts goes back to the agent that made it: its card is ready again, meant for that agent,
   * with what to do. Its runner takes it as it would any card, in the same worktree.
   */
  async sendBackToResolve(login: string, pullId: string, why?: string) {
    const pull = this.hub.state.pulls.find((p) => p.id === pullId)
    if (!pull) throw new Refused(`No pull request ${pullId}.`)
    const card = pull.cardId ? this.hub.state.cards.find((c) => c.id === pull.cardId) : undefined
    if (!card) throw new Refused(`${pull.repo}#${pull.number} has no card to send back.`)
    const agentId = pull.agentId ?? card.agentId ?? card.meantFor
    const text = `${why ? `${why} ` : ''}${pull.repo}#${pull.number} conflicts with its base branch. Bring the base into ${pull.branch} (git fetch, then merge it in), resolve the conflicts keeping what both sides meant, run the tests, and push to the same branch so the pull request updates. Then complete_task with ${pull.id}.`
    await this.hub.record({ kind: 'user', login }, {
      type: 'card.update', id: card.id,
      fields: { stage: 'ready', agentId: undefined, meantFor: agentId, needsYou: undefined, doing: undefined, progress: undefined },
      activity: { at: this.now(), by: login, kind: 'comment', text },
    })
    await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable: 'conflicts' } })
    return this.card(card.id)
  }

  // Integration --------------------------------------------------------------------------------------------------

  protected integrations = new Map<string, Promise<unknown>>()
  protected integrationTimers = new Map<string, NodeJS.Timeout>()
  /** How long after a pull request of an integrated set changes the hub integrates it again (shorter in tests). */
  integrateDelayMs = 60_000

  /**
   * A change set's pull requests merged together before it's approved (SetIntegration): in each repo, one branch with
   * them merged in the set's order, a library's repo before what requires it; the set's Go modules pinned there at
   * what's integrated; a pull request from it, whose checks run on the whole set. What the hub can't merge goes to one
   * card, for an agent to resolve on those branches. Run again, it carries on from what's there, so what was resolved
   * stays. One run at a time for a set.
   */
  integrateSet(login: string, setId: string, agentId?: string) {
    const before = this.integrations.get(setId) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(() => this.integrateOnce(login, setId, agentId))
    this.integrations.set(setId, next.catch(() => undefined))
    return next
  }

  /**
   * Follows the board: when a pull request of a set being integrated changes (its agent pushed, a tree shipped again),
   * or its integration card is done, the set is integrated again a minute later.
   */
  watchIntegrations() {
    // One the hub stopped in the middle of is run again: nothing else would.
    for (const set of this.hub.state.changeSets) if (set.integration?.state === 'running' && set.state !== 'merged' && set.state !== 'shipped') this.integrateLater(set.id)
    this.hub.on('entries', (entries) => {
      for (const { change } of entries) {
        let setId: string | undefined
        const pullId = change.type === 'pr.update' && change.fields && 'head' in change.fields ? change.id : change.type === 'pr.put' ? change.pull.id : undefined
        if (pullId) setId = this.hub.state.changeSets.find((s) => s.integration && (s.state === 'assembling' || s.state === 'review') && s.prIds.includes(pullId))?.id
        // Its card done by whoever worked it; not the hub's own closing of it, which comes of a run that found nothing left.
        if (change.type === 'card.update' && change.activity?.by !== 'hub' && (change.fields?.stage === 'review' || change.fields?.stage === 'live')) setId = this.hub.state.changeSets.find((s) => s.integration?.cardId === change.id && s.state !== 'merged' && s.state !== 'shipped')?.id
        if (setId) this.integrateLater(setId)
      }
    })
  }

  /** The set integrated again in a moment, once: what changes meanwhile goes in the same run. */
  protected integrateLater(setId: string) {
    clearTimeout(this.integrationTimers.get(setId))
    this.integrationTimers.set(setId, setTimeout(() => {
      this.integrationTimers.delete(setId)
      void this.integrateSet('hub', setId).catch(() => undefined)
    }, this.integrateDelayMs))
  }

  protected async integrateOnce(login: string, setId: string, agentId?: string): Promise<ChangeSet> {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set) throw new Refused(`No change set ${setId}.`)
    if (set.state === 'merged' || set.state === 'shipped') throw new Refused('That change set has merged.')
    if (!this.merger) throw new Refused('This hub can’t merge in working copies of its repos.')
    const actor: Actor = login === 'hub' ? { kind: 'hub' } : { kind: 'user', login }
    const open = set.prIds.map((id) => this.hub.state.pulls.find((p) => p.id === id)).filter((p): p is PullRequest => !!p && p.state !== 'merged' && p.state !== 'closed')
    if (!open.length) throw new Refused('It has no open pull requests to integrate.')
    const branch = integrationBranch(set)
    const was = set.integration
    await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { integration: { ...(was ?? { repos: [] }), state: 'running', at: this.now(), by: login, branch } } })
    try {
      return await this.integrateRepos(actor, login, set, open, branch, was, agentId)
    } catch (error) {
      await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { integration: { ...(was ?? { repos: [] }), state: 'failed', at: this.now(), by: login, branch, error: firstLine(error) } } })
      throw error
    }
  }

  protected async integrateRepos(actor: Actor, login: string, set: ChangeSet, open: PullRequest[], branch: string, was: SetIntegration | undefined, agentId?: string): Promise<ChangeSet> {
    const merger = this.merger
    if (!merger) throw new Refused('This hub can’t merge in working copies of its repos.')
    const byRepo = new Map<string, PullRequest[]>()
    for (const pull of open) byRepo.set(pull.repo.toLowerCase(), [...(byRepo.get(pull.repo.toLowerCase()) ?? []), pull])
    const plans: IntegrationPlan[] = []
    const repos: IntegratedRepo[] = []
    for (const pulls of byRepo.values()) {
      const repo = pulls[0].repo
      try {
        const github = await this.github.forRepo(repo)
        if (!github) throw new Error('GitHub isn’t connected for it')
        const base = (await github.pull(repo, pulls[0].number)).base
        const baseHead = await github.headOf(repo, base)
        const goModText = baseHead ? await github.fileAt(repo, 'go.mod', baseHead).catch(() => undefined) : undefined
        const branches = await Promise.all(pulls.map(async (p) => ({ id: p.id, branch: p.branch || (await github.pull(repo, p.number)).branch })))
        plans.push({ repo, github, base, ...(baseHead ? { baseHead } : {}), ...(goModText ? { goMod: parseGoMod(goModText) } : {}), pulls: branches })
      } catch (error) {
        repos.push({ repo, base: '', merged: [], settled: [], conflicts: [], error: firstLine(error) })
      }
    }
    // A library's repo first, so what requires it is pinned at what's integrated there.
    const integrated = new Map<string, { module: string; head: string }>()
    const done: IntegratedRepo[] = []
    for (const plan of upstreamFirst(plans)) {
      try {
        const merged = await merger.integrate(plan.repo, { base: plan.base, branch, pulls: plan.pulls })
        let head = merged.head
        let pinned: Record<string, string> | undefined
        const mine = plan.goMod
        // Every module integrated before this repo: the merger pins each go.mod here (its root's, a tool's in a folder)
        // at what it requires of them, and leaves the rest.
        const pins = [...integrated.values()].filter((i) => i.module !== mine?.module).map((i) => ({ module: i.module, rev: i.head }))
        if (pins.length && (await merger.pinsGo())) {
          const revs = new Map(pins.map((p) => [p.module, p.rev]))
          const message = (got: Record<string, string>) => {
            const names = Object.keys(got).map((m) => m.split('/').pop()).join(', ')
            return [`Pin ${names} at the integrated change set`, Object.keys(got).map((m) => `${m} at ${(revs.get(m) ?? got[m]).slice(0, 12)}: what change set #${set.number} integrates there.`).join('\n')].join('\n\n')
          }
          const result = await merger.repin(plan.repo, branch, { pins }, message)
          pinned = result.pinned
          if (result.pushed) head = (await plan.github.headOf(plan.repo, branch)) ?? head
        }
        if (mine?.module) integrated.set(plan.repo.toLowerCase(), { module: mine.module, head })
        let pull: IntegratedRepo['pull']
        if (head !== plan.baseHead) {
          const made = await plan.github.pullFor(plan.repo, branch, plan.base, integrationTitle(set), integrationBody(set, merged, this.hub.state.pulls))
          pull = { id: `${plan.repo}#${made.number}`, number: made.number, url: made.url }
          await this.recordIntegrationPull(set, plan.repo, made, branch, head)
        }
        done.push({ repo: plan.repo, base: plan.base, head, ...(pull ? { pull } : {}), merged: merged.merged, settled: merged.settled, conflicts: merged.conflicts, ...(pinned && Object.keys(pinned).length ? { pinned } : {}) })
      } catch (error) {
        done.push({ repo: plan.repo, base: plan.base, merged: [], settled: [], conflicts: [], error: firstLine(error) })
      }
    }
    repos.unshift(...done)
    const conflicting = repos.filter((r) => r.conflicts.length)
    const broken = repos.filter((r) => r.error)
    const state: SetIntegration['state'] = broken.length ? 'failed' : conflicting.length ? 'conflicts' : 'clean'
    let cardId = was?.cardId
    if (conflicting.length) cardId = await this.integrationCard(actor, set, branch, repos, agentId)
    else if (cardId && !this.integrationFailing(repos).length) await this.integrationCardDone(cardId, set)
    await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { integration: { state, at: this.now(), by: login, branch, repos, ...(cardId ? { cardId } : {}), ...(broken.length ? { error: broken.map((r) => `${r.repo}: ${r.error}`).join('; ') } : {}) } } })
    if (actor.kind === 'user') {
      const conflicts = conflicting.reduce((n, r) => n + r.conflicts.length, 0)
      await noted(this.hub, actor, `Integrated change set #${set.number} “${set.title}”: ${state === 'clean' ? `all of it, in ${repos.length} ${repos.length === 1 ? 'repo' : 'repos'}` : state === 'conflicts' ? `${conflicts} ${conflicts === 1 ? 'pull request conflicts' : 'pull requests conflict'} with what was merged before, on a card to resolve` : 'some repos couldn’t be integrated'}.`)
    }
    return this.hub.state.changeSets.find((s) => s.id === set.id)!
  }

  /** An integration pull request in the state, the hub's: its checks followed like any, and no card or set of its own. */
  protected async recordIntegrationPull(set: ChangeSet, repo: string, made: { number: number; url: string }, branch: string, head: string) {
    const id = `${repo}#${made.number}`
    const known = this.hub.state.pulls.find((p) => sameRepo(p.repo, repo) && p.number === made.number)
    const github = await this.github.forRepo(repo).catch(() => undefined)
    const checks = (github ? await github.checks(repo, head).catch(() => undefined) : undefined) ?? known?.checks ?? []
    const pull: PullRequest = { ...(known ?? { id, repo, number: made.number, files: [], openedAt: this.now() }), title: integrationTitle(set), branch, url: made.url, state: 'open', head, checks, integrates: set.id }
    await this.hub.record({ kind: 'hub' }, { type: 'pr.put', pull })
  }

  /**
   * The card where what the hub couldn't merge is resolved: made the first time, then kept up to date (ready again,
   * with what's left), and meant for the agent asked, else the one with the most of the set's work.
   */
  protected async integrationCard(actor: Actor, set: ChangeSet, branch: string, repos: IntegratedRepo[], agentId?: string): Promise<string> {
    const pulls = this.hub.state.pulls
    const named = (id: string) => {
      const p = pulls.find((x) => x.id === id)
      return p ? `${p.repo.split('/')[1]}#${p.number} (${p.branch})` : id
    }
    const withConflicts = repos.filter((r) => r.conflicts.length)
    const list = withConflicts.map((r) => `${r.repo}:\n${r.conflicts.map((c) => `- ${named(c.prId)}: ${c.files.join(', ')}`).join('\n')}`).join('\n\n')
    const brief = [
      `Change set #${set.number} “${set.title}” is merged together before it's approved, in ${branch} in each of its repos. The hub merged what it could; the pull requests below change the same lines as what was merged before them, so they're left out until they're resolved.`,
      `In each repo: fetch, check out ${branch}, and merge each listed branch, in this order. Resolve each conflict keeping what both changes meant: they're separate pieces of work that land together. Make generated files again from the merged code (an API spec, a client or schema generated from it), never merge them by hand. Build and run the tests, then push to ${branch}. Never force-push: what's there is the rest of the set. Then complete the card.`,
      list,
      'The hub integrates again when you complete the card and whenever one of these pull requests changes: what you resolved stays.',
    ].join('\n\n')
    const title = `[${withConflicts.map((r) => r.repo.split('/')[1]).join(', ')}] Integrate change set #${set.number} “${set.title}”`
    const existing = set.integration?.cardId ? this.hub.state.cards.find((c) => c.id === set.integration!.cardId) : undefined
    const meantFor = agentId ?? existing?.meantFor ?? this.integratorOf(set)
    if (existing) {
      const working = existing.stage === 'working'
      await this.hub.record(actor, {
        type: 'card.update', id: existing.id,
        fields: { title, brief, ...(working ? {} : { stage: 'ready' as const, agentId: undefined, needsYou: undefined, ...(meantFor ? { meantFor } : {}) }) },
        activity: { at: this.now(), by: 'hub', kind: 'comment', text: `Integrated again. What's still left out:\n\n${list}` },
      })
      return existing.id
    }
    const card = await this.createCard(actor, {
      binderId: set.binderId, title, brief, size: 'M', stage: 'ready',
      doneWhen: `Every pull request of change set #${set.number} is merged into ${branch} in its repo, generated files are made again from the merged code, and the build and tests pass there.`,
      ...(meantFor ? { meantFor } : {}),
      said: `Made for change set #${set.number}: the hub couldn’t merge all of its pull requests together.`,
    })
    return card.id
  }

  /** Nothing left to resolve: the integration card is done, unless an agent is on it still. */
  protected async integrationCardDone(cardId: string, set: ChangeSet) {
    const card = this.hub.state.cards.find((c) => c.id === cardId)
    if (!card || card.stage === 'live' || card.stage === 'working') return
    await this.hub.record({ kind: 'hub' }, { type: 'card.update', id: cardId, fields: { stage: 'live', agentId: undefined, needsYou: undefined }, activity: { at: this.now(), by: 'hub', kind: 'said', text: `Every pull request of change set #${set.number} is integrated.` } })
  }

  /** The hub's own sending back of failed checks, then an integration pull request's (sendBackIntegrationChecks). */
  override async sendBackFailedChecks() {
    await super.sendBackFailedChecks()
    await this.sendBackIntegrationChecks()
  }

  /** A set's integration pull requests whose checks failed, all of them finished. */
  protected integrationFailing(repos: IntegratedRepo[]) {
    const failing: { repo: IntegratedRepo; pull: PullRequest; failed: PullRequest['checks'] }[] = []
    for (const r of repos) {
      const pull = r.pull ? this.hub.state.pulls.find((p) => p.id === r.pull!.id) : undefined
      if (!pull || pull.state !== 'open') continue
      const failed = pull.checks.filter((c) => c.state === 'failed')
      if (failed.length && !pull.checks.some((c) => c.state === 'queued' || c.state === 'running')) failing.push({ repo: r, pull, failed })
    }
    return failing
  }

  /**
   * The checks on a whole set failed where each part's own passed: its parts merge but don't work together yet (a type
   * one changed that another uses, a registry both add to). It goes to the set's integration card, made if it has none,
   * for an agent to fix on the integration branches: once for each commit at an integration pull request's head, three
   * times at most for one, after which it's said on the card for a person.
   */
  protected async sendBackIntegrationChecks() {
    const most = 3
    for (const set of this.hub.state.changeSets) {
      const i = set.integration
      if (!i || i.state === 'running' || set.state === 'merged' || set.state === 'shipped') continue
      const failing = this.integrationFailing(i.repos)
      const card = i.cardId ? this.hub.state.cards.find((c) => c.id === i.cardId) : undefined
      const sent = card?.checksSentBack ?? []
      const keyOf = (pull: PullRequest) => `${pull.id}@${pull.head ?? ''}`
      const fresh = failing.filter((f) => !sent.includes(keyOf(f.pull)))
      if (!fresh.length) continue
      const checksSentBack = [...sent, ...fresh.map((f) => keyOf(f.pull))].slice(-40)
      const list = fresh.map((f) => `- ${f.repo.repo.split('/')[1]}#${f.pull.number}: ${f.failed.map((c) => (c.url ? `${c.name} (${c.url})` : c.name)).join(', ')}`).join('\n')
      const at = this.now()
      if (card && fresh.some((f) => sent.filter((k) => k.startsWith(`${f.pull.id}@`)).length >= most)) {
        await this.hub.record({ kind: 'hub' }, { type: 'card.update', id: card.id, fields: { checksSentBack }, activity: { at, by: 'hub', kind: 'said', text: `The checks on the whole set failed again:\n\n${list}\n\nThey failed after ${most} goes, so it stays as it is for a person to look at.` } })
        continue
      }
      const text = [
        `The checks on change set #${set.number} as a whole failed, where each pull request's own passed: its parts merge, but don't work together yet.`,
        list,
        `In each repo: fetch, check out ${i.branch}, and find why (a type or function one part changed that another uses, a registry or list both add to, a generated file made from one part only). Fix it there, build and run the tests, and push to ${i.branch}. Never force-push. Then complete the card.`,
      ].join('\n\n')
      const meantFor = card?.meantFor ?? this.integratorOf(set)
      if (card) {
        const working = card.stage === 'working'
        await this.hub.record({ kind: 'hub' }, {
          type: 'card.update', id: card.id,
          fields: { checksSentBack, ...(working ? {} : { stage: 'ready' as const, agentId: undefined, needsYou: undefined, ...(meantFor ? { meantFor } : {}) }) },
          activity: { at, by: 'hub', kind: 'comment', text, ...(working ? { resume: true } : {}) },
        })
        continue
      }
      const repos = [...new Set(fresh.map((f) => f.repo.repo.split('/')[1]))]
      const made = await this.createCard({ kind: 'hub' }, {
        binderId: set.binderId, title: `[${repos.join(', ')}] Integrate change set #${set.number} “${set.title}”`, brief: text, size: 'M', stage: 'ready',
        doneWhen: `The checks on every integration pull request of change set #${set.number} pass, on ${i.branch} in each repo.`,
        ...(meantFor ? { meantFor } : {}),
        said: `Made for change set #${set.number}: its pull requests merge together, but the checks on the whole set failed.`,
      })
      await this.hub.recordAll({ kind: 'hub' }, [
        { type: 'card.update', id: made.id, fields: { checksSentBack } },
        { type: 'set.update', id: set.id, fields: { integration: { ...i, cardId: made.id } } },
      ])
    }
  }

  /** The agent with the most of a set's work, still on the hub: who resolves its integration unless someone's asked. */
  protected integratorOf(set: ChangeSet): string | undefined {
    const counts = new Map<string, number>()
    for (const id of set.prIds) {
      const pull = this.hub.state.pulls.find((p) => p.id === id)
      const card = pull?.cardId ? this.hub.state.cards.find((c) => c.id === pull.cardId) : undefined
      const agent = card?.agentId ?? card?.meantFor ?? pull?.agentId
      if (agent && this.hub.state.agents.some((a) => a.id === agent && !a.revoked)) counts.set(agent, (counts.get(agent) ?? 0) + 1)
    }
    return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0]
  }

  /** Settles conflicts the hub can (both sides only added lines) by merging the base into a pull request's branch. */
  merger?: Merger
  /** How change sets merge: merge commits unless the hub's options say otherwise. */
  mergeMethod: () => 'merge' | 'squash' | 'rebase' = () => 'merge'
  protected trains = new Map<string, Promise<unknown>>()
  protected trainTimers = new Map<string, NodeJS.Timeout>()

  /**
   * Approving a change set starts its merge train: every pull request in it merges as soon as it's ready, in order
   * where it can, without stopping for the ones that aren't. Failing checks refuse it, as nothing should merge then.
   */
  async approveSet(login: string, setId: string, token?: string) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set) throw new Refused(`No change set ${setId}.`)
    // Approved and merging already: approving again sends the person's approval to GitHub again, for what's still open.
    const again = set.state === 'merging'
    if (!again && set.state !== 'review' && set.state !== 'assembling') throw new Refused('That change set was already approved.')
    if (again && !token) throw new Refused('It’s approved and merging already. Connect your GitHub (Your account, from your picture at the top → Connect) and the hub sends GitHub your approval.')
    // A set integrated cleanly merges its integration pull requests: theirs are the checks that count, on the whole set.
    const integrated = isIntegrated(set)
    const pulls = (integrated ? integrated.map((r) => r.pull!.id) : set.prIds).map((id) => this.hub.state.pulls.find((p) => p.id === id)).filter((p): p is PullRequest => !!p)
    const open = pulls.filter((p) => p.state !== 'merged' && p.state !== 'closed')
    const failing = open.flatMap((p) => p.checks.filter((c) => c.state === 'failed').map((c) => `${p.repo.split('/')[1]}#${p.number} ${c.name}`))
    if (failing.length && !again) throw new Refused(`Some checks failed: ${failing.join(', ')}.`)
    if (!again) {
      await this.hub.record({ kind: 'user', login }, { type: 'set.update', id: set.id, fields: { state: 'merging', approvedBy: login, approvedAt: this.now(), waiting: undefined } })
      await noted(this.hub, { kind: 'user', login }, `Approved change set #${set.number} “${set.title}”.`)
    }
    // The person's approval goes to GitHub as theirs, on every pull request at once, whatever it still waits for: a repo
    // whose rules want a review won't merge without one, and the train merges each later, without the person's token.
    if (token) {
      const github = this.github.asUser(token)
      for (const pull of open) await this.sendApproval(set, pull, login, github)
      if (again) await noted(this.hub, { kind: 'user', login }, `Sent GitHub ${login}’s approval of change set #${set.number} “${set.title}” again.`)
    }
    await this.runTrain(set.id, login, token)
    return this.hub.state.changeSets.find((s) => s.id === set.id)!
  }

  /** Posts an approving review on GitHub, as whoever `github` is, and keeps whether GitHub took it. */
  protected async sendApproval(set: ChangeSet, pull: PullRequest, by: string, github: { approve(repo: string, number: number, body?: string): Promise<unknown> }, earlier?: PullRequest['review']) {
    const head = this.hub.state.pulls.find((p) => p.id === pull.id)?.head
    try {
      await github.approve(pull.repo, pull.number, `Approved in Binders with change set #${set.number}.`)
      await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { review: { by, ...(head ? { head } : {}) } } })
      return true
    } catch (error) {
      // What GitHub said to the one refused before stays with it: that's usually what the person needs to know.
      const said = (error as Error).message.split('\n')[0].slice(0, 300)
      const refused = earlier?.refused ? `${said}; ${earlier.by}’s before it: ${earlier.refused}` : said
      await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { review: { by, ...(head ? { head } : {}), refused } } })
      return false
    }
  }

  /** Whether a pull request has an approving review on GitHub from the hub, at the commit it's at now. */
  protected reviewed(pull: PullRequest) {
    const review = pull.review
    return !!review && !review.refused && (!review.head || !pull.head || review.head === pull.head)
  }

  /** Why a pull request the repo's rules hold waits: what became of the approval the hub sent. */
  protected heldBecause(pullId: string, short: string) {
    const review = this.hub.state.pulls.find((p) => p.id === pullId)?.review
    const whose = review ? (review.by === 'hub' ? 'the hub’s' : `${review.by}’s`) : undefined
    if (review?.refused) return `${short}: GitHub didn’t take ${whose} approval (${review.refused})`
    if (review) return `${short}: the repo’s rules don’t allow merging yet, even with ${whose} approval`
    return `${short}: the repo’s rules don’t allow merging yet`
  }

  /** Runs a set's train once, one run at a time per set: merges what's ready, and says what the rest wait for. */
  runTrain(setId: string, login = 'hub', token?: string) {
    const before = this.trains.get(setId) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(() => this.trainOnce(setId, login, token))
    this.trains.set(setId, next.catch(() => undefined))
    return next
  }

  /**
   * Follows the board: when a pull request in an approved set changes (checks finish, its agent pushes a fix, GitHub
   * says it merges now), the train runs again a moment later.
   */
  watchTrains() {
    this.hub.on('entries', (entries) => {
      for (const { change } of entries) {
        const pullId = change.type === 'pr.update' ? change.id : change.type === 'pr.put' ? change.pull.id : undefined
        if (!pullId) continue
        // One of the set's own, or an integration pull request of it: its checks passing or its approval is what the
        // train of an integrated set waits for.
        const integrates = change.type === 'pr.put' ? change.pull.integrates : this.hub.state.pulls.find((p) => p.id === pullId)?.integrates
        const set = this.hub.state.changeSets.find((s) => s.state === 'merging' && (s.prIds.includes(pullId) || (!!integrates && integrates === s.id)))
        if (!set) continue
        clearTimeout(this.trainTimers.get(set.id))
        this.trainTimers.set(set.id, setTimeout(() => { this.trainTimers.delete(set.id); void this.runTrain(set.id).catch(() => undefined) }, this.trainDelayMs))
      }
    })
  }

  /** How long the train waits after a change before running again (shorter in tests). */
  trainDelayMs = 3000

  protected async trainOnce(setId: string, login: string, token?: string) {
    const set = this.hub.state.changeSets.find((s) => s.id === setId)
    if (!set || set.state !== 'merging') return
    const actor: Actor = login === 'hub' ? { kind: 'hub' } : { kind: 'user', login }
    const by = set.approvedBy ?? login
    if (isIntegrated(set)) return this.trainIntegrated(set, actor, by, login, token)
    // Integrated before, not cleanly now (a pull request in it changed and conflicts, say): it waits to be integrated
    // again, not merged a pull request at a time, which would undo what was resolved on its integration branches.
    const integration = set.integration
    if (integration && integration.repos.some((r) => r.pull)) {
      const first = integration.repos.find((r) => r.pull)!.pull!.id
      const why = integration.state === 'running' ? 'being integrated again' : integration.state === 'conflicts' ? 'some of its pull requests conflict in its integration; they’re on the integration card' : `its integration failed (${integration.error ?? 'see the set'}); integrating again`
      if (integration.state === 'failed') this.integrateLater(set.id)
      await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { waiting: [{ prId: first, why: `Change set #${set.number}: ${why}` }] } })
      return
    }
    const waiting: { prId: string; why: string }[] = []
    for (const id of set.prIds) {
      const pull = this.hub.state.pulls.find((p) => p.id === id)
      if (!pull || pull.state === 'merged' || pull.state === 'closed') continue
      const short = `${pull.repo.split('/')[1]}#${pull.number}`
      // Its card was deleted: nobody's work any more, so it isn't merged, and it comes out of the set (finishStuckSets).
      if (pull.cardId && !this.hub.state.cards.some((c) => c.id === pull.cardId)) {
        waiting.push({ prId: id, why: `${short}: its card was deleted, so it comes out of the set` })
        continue
      }
      if (pull.checks.some((c) => c.state === 'failed')) {
        waiting.push({ prId: id, why: `${short}: a check failed` })
        continue
      }
      if (pull.checks.some((c) => c.state !== 'passed')) {
        waiting.push({ prId: id, why: `${short}: checks running` })
        continue
      }
      const github = await this.githubAs(pull.repo, token)
      if (!github) {
        await this.recordMerged(actor, set, pull, by)
        continue
      }
      // A change set lands on the repo's default branch. A pull request stacked on another one's branch waits for that
      // one, then is pointed at the default branch, so nothing merges into a branch that's already gone in.
      const info = await github.pull(pull.repo, pull.number).catch(() => undefined)
      const main = await github.defaultBranch(pull.repo).catch(() => undefined)
      // The branch its note's work goes to (a release candidate) is where it was meant to land: it stays there.
      if (info && main && info.base !== main && info.base !== meantBase(this.hub.state, pull.cardId)) {
        const parent = this.hub.state.pulls.find((p) => sameRepo(p.repo, pull.repo) && p.branch === info.base && p.state !== 'merged' && p.state !== 'closed')
        if (parent) {
          waiting.push({ prId: id, why: `${short}: built on ${pull.repo.split('/')[1]}#${parent.number}, merges after it` })
          continue
        }
        await github.retarget(pull.repo, pull.number, main)
        if (pull.cardId) await this.hub.record({ kind: 'hub' }, { type: 'card.activity', id: pull.cardId, activity: { at: this.now(), by: 'hub', kind: 'said', text: `Pointed ${short} at ${main}: it was opened against ${info.base}.` } })
      }
      // Go modules across the set's repos: it merges after the repo whose module it requires, then is pinned at what that
      // merged as (goPins.ts).
      const pinWait = info ? await this.pinForTrain(set, pull, info.headSha, info.branch).catch((error: Error) => `couldn’t check its Go modules (${error.message.split('\n')[0]})`) : undefined
      if (pinWait) {
        waiting.push({ prId: id, why: `${short}: ${pinWait}` })
        continue
      }
      // Its approving review goes before asking whether it merges: a repo whose rules want one says "blocked" until it
      // has it. The person's was sent when they approved; one a push since made stale is sent again, as them while
      // they're here and as the hub after. One GitHub refused them (their own pull request) the hub sends as itself.
      const current = this.hub.state.pulls.find((p) => p.id === id) ?? pull
      let sent = false
      if (!this.reviewed(current)) {
        const earlier = current.review?.refused && current.review.head === current.head ? current.review : undefined
        if (earlier?.by !== 'hub') {
          const asHub = !token || !!earlier
          const client = asHub ? await this.github.forRepo(pull.repo).catch(() => undefined) : github
          if (client) sent = await this.sendApproval(set, current, asHub ? 'hub' : login, client, earlier)
        }
      }
      let mergeable = await this.checkMergeable(id, token).catch(() => 'unknown' as const)
      // GitHub takes a moment to count a review it was just sent.
      if (mergeable === 'blocked' && sent) {
        await new Promise((done) => setTimeout(done, this.mergeWaitMs))
        mergeable = await this.checkMergeable(id, token).catch(() => 'unknown' as const)
      }
      if (mergeable === 'conflicts') {
        const settled = await this.settleConflicts(pull, token)
        if (settled === 'pushed') {
          waiting.push({ prId: id, why: `${short}: brought up to date, checks running again` })
          continue
        }
        waiting.push({ prId: id, why: `${short}: ${settled}` })
        continue
      }
      if (mergeable === 'blocked') {
        waiting.push({ prId: id, why: this.heldBecause(id, short) })
        continue
      }
      try {
        await this.hub.record(actor, { type: 'pr.update', id, fields: { state: 'approved' } })
        await this.hub.record(actor, { type: 'pr.update', id, fields: { state: 'queued' } })
        const merged = await github.merge(pull.repo, pull.number, this.mergeMethod())
        await this.recordMerged(actor, set, pull, by, merged?.sha)
      } catch (error) {
        const status = (error as GitHubError).status
        await this.hub.record(actor, { type: 'pr.update', id, fields: { state: 'open', ...(status === 405 || status === 409 ? { mergeable: 'conflicts' as const } : {}) } })
        mergeable = status === 405 || status === 409 ? 'conflicts' : mergeable
        waiting.push({ prId: id, why: `${short}: ${mergeable === 'conflicts' ? 'conflicts with what merged before it; settling it next' : `GitHub didn’t merge it (${(error as Error).message})`}` })
      }
    }
    if (waiting.length) {
      await this.hub.record(actor, { type: 'set.update', id: setId, fields: { waiting } })
      return
    }
    await this.hub.record(actor, { type: 'set.update', id: setId, fields: { state: 'merged', waiting: undefined, mergedAt: this.now() } })
    // Merged is as far as the hub takes it: what ships is what GitHub says is deployed.
    await this.settleSets()
  }

  /** A repo's go.mod at a commit, read once (a commit doesn't change); null when it has none. */
  private goMods = new Map<string, GoMod | null>()
  private async goModAt(github: GitHub, repo: string, commit: string) {
    const key = `${repo.toLowerCase()}@${commit}`
    if (!this.goMods.has(key)) {
      const text = await github.fileAt(repo, 'go.mod', commit)
      if (text === undefined) return null
      if (this.goMods.size > 500) this.goMods.clear()
      this.goMods.set(key, text === null ? null : parseGoMod(text))
    }
    return this.goMods.get(key) ?? null
  }

  /**
   * A pull request whose go.mod requires the Go module of another repo with a pull request in the same set: it merges
   * after that one, then its pin (a pseudo-version, the commit a shared tree shipped) is moved to the commit the branch
   * that one merged into is at (the default branch, or a release candidate's), unless that has the same files, so what lands builds against everything merged before it.
   * A module pinned at a tagged version is left as it is. Says why it waits (pinned again: its checks run again), or
   * undefined to go on. Only when the hub has Go.
   */
  protected async pinForTrain(set: ChangeSet, pull: PullRequest, headSha: string, branch: string, among: string[] = set.prIds): Promise<string | undefined> {
    if (!this.merger || !(await this.merger.pinsGo())) return undefined
    const github = await this.github.forRepo(pull.repo).catch(() => undefined)
    if (!github) return undefined
    const mine = await this.goModAt(github, pull.repo, headSha)
    if (!mine?.requires.size) return undefined
    const again: { module: string; rev: string; from: PullRequest; main: string }[] = []
    for (const otherId of among) {
      const other = this.hub.state.pulls.find((p) => p.id === otherId)
      if (!other || sameRepo(other.repo, pull.repo) || other.state === 'closed') continue
      const theirs = await this.github.forRepo(other.repo).catch(() => undefined)
      if (!theirs) continue
      const otherHead = other.head ?? (await theirs.pull(other.repo, other.number)).headSha
      const module = (await this.goModAt(theirs, other.repo, otherHead))?.module
      if (!module || module === mine.module || !mine.requires.has(module)) continue
      const otherShort = `${other.repo.split('/')[1]}#${other.number}`
      if (other.state !== 'merged') return `merges after ${otherShort}, whose Go module it requires`
      // Where it merged: the default branch, or a release candidate's.
      const main = (await theirs.pull(other.repo, other.number)).base
      const pinned = pseudoCommit(mine.requires.get(module)!)
      if (!pinned) continue
      const now = await theirs.headOf(other.repo, main)
      if (!now || now.startsWith(pinned)) continue
      // The commit it's pinned at with the same files as what merged (nothing else came in): nothing to move.
      const pinnedTree = await theirs.get<{ commit: { tree: { sha: string } } }>(`/repos/${other.repo}/commits/${pinned}`).then((c) => c.commit.tree.sha, () => undefined)
      if (pinnedTree && pinnedTree === (await theirs.treeOf(other.repo, now))) continue
      again.push({ module, rev: now, from: other, main })
    }
    if (!again.length) return undefined
    const names = again.map((a) => a.module.split('/').pop()).join(', ')
    const message = [
      `Pin ${names} at what merged`,
      again.map((a) => `${a.module} at ${a.from.repo}'s ${a.main} (${a.rev.slice(0, 12)}): ${a.from.repo.split('/')[1]}#${a.from.number} merged with change set #${set.number}.`).join('\n'),
      'Binders pins a module of another repo in the same change set at what the branch it merged into has, so this repo lands built against everything merged before it.',
    ].join('\n\n')
    const result = await this.merger.repin(pull.repo, branch, { pins: again.map((a) => ({ module: a.module, rev: a.rev })) }, message)
    if (!result.pushed) return undefined
    const short = `${pull.repo.split('/')[1]}#${pull.number}`
    await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable: 'unknown', checks: pull.checks.map((c) => ({ ...c, state: 'queued' as const })) } })
    if (pull.cardId) await this.hub.record({ kind: 'hub' }, { type: 'card.activity', id: pull.cardId, activity: { at: this.now(), by: 'hub', kind: 'said', text: `Pinned ${names} in ${short} at what ${again.map((a) => `${a.from.repo.split('/')[1]}#${a.from.number}`).join(', ')} merged as, so it lands built against everything merged before it. Its checks run again.` } })
    return `pinned ${names} again at what merged; checks running again`
  }

  /**
   * The train of a set integrated cleanly: its integration pull requests merge, a library's repo first, each with the
   * set's pull requests in it merged with it (their cards live). One a pull request changed since is integrated again
   * first; one that conflicts with what its base gained meanwhile is brought up to date as any would be.
   */
  protected async trainIntegrated(set: ChangeSet, actor: Actor, by: string, login: string, token?: string) {
    const repos = isIntegrated(set)!
    const waiting: { prId: string; why: string }[] = []
    const integrationIds = repos.map((r) => r.pull!.id)
    for (const r of repos) {
      const pull = this.hub.state.pulls.find((p) => p.id === r.pull!.id)
      const short = `${r.repo.split('/')[1]}#${r.pull!.number}`
      if (!pull) {
        waiting.push({ prId: r.pull!.id, why: `${short}: the hub has lost its integration pull request; integrate again` })
        continue
      }
      if (pull.state === 'merged') continue
      const github = await this.githubAs(r.repo, token)
      if (!github) {
        await this.mergedThrough(actor, set, r, pull, by)
        continue
      }
      // Moved since it was integrated: integrated again before anything merges.
      let moved = false
      for (const prId of r.merged) {
        const inIt = this.hub.state.pulls.find((p) => p.id === prId)
        if (inIt?.head && r.head && inIt.state === 'open' && !(await github.includes(r.repo, inIt.head, r.head).catch(() => true))) moved = true
      }
      if (moved) {
        waiting.push({ prId: pull.id, why: `${short}: a pull request in it changed after it was integrated; integrating again` })
        this.integrateLater(set.id)
        continue
      }
      if (pull.checks.some((c) => c.state === 'failed')) {
        waiting.push({ prId: pull.id, why: `${short}: a check failed` })
        continue
      }
      if (pull.checks.some((c) => c.state !== 'passed')) {
        waiting.push({ prId: pull.id, why: `${short}: checks running` })
        continue
      }
      const info = await github.pull(r.repo, pull.number).catch(() => undefined)
      const pinWait = info ? await this.pinForTrain(set, pull, info.headSha, info.branch, integrationIds).catch((error: Error) => `couldn’t check its Go modules (${firstLine(error)})`) : undefined
      if (pinWait) {
        waiting.push({ prId: pull.id, why: `${short}: ${pinWait}` })
        continue
      }
      const current = this.hub.state.pulls.find((p) => p.id === pull.id) ?? pull
      let sent = false
      if (!this.reviewed(current)) {
        const earlier = current.review?.refused && current.review.head === current.head ? current.review : undefined
        if (earlier?.by !== 'hub') {
          const asHub = !token || !!earlier
          const client = asHub ? await this.github.forRepo(r.repo).catch(() => undefined) : github
          if (client) sent = await this.sendApproval(set, current, asHub ? 'hub' : login, client, earlier)
        }
      }
      let mergeable = await this.checkMergeable(pull.id, token).catch(() => 'unknown' as const)
      if (mergeable === 'blocked' && sent) {
        await new Promise((done) => setTimeout(done, this.mergeWaitMs))
        mergeable = await this.checkMergeable(pull.id, token).catch(() => 'unknown' as const)
      }
      if (mergeable === 'conflicts') {
        waiting.push({ prId: pull.id, why: `${short}: conflicts with what its base gained; integrating again` })
        this.integrateLater(set.id)
        continue
      }
      if (mergeable === 'blocked') {
        waiting.push({ prId: pull.id, why: this.heldBecause(pull.id, short) })
        continue
      }
      try {
        await this.hub.record(actor, { type: 'pr.update', id: pull.id, fields: { state: 'queued' } })
        const merged = await github.merge(r.repo, pull.number, this.mergeMethod())
        await this.mergedThrough(actor, set, r, pull, by, merged?.sha, github)
      } catch (error) {
        await this.hub.record(actor, { type: 'pr.update', id: pull.id, fields: { state: 'open' } })
        waiting.push({ prId: pull.id, why: `${short}: GitHub didn’t merge it (${firstLine(error)})` })
      }
    }
    if (waiting.length) {
      await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { waiting } })
      return
    }
    await this.hub.record(actor, { type: 'set.update', id: set.id, fields: { state: 'merged', waiting: undefined, mergedAt: this.now() } })
    await this.settleSets()
  }

  /**
   * An integration pull request merged: so are the set's pull requests in it (their cards live), each closed on GitHub
   * with where it went, where GitHub didn't see that itself.
   */
  protected async mergedThrough(actor: Actor, set: ChangeSet, repo: IntegratedRepo, pull: PullRequest, by: string, mergeSha?: string, github?: GitHub) {
    await this.hub.record(actor, { type: 'pr.update', id: pull.id, fields: { state: 'merged', mergeable: undefined, ...(mergeSha ? { mergeSha } : {}) } })
    for (const id of repo.merged) {
      const inIt = this.hub.state.pulls.find((p) => p.id === id)
      if (!inIt || inIt.state === 'merged') continue
      await this.recordMerged(actor, set, inIt, by, mergeSha)
      if (!github) continue
      const info = await github.pull(inIt.repo, inIt.number).catch(() => undefined)
      if (info?.state !== 'open') continue
      await github.createComment(inIt.repo, inIt.number, `Merged through #${pull.number} with change set #${set.number}, which merged the set’s pull requests together.`).catch(() => undefined)
      await github.close(inIt.repo, inIt.number).catch(() => undefined)
    }
  }

  /** A pull request merged: its card is live, and its merge commit is kept for what's deployed to be compared with. */
  protected async recordMerged(actor: Actor, set: ChangeSet, pull: PullRequest, by: string, mergeSha?: string) {
    await this.hub.recordAll(actor, [
      { type: 'pr.update', id: pull.id, fields: { state: 'merged', mergeable: undefined, ...(mergeSha ? { mergeSha } : {}) } },
      ...(!pull.cardId ? [] : allMergedWith(this.hub.state, pull.cardId, pull.id)
        ? [{ type: 'card.update', id: pull.cardId, fields: { stage: 'live', worktree: undefined }, activity: { at: this.now(), by, kind: 'merged', text: `Merged with change set #${set.number}` } } satisfies Change]
        : [{ type: 'card.activity', id: pull.cardId, activity: { at: this.now(), by, kind: 'merged', text: `Merged ${pull.repo.split('/')[1]}#${pull.number} with change set #${set.number}; its other pull requests are still open` } } satisfies Change]),
    ])
  }

  /**
   * A pull request that conflicts: the hub brings the base into its branch, keeping both sides where both only added
   * lines. What's left goes to the agent that made it, once. Says what happened, or 'pushed'.
   */
  protected async settleConflicts(pull: PullRequest, token?: string): Promise<string> {
    const card = pull.cardId ? this.hub.state.cards.find((c) => c.id === pull.cardId) : undefined
    // Already with its agent: nothing more to do until it pushes.
    if (card && (card.stage === 'working' || (card.stage === 'ready' && card.meantFor))) return `with ${this.hub.state.agents.find((a) => a.id === (card.agentId ?? card.meantFor))?.name ?? 'its agent'} to resolve`
    const github = await this.githubAs(pull.repo, token)
    const info = await github?.pull(pull.repo, pull.number).catch(() => undefined)
    if (this.merger && info) {
      try {
        const result = await this.merger.pullBaseInto(pull.repo, info.base, info.branch)
        if (result.pushed) {
          await this.hub.record({ kind: 'hub' }, { type: 'pr.update', id: pull.id, fields: { mergeable: 'unknown', checks: pull.checks.map((c) => ({ ...c, state: 'queued' as const })) } })
          if (card) await this.hub.record({ kind: 'hub' }, { type: 'card.activity', id: card.id, activity: { at: this.now(), by: 'hub', kind: 'said', text: result.kept.length ? `Brought ${info.base} into ${info.branch}. Both sides added lines in ${result.kept.join(', ')}: both are kept.` : `Brought ${info.base} into ${info.branch}.` } })
          return 'pushed'
        }
        if (card) await this.sendBackToResolve('hub', pull.id, `The hub brought ${info.base} in, but ${result.left.join(', ')} ${result.left.length === 1 ? 'has' : 'have'} changes on both sides to the same lines.`)
        return `with its agent to resolve ${result.left.join(', ')}`
      } catch (error) {
        if (card) await this.sendBackToResolve('hub', pull.id).catch(() => undefined)
        return `with its agent to resolve (the hub couldn’t: ${(error as Error).message.split('\n')[0]})`
      }
    }
    if (card) await this.sendBackToResolve('hub', pull.id).catch(() => undefined)
    return 'with its agent to resolve'
  }
}

// Integration's names and words ---------------------------------------------------------------------------------------

/** The branch a change set's pull requests are merged together in: the same in every repo (SetIntegration). */
export const integrationBranch = (set: Pick<ChangeSet, 'id'>) => `binders/integrate/${set.id}`

/** A set's integrated repos, when it's integrated cleanly with a pull request in each: what its train merges. */
export function isIntegrated(set: ChangeSet): IntegratedRepo[] | undefined {
  const i = set.integration
  return i?.state === 'clean' && i.repos.length && i.repos.every((r) => r.pull && !r.error && !r.conflicts.length) ? i.repos : undefined
}

interface IntegrationPlan {
  repo: string
  github: GitHub
  base: string
  baseHead?: string
  goMod?: GoMod
  pulls: { id: string; branch: string }[]
}

const firstLine = (error: unknown) => ((error as Error)?.message ?? String(error)).split('\n')[0].slice(0, 300)

const integrationTitle = (set: ChangeSet) => `Change set #${set.number} “${set.title}”, integrated`

/** What an integration pull request says of itself: what's in it, what was settled, and what's left out. */
function integrationBody(set: ChangeSet, merged: Integrated, pulls: PullRequest[]) {
  const named = (id: string) => {
    const p = pulls.find((x) => x.id === id)
    return p ? `#${p.number} ${p.title}` : id
  }
  return [
    `Binders merges change set #${set.number} “${set.title}” together here before it's approved, so its checks run on the whole set. Approving the set merges this pull request, and with it the pull requests below.`,
    merged.merged.length ? `In it, in order:\n${merged.merged.map((id) => `- ${named(id)}`).join('\n')}` : '',
    merged.settled.length ? `Settled by the hub (both sides only added lines, or a go.mod made again): ${merged.settled.join(', ')}.` : '',
    merged.conflicts.length ? `Left out until they're resolved (they change the same lines as what's in it):\n${merged.conflicts.map((c) => `- ${named(c.prId)}: ${c.files.join(', ')}`).join('\n')}` : '',
  ].filter(Boolean).join('\n\n')
}
