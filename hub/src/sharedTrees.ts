import { createHash } from 'node:crypto'
import type { Card, PullRequest } from '../../shared/work.ts'
import { fromTreeKey, keptLocal, ownedByOne, sharedFileMost, treeKey } from '../../shared/sharedTree.ts'
import { GitHubError, parsePullRef } from './github.ts'
import { Refused, type Hub } from './hub.ts'
import type { KV } from './kv.ts'
import { parseGoMod, siblingsOf, upstreamFirst, type GoMod, type PinAsk } from './goPins.ts'
import type { FileAs } from './merger.ts'

// The hub's half of a shared tree (shared/sharedTree.ts): for each card split into parts that work in one tree of
// files, the commit each repo started from and every file the parts have changed since, with who changed it. It lives
// in the Binder's store (Redis), not the log: it changes with every step an agent takes, and the log is for what
// lasts. What lasts is the pull requests the tree ships as. The machines' copies are the tree too, so a Redis emptied
// before then loses nothing a part's runner can't send again.

/** How long a tree lasts with nothing written to it. */
const keepSeconds = 14 * 24 * 3600
/** The edits kept, for who has been changing what lately. */
const logMost = 300
/** How long a lease lasts after its part's runner was last heard from. */
const leaseMs = 20 * 60_000
/** What counts as someone working in a file now. */
const recentMs = 10 * 60_000
/** How much of the files one answer carries; the rest comes with the next. */
const sentMost = 8_000_000
/** A runner that said it would ship the tree and wasn't heard of again, after which another part's may. */
const shippingMs = 30 * 60_000

interface TreeFile {
  /** Counts up from 1 with each change; 0 is the file as its repo's base commit has it. */
  v: number
  /** Where the change falls among all the tree's changes, for "what's new since". */
  seq: number
  part: string
  agent: string
  at: string
  hash: string
  size: number
  deleted?: boolean
  exec?: boolean
  /**
   * Each part's last version of the file, and the version before its first (0: as the base commit has it): what one
   * commit per part is made of, and what dropping a part takes the file back to.
   */
  byPart?: Record<string, { v: number; firstV: number; deleted?: boolean; exec?: boolean }>
}

/** One commit of a tree's ship plan: a part's, with the files whose newest version, so far, is that part's. */
export interface PlannedCommit {
  part: string
  title: string
  message: string
  files: { path: string; v: number; content?: string; deleted?: boolean; exec?: boolean }[]
}

/** How a tree ships: each repo's commits, one per part in the order the parts finished, on its base commit. */
export type ShipPlan = Record<string, { base: string; commits: PlannedCommit[] }>

/** What the hub asks of GitHub to ship a tree itself, as the binder's App. */
export interface TreeGitHub {
  treeOf(repo: string, commit: string): Promise<string>
  makeTree(repo: string, base: string, entries: { path: string; mode: string; type: 'blob'; content?: string; sha?: null }[]): Promise<string>
  makeCommit(repo: string, message: string, tree: string, parents: string[]): Promise<string>
  /** made: false when the branch is known to be missing, to make it rather than move it. */
  pointBranch(repo: string, branch: string, commit: string, made?: boolean): Promise<void>
  defaultBranch(repo: string): Promise<string>
  pullFor(repo: string, head: string, base: string, title: string, body: string): Promise<{ number: number; url: string }>
  /** A file as a commit has it: its text, null when it isn't there, undefined when GitHub couldn't say. */
  fileAt(repo: string, path: string, commit: string): Promise<string | null | undefined>
  /** The commit a branch is at, undefined when there's no such branch. */
  headOf?(repo: string, branch: string): Promise<string | undefined>
  /** Where a commit has Go modules in folders of the repo, not at its root (each go.mod's path). */
  goModPaths?(repo: string, commit: string): Promise<string[]>
}

/** Who ships a binder's trees: the hub, as its GitHub App, or the runner of the person whose session did the work. */
export type ShipAs = 'hub' | 'owner'

interface Tree {
  parent: string
  /** Each repo's commit the tree is laid over, by owner/name in lower case: the first part to start says it. */
  bases: Record<string, string>
  seq: number
  files: Record<string, TreeFile>
  /** Files one part changes for all (ownedByOne): who has each. */
  owners: Record<string, string>
  leases: Record<string, { part: string; agent: string; until: number }>
  log: { seq: number; key: string; part: string; agent: string; at: string; deleted?: boolean }[]
  /** The part whose runner is committing the tree and opening its pull requests. */
  shipper?: { part: string; agent: string; at: string }
  /** When it was shipped: its pull requests have it now. */
  shipped?: string
}

/** A file as a runner sends it: what it is now, and the version it was changed from. */
export interface TreeChange {
  repo: string
  path: string
  base_v: number
  content?: string
  deleted?: boolean
  exec?: boolean
}

interface PullLinker {
  linkPull(repo: string, number: number, link: { cardId?: string; agentId?: string }): Promise<PullRequest>
}

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')

interface TreeOptions {
  shipAs?: (binderId: string) => ShipAs
  github?: (repo: string) => Promise<TreeGitHub | undefined>
  repoName?: (repo: string) => string
  /**
   * A repo's go.mod and go.sum with modules of the tree's other repos pinned (goPins.ts), for its files at its base
   * with the tree's changes: there when the hub has Go.
   */
  pins?: (repo: string, commit: string, files: FileAs[], ask: PinAsk) => Promise<{ goMod: string | null; goSum: string | null; pinned: Record<string, string>; vendor?: FileAs[] }>
}

/** A module's short name, as people say it: the last part of its path. */
const moduleName = (path: string) => path.split('/').filter((p) => !/^v\d+$/.test(p)).pop() ?? path

export class SharedTrees {
  private trees = new Map<string, Tree>()
  private contents = new Map<string, string | null>()
  private turns = new Map<string, Promise<unknown>>()
  private hub: Hub
  private kv: KV
  private pulls: PullLinker
  private options: TreeOptions

  constructor(hub: Hub, kv: KV, pulls: PullLinker, options: TreeOptions = {}) {
    this.hub = hub
    this.kv = kv
    this.pulls = pulls
    this.options = options
  }

  /** How long the hub waits to ask GitHub for a go.mod again (shorter in tests). */
  goModRetryMs = 2000

  /** Whether the hub pins Go modules across a tree's repos when it ships it. */
  get pinsGo() {
    return !!this.options.pins
  }

  /** Who ships this binder's trees: the hub only when it's said so and can reach GitHub. */
  shipAsFor(binderId: string): ShipAs {
    return this.options.github && this.options.shipAs?.(binderId) === 'hub' ? 'hub' : 'owner'
  }

  /** A part's own copy of a file, at its last version of it. */
  private partKey(parentId: string, partId: string, key: string) {
    return `tree:${parentId}:part:${hashOf(`${partId}\n${key}`).slice(0, 32)}`
  }

  /** A file as it was before a part first changed it. */
  private beforeKey(parentId: string, partId: string, key: string) {
    return `tree:${parentId}:before:${hashOf(`${partId}\n${key}`).slice(0, 32)}`
  }

  /**
   * The Go modules in folders of a repo (not its root's) as a tree ends: where its base has them (GitHub's listing) and
   * where the tree adds one, each go.mod as the tree leaves it. None when GitHub can't list them.
   */
  private async nestedGoMods(github: TreeGitHub, repo: string, base: string, finals: Map<string, FileAs>): Promise<GoMod[]> {
    const paths = new Set((await github.goModPaths?.(repo, base).catch(() => [])) ?? [])
    for (const [path, f] of finals) {
      if (!path.endsWith('/go.mod') || /(^|\/)(vendor|testdata)\//.test(path)) continue
      if (f.deleted) paths.delete(path)
      else paths.add(path)
    }
    const mods: GoMod[] = []
    for (const path of paths) {
      const f = finals.get(path)
      const text = f ? (f.content ?? '') : await github.fileAt(repo, path, base).catch(() => undefined)
      if (text) mods.push(parseGoMod(text))
    }
    return mods
  }

  private async keptText(at: string): Promise<string | null | undefined> {
    const kept = await this.kv.get(at)
    return kept === undefined ? undefined : JSON.parse(kept) as string | null
  }

  /**
   * A part this agent holds, and the card it's a part of. A finished part still is its agent's: its runner sends what
   * came after the agent's last step, and ships the tree.
   */
  private part(agentId: string, partId: string, finished = false) {
    const card = this.hub.state.cards.find((c) => c.id === partId)
    if (!card) throw new Refused(`No card ${partId}.`)
    if (card.agentId !== agentId) throw new Refused('Take the card first with claim_task: it isn’t yours.')
    const parent = card.parent ? this.hub.state.cards.find((c) => c.id === card.parent) : undefined
    if (!parent?.sharedTree) throw new Refused('That card isn’t a part of a shared tree.')
    if (!finished && card.stage !== 'working' && card.stage !== 'blocked' && card.stage !== 'live') throw new Refused(`That part is ${card.stage}: a tree is synced only while its part is worked on.`)
    return { card, parent }
  }

  /** One change to a tree at a time: each reads what the last one left. */
  private inTurn<T>(parentId: string, work: () => Promise<T>): Promise<T> {
    const turn = (this.turns.get(parentId) ?? Promise.resolve()).then(work)
    this.turns.set(parentId, turn.catch(() => undefined))
    return turn
  }

  private async load(parentId: string): Promise<Tree> {
    const known = this.trees.get(parentId)
    if (known) return known
    const kept = await this.kv.get(`tree:${parentId}`)
    const tree: Tree = kept ? JSON.parse(kept) as Tree : { parent: parentId, bases: {}, seq: 0, files: {}, owners: {}, leases: {}, log: [] }
    this.trees.set(parentId, tree)
    return tree
  }

  private save(tree: Tree) {
    return this.kv.set(`tree:${tree.parent}`, JSON.stringify(tree), keepSeconds)
  }

  private contentKey(parentId: string, key: string) {
    return `tree:${parentId}:file:${hashOf(key).slice(0, 32)}`
  }

  private async contentOf(parentId: string, key: string) {
    const at = this.contentKey(parentId, key)
    if (this.contents.has(at)) return this.contents.get(at) ?? undefined
    const kept = await this.kv.get(at)
    const content = kept === undefined ? undefined : JSON.parse(kept) as string | null
    this.contents.set(at, content ?? null)
    return content ?? undefined
  }

  /**
   * The repos a binder's trees may hold (owner/name, lower case): its own repo and the ones it lists; undefined when it
   * lists none, for any. A machine offers every clone in its workspace, a personal project among them, which the binder's
   * GitHub App can't reach: such a repo is never joined, laid out or shipped.
   */
  private reposOf(binderId: string): Set<string> | undefined {
    const binder = this.hub.state.binders.find((b) => b.id === binderId) as { repo?: string; repos?: string[] } | undefined
    const listed = [binder?.repo, ...(binder?.repos ?? [])].filter((r): r is string => !!r).map((r) => r.toLowerCase())
    return listed.length ? new Set(listed) : undefined
  }

  private name(agentId: string) {
    if (agentId === 'hub') return 'the hub'
    return this.hub.state.agents.find((a) => a.id === agentId)?.name ?? agentId
  }

  private title(partId: string) {
    if (partId === 'hub') return 'the hub'
    return this.hub.state.cards.find((c) => c.id === partId)?.title ?? partId
  }

  /** Who else has been changing which files lately, who has the files one part changes for all, and the leases. */
  private around(tree: Tree, partId: string) {
    const now = Date.now()
    const latest = new Map<string, Tree['log'][number]>()
    for (const edit of tree.log) if (edit.part !== partId && now - Date.parse(edit.at) < recentMs) latest.set(edit.key, edit)
    return {
      presence: [...latest.values()].map((e) => ({ ...fromTreeKey(e.key), by: this.name(e.agent), part: this.title(e.part), at: e.at, ...(e.deleted ? { deleted: true } : {}) })),
      owners: Object.entries(tree.owners).map(([key, part]) => ({ ...fromTreeKey(key), part: this.title(part), mine: part === partId })),
      leases: Object.entries(tree.leases).filter(([, l]) => l.until > now).map(([name, l]) => ({ name, part: this.title(l.part), by: this.name(l.agent), mine: l.part === partId, until: new Date(l.until).toISOString() })),
      parts: this.hub.state.cards.filter((c) => c.parent === tree.parent).map((c) => ({ id: c.id, title: c.title, stage: c.stage, holder: c.agentId ? this.name(c.agentId) : undefined, mine: c.id === partId })),
    }
  }

  /** A file as an answer carries it. */
  private async sent(tree: Tree, key: string, file: TreeFile) {
    return {
      ...fromTreeKey(key),
      v: file.v,
      ...(file.deleted ? { deleted: true } : { content: (await this.contentOf(tree.parent, key)) ?? '' }),
      ...(file.exec ? { exec: true } : {}),
      by: this.name(file.agent),
      part: this.title(file.part),
      at: file.at,
    }
  }

  /**
   * A part's runner starting: the commit each repo starts from (the first part to say one sets it for all) and the tree
   * as it stands, to lay over those commits.
   */
  async join(agentId: string, partId: string, bases: Record<string, string>) {
    const { parent } = this.part(agentId, partId)
    return this.inTurn(parent.id, async () => {
      const tree = await this.load(parent.id)
      if (tree.shipped) throw new Refused('This tree was shipped: its pull requests have it now.')
      const allowed = this.reposOf(parent.binderId)
      let changed = false
      for (const [repo, commit] of Object.entries(bases)) {
        const name = repo.toLowerCase()
        if (!/^[\w.-]+\/[\w.-]+$/.test(name) || !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit) || tree.bases[name]) continue
        if (allowed && !allowed.has(name)) continue
        tree.bases[name] = commit
        changed = true
      }
      if (changed) await this.save(tree)
      // A repo that isn't the binder's, which a tree made before took in, isn't laid out.
      const ours = Object.fromEntries(Object.entries(tree.bases).filter(([repo]) => !allowed || allowed.has(repo)))
      const files = []
      for (const [key, file] of Object.entries(tree.files)) if (ours[fromTreeKey(key).repo]) files.push(await this.sent(tree, key, file))
      return { bases: ours, seq: tree.seq, files, ...this.around(tree, partId) }
    })
  }

  /**
   * A part's changes in, and the others' out. A change made from the version the tree has is taken; one made from an
   * older version is sent back with the tree's, for its runner to merge and send again. What the others changed since
   * `since` comes back, up to what one answer carries (`more` says there's more).
   */
  async sync(agentId: string, partId: string, since: number, changes: TreeChange[]) {
    const { parent } = this.part(agentId, partId)
    return this.inTurn(parent.id, async () => {
      const tree = await this.load(parent.id)
      if (tree.shipped) throw new Refused('This tree was shipped: its pull requests have it now.')
      const now = Date.now()
      const at = new Date(now).toISOString()
      const accepted: { repo: string; path: string; v: number }[] = []
      const rejected: Record<string, unknown>[] = []
      let dirty = false
      for (const change of changes) {
        const repo = change.repo.toLowerCase()
        const path = change.path
        const key = treeKey(repo, path)
        const current = tree.files[key]
        const v = current?.v ?? 0
        // What the tree has now, for a runner to merge with or go back to.
        const theirs = async () => (current ? await this.sent(tree, key, current) : { repo, path, v: 0, base: true })
        if (!tree.bases[repo]) { rejected.push({ repo, path, why: 'Its repo isn’t in this tree: join it first.' }); continue }
        if (!path || path.startsWith('/') || path.split('/').some((p) => p === '..' || p === '') || keptLocal(path)) { rejected.push({ repo, path, why: 'That file stays on its machine.' }); continue }
        if (!change.deleted && (change.content ?? '').length > sharedFileMost) { rejected.push({ repo, path, why: 'Too big to share: it stays on its machine.' }); continue }
        const owner = tree.owners[key]
        if (ownedByOne(path) && owner && owner !== partId) {
          rejected.push({ ...(await theirs()), why: `${path} is changed by part “${this.title(owner)}” for the whole tree.`, owner: this.title(owner) })
          continue
        }
        if (change.base_v !== v) {
          rejected.push({ ...(await theirs()), why: 'Changed by another part since.', conflict: true })
          continue
        }
        const content = change.deleted ? undefined : change.content ?? ''
        const hash = content === undefined ? '' : hashOf(content)
        if (current && current.hash === hash && !!current.deleted === !!change.deleted && !!current.exec === !!change.exec) {
          accepted.push({ repo, path, v })
          continue
        }
        // The file as it was before this part first changed it, kept for taking the part out again.
        const mine = current?.byPart?.[partId]
        if (!mine && v > 0) await this.kv.set(this.beforeKey(tree.parent, partId, key), JSON.stringify(current?.deleted ? null : (await this.contentOf(tree.parent, key)) ?? null), keepSeconds)
        tree.seq += 1
        const byPart = { ...(current?.byPart ?? {}), [partId]: { v: v + 1, firstV: mine?.firstV ?? v, ...(change.deleted ? { deleted: true } : {}), ...(change.exec ? { exec: true } : {}) } }
        tree.files[key] = { v: v + 1, seq: tree.seq, part: partId, agent: agentId, at, hash, size: content?.length ?? 0, ...(change.deleted ? { deleted: true } : {}), ...(change.exec ? { exec: true } : {}), byPart }
        if (ownedByOne(path) && !owner) tree.owners[key] = partId
        await this.kv.set(this.partKey(tree.parent, partId, key), JSON.stringify(content ?? null), keepSeconds)
        const at2 = this.contentKey(tree.parent, key)
        this.contents.set(at2, content ?? null)
        await this.kv.set(at2, JSON.stringify(content ?? null), keepSeconds)
        tree.log.push({ seq: tree.seq, key, part: partId, agent: agentId, at, ...(change.deleted ? { deleted: true } : {}) })
        accepted.push({ repo, path, v: v + 1 })
        dirty = true
      }
      if (tree.log.length > logMost) tree.log = tree.log.slice(-logMost)
      // A part's leases last while its runner is heard from.
      for (const lease of Object.values(tree.leases)) {
        if (lease.part === partId && lease.until - now < leaseMs - 60_000) {
          lease.until = now + leaseMs
          dirty = true
        }
      }
      if (dirty) await this.save(tree)
      const theirs = Object.entries(tree.files).filter(([, f]) => f.seq > since && f.part !== partId).sort((a, b) => a[1].seq - b[1].seq)
      const out = []
      let size = 0
      let upTo = tree.seq
      for (const [key, file] of theirs) {
        if (out.length && size + file.size > sentMost) {
          upTo = file.seq - 1
          break
        }
        size += file.size
        out.push(await this.sent(tree, key, file))
      }
      return { seq: upTo, ...(upTo < tree.seq ? { more: true } : {}), accepted, rejected, changes: out, ...this.around(tree, partId) }
    })
  }

  /** Something only one agent should use at a time (a port, a test database), taken or given back. */
  async lease(agentId: string, partId: string, name: string, free = false) {
    const { parent } = this.part(agentId, partId)
    const what = name.trim().slice(0, 100)
    if (!what) throw new Refused('Name what you’re taking: a port, a database, anything one agent should use at a time.')
    return this.inTurn(parent.id, async () => {
      const tree = await this.load(parent.id)
      const held = tree.leases[what]
      const now = Date.now()
      if (free) {
        if (held?.part === partId) {
          delete tree.leases[what]
          await this.save(tree)
        }
        return `${what} is free.`
      }
      if (held && held.until > now && held.part !== partId) throw new Refused(`${this.name(held.agent)} has ${what}, for part “${this.title(held.part)}”. Use another, or ask them with message_agent.`)
      tree.leases[what] = { part: partId, agent: agentId, until: now + leaseMs }
      await this.save(tree)
      return `${what} is yours until your part is done, or 20 minutes after your runner was last heard from.`
    })
  }

  /** When a part was finished: its last completed line, or when its card last changed. */
  private finishedAt(part: Card) {
    const done = [...part.activity].reverse().find((a) => a.kind === 'completed')
    return Date.parse(done?.at ?? part.updatedAt) || 0
  }

  private summaryOf(part: Card) {
    return [...part.activity].reverse().find((a) => a.kind === 'completed')?.text
  }

  /**
   * How a tree ships (ShipPlan): one commit per part, in the order the parts finished, each holding the files whose
   * newest version so far is that part's; the last commit brings every file to what the tree has now, so the branch ends
   * where the tree is, whatever a dropped part or the hub changed.
   */
  async plan(parentId: string): Promise<ShipPlan> {
    const tree = await this.load(parentId)
    const parent = this.hub.state.cards.find((c) => c.id === parentId)
    const parts = this.hub.state.cards.filter((c) => c.parent === parentId).sort((a, b) => this.finishedAt(a) - this.finishedAt(b))
    const plan: ShipPlan = {}
    // Only the binder's repos ship: what a tree holds in another (a clone that isn't the team's) is left out.
    const allowed = parent ? this.reposOf(parent.binderId) : undefined
    for (const [repo, base] of Object.entries(tree.bases)) if (!allowed || allowed.has(repo)) plan[repo] = { base, commits: [] }
    const committed = new Map<string, number>()
    for (const [index, part] of parts.entries()) {
      const last = index === parts.length - 1
      const byRepo = new Map<string, PlannedCommit['files']>()
      for (const [key, file] of Object.entries(tree.files)) {
        const { repo, path } = fromTreeKey(key)
        const mine = file.byPart?.[part.id]
        let entry: PlannedCommit['files'][number] | undefined
        if (last) {
          if (committed.get(key) === file.v) continue
          entry = { path, v: file.v, ...(file.deleted ? { deleted: true } : { content: (await this.contentOf(parentId, key)) ?? '' }), ...(file.exec ? { exec: true } : {}) }
        } else if (mine && mine.v > (committed.get(key) ?? 0)) {
          const text = mine.deleted ? null : await this.keptText(this.partKey(parentId, part.id, key))
          entry = { path, v: mine.v, ...(mine.deleted || text === null ? { deleted: true } : { content: text ?? '' }), ...(mine.exec ? { exec: true } : {}) }
        }
        if (!entry) continue
        committed.set(key, entry.v)
        byRepo.set(repo, [...(byRepo.get(repo) ?? []), entry])
      }
      const summary = this.summaryOf(part)
      const message = [part.title, summary, `Part ${index + 1} of ${parts.length} of “${parent?.title ?? parentId}”, shipped from Binders.`].filter(Boolean).join('\n\n')
      for (const [repo, files] of byRepo) plan[repo]?.commits.push({ part: part.id, title: part.title, message, files })
    }
    return plan
  }

  /** What every part did, for the pull request. */
  private partsSaid(parentId: string) {
    return this.hub.state.cards.filter((c) => c.parent === parentId).map((p) => ({ id: p.id, title: p.title, by: p.agentId ? this.name(p.agentId) : undefined, summary: this.summaryOf(p) }))
  }

  /**
   * A part finished: its leases go, and if every part is done, the tree ships, unless it's shipping already. The hub
   * ships it itself when the binder says so (as its GitHub App); otherwise this part's runner does, as its person, with
   * the plan of one commit per part.
   */
  async finish(agentId: string, partId: string) {
    const { card, parent } = this.part(agentId, partId, true)
    if (card.stage !== 'live') throw new Refused('Finish the part first: complete_task with a summary, and no pull request.')
    let byHub = false
    const answer = await this.inTurn(parent.id, async () => {
      const tree = await this.load(parent.id)
      for (const [name, lease] of Object.entries(tree.leases)) if (lease.part === partId) delete tree.leases[name]
      const parts = this.hub.state.cards.filter((c) => c.parent === parent.id)
      const left = parts.filter((p) => p.stage !== 'live')
      const at = new Date().toISOString()
      let said: Record<string, unknown>
      if (left.length) said = { ship: false, waiting_for: left.map((p) => p.title) }
      else if (tree.shipped) said = { ship: false, shipped: tree.shipped }
      else if (tree.shipper && tree.shipper.part !== partId && Date.now() - Date.parse(tree.shipper.at) < shippingMs) said = { ship: false, shipping: tree.shipper.agent === 'hub' ? 'the hub' : this.name(tree.shipper.agent) }
      else if (this.shipAsFor(parent.binderId) === 'hub') {
        tree.shipper = { part: 'hub', agent: 'hub', at }
        said = { ship: false, shipping: 'the hub' }
        byHub = true
      } else {
        tree.shipper = { part: partId, agent: agentId, at }
        said = { ship: true, parent: { id: parent.id, title: parent.title, brief: parent.brief, done_when: parent.doneWhen, ...(parent.base ? { base: parent.base } : {}) }, bases: tree.bases, parts: this.partsSaid(parent.id) }
      }
      await this.save(tree)
      return said
    })
    if (answer.ship) answer.plan = await this.plan(parent.id)
    if (byHub) void this.shipByHub(parent.id)
    return answer
  }

  /**
   * A tree whose parts are all done shipped again (it couldn't be the first time, or a part was dropped): by the hub,
   * or for the binder's runners, by asking one that worked a part (its parent card says so: wait_for_work's ship).
   */
  async shipAgain(login: string, parentId: string) {
    const parent = this.hub.state.cards.find((c) => c.id === parentId)
    if (!parent?.sharedTree) throw new Refused('That card isn’t a shared tree.')
    const parts = this.hub.state.cards.filter((c) => c.parent === parentId)
    const left = parts.filter((p) => p.stage !== 'live')
    if (!parts.length) throw new Refused('It has no parts left to ship.')
    if (left.length) throw new Refused(`Its parts aren’t all done: ${left.map((p) => `“${p.title}”`).join(', ')}.`)
    const at = new Date().toISOString()
    const mode = this.shipAsFor(parent.binderId)
    await this.inTurn(parentId, async () => {
      const tree = await this.load(parentId)
      if (tree.shipped) throw new Refused('Its tree was shipped: its pull requests have it.')
      tree.shipper = mode === 'hub' ? { part: 'hub', agent: 'hub', at } : undefined
      await this.save(tree)
    })
    if (mode === 'hub') {
      void this.shipByHub(parentId)
      return { shipping: 'the hub' }
    }
    await this.hub.record({ kind: 'user', login }, { type: 'card.update', id: parentId, fields: { shipWanted: { at, by: login } }, activity: { at, by: login, kind: 'said', text: 'Asked for its tree to be shipped again, by the runner of an agent that worked one of its parts.' } })
    return { shipping: 'a runner of one of its parts' }
  }

  /**
   * A runner taking a tree to ship again (wait_for_work's ship): the part of its agent's it ships as, the card, and the
   * plan, as finish gives the last part's runner.
   */
  async shipFor(agentId: string, parentId: string) {
    const parent = this.hub.state.cards.find((c) => c.id === parentId)
    if (!parent?.sharedTree || !parent.shipWanted) throw new Refused('That tree isn’t waiting to be shipped.')
    const part = this.hub.state.cards.filter((c) => c.parent === parentId && c.agentId === agentId).sort((a, b) => this.finishedAt(b) - this.finishedAt(a))[0]
    if (!part) throw new Refused('None of its parts was worked by this agent.')
    const answer = await this.inTurn(parentId, async () => {
      const tree = await this.load(parentId)
      if (tree.shipped) throw new Refused('Its tree was shipped: its pull requests have it.')
      if (tree.shipper && tree.shipper.agent !== agentId && Date.now() - Date.parse(tree.shipper.at) < shippingMs) throw new Refused(`${tree.shipper.agent === 'hub' ? 'The hub' : this.name(tree.shipper.agent)} is shipping it.`)
      tree.shipper = { part: part.id, agent: agentId, at: new Date().toISOString() }
      await this.save(tree)
      return { ship: true, part: part.id, parent: { id: parent.id, title: parent.title, brief: parent.brief, done_when: parent.doneWhen, ...(parent.base ? { base: parent.base } : {}) }, bases: tree.bases, parts: this.partsSaid(parentId) }
    })
    return { ...answer, plan: await this.plan(parentId) }
  }

  /**
   * A shipped tree opened again, for parts to work in it once more (its pull requests' checks failed), and for each repo
   * given (owner/name), the part to send back: the one that last changed most of its files there (the later to finish of
   * two), else the last to finish. Undefined when the hub no longer has the tree (14 days with nothing written), or it has no parts. When the
   * parts are done again it ships as before, to the same branches and pull requests.
   */
  async reopen(parentId: string, repos: string[]): Promise<Map<string, string> | undefined> {
    const parts = this.hub.state.cards.filter((c) => c.parent === parentId).sort((a, b) => this.finishedAt(b) - this.finishedAt(a))
    if (!parts.length) return undefined
    return this.inTurn(parentId, async () => {
      const tree = await this.load(parentId)
      if (!Object.keys(tree.bases).length) return undefined
      const counts = new Map<string, Map<string, number>>()
      for (const [key, file] of Object.entries(tree.files)) {
        if (!parts.some((p) => p.id === file.part)) continue
        const { repo } = fromTreeKey(key)
        const byPart = counts.get(repo) ?? new Map<string, number>()
        byPart.set(file.part, (byPart.get(file.part) ?? 0) + 1)
        counts.set(repo, byPart)
      }
      const chosen = new Map<string, string>()
      const order = (id: string) => parts.findIndex((p) => p.id === id)
      for (const repo of repos) chosen.set(repo, [...(counts.get(repo.toLowerCase()) ?? [])].sort((a, b) => b[1] - a[1] || order(a[0]) - order(b[0]))[0]?.[0] ?? parts[0].id)
      tree.shipped = undefined
      tree.shipper = undefined
      // Every part was done, so who had a manifest for the tree no longer holds: the part sent back may need to change
      // one (a go.mod pinning a sibling's commit) that another part had.
      tree.owners = {}
      await this.save(tree)
      return chosen
    })
  }

  /** The hub ships a tree itself, as the binder's GitHub App: each repo's commits on its base, its branch, its pull request. */
  async shipByHub(parentId: string) {
    const parent = this.hub.state.cards.find((c) => c.id === parentId)
    if (!parent) return
    try {
      const plan = await this.plan(parentId)
      // What the tree holds in repos that aren't the binder's, which the plan leaves out: said on the card.
      const allowed = this.reposOf(parent.binderId)
      const held = await this.inTurn(parentId, () => this.load(parentId))
      const leftOut = allowed ? [...new Set(Object.keys(held.files).map((key) => fromTreeKey(key).repo))].filter((repo) => !allowed.has(repo)).sort() : []
      const pulls: string[] = []
      const body = [parent.brief, '### Parts', ...this.partsSaid(parentId).map((p) => `- **${p.title}**${p.by ? ` (${p.by})` : ''}${p.summary ? `: ${p.summary.split('\n')[0].slice(0, 300)}` : ''}`), '', 'Shipped from a Binders shared tree, one commit per part.'].filter((l) => l !== undefined).join('\n')
      // Go modules across the tree's repos (goPins.ts): each repo's go.mod as the tree ends, so the repos whose modules
      // others require ship first, and the others pin those at the commits they ship as.
      const lastFiles = (commits: PlannedCommit[]) => {
        const last = new Map<string, PlannedCommit['files'][number]>()
        for (const commit of commits) for (const f of commit.files) last.set(f.path, f)
        return last
      }
      const goMods = new Map<string, GoMod>()
      // And the modules in folders of each repo (a tool's), which order the repos and are pinned with the root's.
      const nestedOf = new Map<string, GoMod[]>()
      const pinNotes: string[] = []
      if (this.options.pins) {
        for (const [lower, { base, commits }] of Object.entries(plan)) {
          if (!commits.length) continue
          const repo = this.options.repoName?.(lower) ?? lower
          const mine = lastFiles(commits).get('go.mod')
          // A go.mod GitHub fails to give (a 5xx) is asked for once more, and said on the card if it still can't: a
          // repo whose go.mod went unread is neither ordered nor pinned.
          const read = async () => (await this.options.github?.(repo))?.fileAt(repo, 'go.mod', base)
          let text: string | null | undefined
          if (mine) text = mine.deleted ? null : mine.content ?? ''
          else {
            try {
              text = await read()
            } catch {
              await new Promise((done) => setTimeout(done, this.goModRetryMs))
              try {
                text = await read()
              } catch (error) {
                const status = (error as GitHubError).status
                pinNotes.push(`${repo}’s go.mod couldn’t be read from GitHub${status ? ` (GitHub answered ${status})` : ''}, so its Go modules weren’t pinned: ship it again from the card.`)
              }
            }
          }
          if (text) goMods.set(lower, parseGoMod(text))
          const github = await this.options.github?.(repo)
          if (github) nestedOf.set(lower, await this.nestedGoMods(github, repo, base, lastFiles(commits)))
        }
      }
      // What a repo requires, for the order: its root's and its folders' modules' requirements together.
      const requiresOf = (lower: string): GoMod | undefined => {
        const all = [goMods.get(lower), ...(nestedOf.get(lower) ?? [])].filter((m): m is GoMod => !!m)
        if (!all.length) return undefined
        return { module: goMods.get(lower)?.module ?? '', requires: new Map(all.flatMap((m) => [...m.requires])) }
      }
      const modules = new Map<string, string>()
      for (const [lower, goMod] of goMods) if (goMod.module) modules.set(goMod.module, lower)
      const shippedAs = new Map<string, string>()
      for (const { repo: lower, base, commits } of upstreamFirst(Object.entries(plan).map(([repo, p]) => ({ repo, goMod: requiresOf(repo), ...p })))) {
        if (!commits.length) continue
        const repo = this.options.repoName?.(lower) ?? lower
        const github = await this.options.github?.(repo)
        if (!github) throw new Error(`the hub can’t reach ${repo} on GitHub`)
        try {
          // This repo's go.mod requires modules the tree's other repos just shipped: pinned at those commits, in a
          // commit of the hub's on top of the parts'. Worked out once, from the files as they end.
          // And a module in a folder of it (a tool's, say) that requires one: pinned with the root's, in the same commit.
          const finals = lastFiles(commits)
          const wanted = siblingsOf(requiresOf(lower), modules).filter((m) => shippedAs.has(m))
          let pinCommit: { entries: Parameters<TreeGitHub['makeTree']>[2]; message: string } | undefined
          if (wanted.length && this.options.pins) {
            const names = wanted.map(moduleName).join(', ')
            try {
              const made = await this.options.pins(repo, base, [...finals.values()], { pins: wanted.map((module) => ({ module, rev: shippedAs.get(module)! })) })
              const was = async (path: string) => {
                const f = finals.get(path)
                return f ? (f.deleted ? null : f.content ?? '') : await github.fileAt(repo, path, base)
              }
              const entries: Parameters<TreeGitHub['makeTree']>[2] = []
              if (made.goMod !== null && made.goMod !== (await was('go.mod'))) entries.push({ path: 'go.mod', mode: '100644', type: 'blob', content: made.goMod })
              if (made.goSum !== null && made.goSum !== (await was('go.sum'))) entries.push({ path: 'go.sum', mode: '100644', type: 'blob', content: made.goSum })
              // A folder's module, and a module that vendors: what Go changed there, in the same commit.
              for (const f of made.vendor ?? []) entries.push(f.deleted ? { path: f.path, mode: '100644', type: 'blob', sha: null } : { path: f.path, mode: '100644', type: 'blob', content: f.content ?? '' })
              if (entries.length) {
                pinCommit = {
                  entries,
                  message: [
                    `Pin ${names} at this change's own commits`,
                    wanted.map((m) => `${m} ${made.pinned[m] ?? shippedAs.get(m)}: the commit ${this.options.repoName?.(modules.get(m)!) ?? modules.get(m)} ships as in “${parent.title}”.`).join('\n'),
                    'Binders pins a module of another repo in the same change at the commit it shipped there, so this repo is built and checked against it, and pins it again at what that repo merged as when the change set merges.',
                  ].join('\n\n'),
                }
              }
              pinNotes.push(`${repo} has ${names} pinned at the tree’s ${wanted.length === 1 ? 'commit' : 'commits'}.`)
            } catch (error) {
              pinNotes.push(`${repo}’s go.mod couldn’t be pinned at the tree’s ${names}: ${(error as Error).message.replace(/[.\s]+$/, '').slice(0, 300)}.`)
            }
          }
          const baseTree = await github.treeOf(repo, base)
          // GitHub won't delete a path its tree hasn't got (GitRPC::BadObjectState), and a file a part made and took out
          // again (a scratch test, a cache) was never there: such a delete is left out. A path is there when an earlier
          // commit here wrote it, or the base has it; when GitHub can't say, the delete is kept.
          const entriesOf = async (files: PlannedCommit['files'], there: Map<string, boolean>) => {
            const entries: Parameters<TreeGitHub['makeTree']>[2] = []
            for (const f of files) {
              if (f.deleted) {
                if (!there.has(f.path)) there.set(f.path, (await github.fileAt(repo, f.path, base)) !== null)
                if (!there.get(f.path)) continue
                there.set(f.path, false)
                entries.push({ path: f.path, mode: '100644', type: 'blob', sha: null })
              } else {
                there.set(f.path, true)
                entries.push({ path: f.path, mode: f.exec ? '100755' : '100644', type: 'blob', content: f.content ?? '' })
              }
            }
            return entries
          }
          let head = base
          let tree = baseTree
          // The pins go on top of the parts' work, however that was made (one commit per part, or one in all).
          const pinOnTop = async () => {
            if (!pinCommit) return
            tree = await github.makeTree(repo, tree, pinCommit.entries)
            head = await github.makeCommit(repo, pinCommit.message, tree, [head])
          }
          // Push protection reads every file GitHub is handed and every commit pushed, so a secret one part wrote and a
          // later part took out (a fake token in a test) still refuses that part's tree or commit. The repo then ships as
          // one commit of each file as it ends, made from the base: what's read is what lands. A secret still in it is
          // refused again, and said.
          // GitHub failing on its side while the per-part history is made (a 5xx) gets the same: one commit to try.
          const refused = (error: unknown) => commits.length > 1 && (/secret detected/i.test((error as Error).message) || ((error as GitHubError).status ?? 0) >= 500)
          let squashed = false
          const squash = async () => {
            squashed = true
            const last = new Map<string, PlannedCommit['files'][number]>()
            for (const commit of commits) for (const f of commit.files) last.set(f.path, f)
            const entries = await entriesOf([...last.values()], new Map())
            tree = entries.length ? await github.makeTree(repo, baseTree, entries) : baseTree
            head = tree === baseTree ? base : await github.makeCommit(repo, `${parent.title}\n\nShipped from a Binders shared tree of ${this.hub.state.cards.filter((c) => c.parent === parent.id).length} parts, as one commit: GitHub's push protection refused a part's work that held a secret a later part took out.`, tree, [base])
            await pinOnTop()
          }
          try {
            const there = new Map<string, boolean>()
            for (const commit of commits) {
              const entries = await entriesOf(commit.files, there)
              if (!entries.length) continue
              tree = await github.makeTree(repo, tree, entries)
              head = await github.makeCommit(repo, commit.message, tree, [head])
            }
            await pinOnTop()
          } catch (error) {
            if (!refused(error)) throw error
            await squash()
          }
          if (head === base) continue
          const branch = `binders/${parent.id}`
          // Shipped again (a part sent back), a repo whose files come out as its branch has them keeps its commits: a
          // sibling that pinned one (a Go module at a commit) still finds it, and its checks aren't run again for nothing.
          const now = await github.headOf?.(repo, branch)
          let at = now
          if (!now || (await github.treeOf(repo, now)) !== tree) {
            try {
              await github.pointBranch(repo, branch, head, !github.headOf || !!now)
            } catch (error) {
              if (squashed || !refused(error)) throw error
              await squash()
              await github.pointBranch(repo, branch, head, !github.headOf || !!now)
            }
            at = head
          }
          // What the repos after it that require its module pin it at: the commit its branch is at now.
          const module = goMods.get(lower)?.module
          if (module && at) shippedAs.set(module, at)
          // To the card's branch (a release candidate) where the repo has it, else its default branch.
          const main = await github.defaultBranch(repo)
          const pull = parent.base && parent.base !== main
            ? await github.pullFor(repo, branch, parent.base, parent.title, body).catch(() => github.pullFor(repo, branch, main, parent.title, body))
            : await github.pullFor(repo, branch, main, parent.title, body)
          pulls.push(`${repo}#${pull.number}`)
        } catch (error) {
          // Which repo it was, for a person to look in (a secret push protection found, a rule): GitHub doesn't say.
          const status = (error as GitHubError).status
          throw new Error(`${repo}: ${(error as Error).message.replace(/[.\s]+$/, '')}${status && status >= 500 ? ` (GitHub answered ${status})` : ''}`)
        }
      }
      const note = [leftOut.length ? `What it held in ${leftOut.join(', ')} was left out: ${leftOut.length === 1 ? 'it isn’t one' : 'they aren’t'} of the binder’s repos.` : '', ...pinNotes].filter(Boolean).join(' ')
      await this.shippedBy(parentId, { kind: 'hub' }, 'hub', { pulls, ...(note ? { note } : {}) })
    } catch (error) {
      await this.shippedBy(parentId, { kind: 'hub' }, 'hub', { failed: `${(error as Error).message}.` })
    }
  }

  /** The shipping runner's word: the tree's pull requests, which put the card in review, or why it couldn't open them. */
  async shipped(agentId: string, partId: string, report: { pulls?: string[]; failed?: string }) {
    const { parent } = this.part(agentId, partId, true)
    const tree = await this.inTurn(parent.id, () => this.load(parent.id))
    if (tree.shipper?.part !== partId) throw new Refused('Another part’s runner is shipping this tree.')
    return this.shippedBy(parent.id, { kind: 'agent', id: agentId }, agentId, report)
  }

  /** A tree shipped, or not: its card in review with its pull requests, or a line saying why, and the tree kept. */
  private async shippedBy(parentId: string, actor: { kind: 'agent'; id: string } | { kind: 'hub' }, by: string, report: { pulls?: string[]; failed?: string; note?: string }) {
    const tree = await this.inTurn(parentId, () => this.load(parentId))
    const at = new Date().toISOString()
    const refs = (report.pulls ?? []).map((p) => parsePullRef(p)).filter((r): r is NonNullable<typeof r> => !!r)
    if (report.failed || !refs.length) {
      const why = (report.failed ?? 'No pull request was opened.').slice(0, 2000)
      await this.inTurn(parentId, async () => {
        tree.shipper = undefined
        await this.save(tree)
      })
      await this.hub.record(actor, { type: 'card.activity', id: parentId, activity: { at, by, kind: 'comment', text: `Every part is done, but the shared tree couldn’t be shipped: ${why} The tree is still on the hub for 14 days, and on the machine of each part. Ship it again from the card.` } })
      return { ok: false }
    }
    const agentId = actor.kind === 'agent' ? actor.id : undefined
    const linked: PullRequest[] = []
    for (const ref of refs) linked.push(await this.pulls.linkPull(ref.repo, ref.number, { cardId: parentId, ...(agentId ? { agentId } : {}) }))
    await this.inTurn(parentId, async () => {
      tree.shipped = at
      tree.shipper = undefined
      await this.save(tree)
    })
    const parts = this.hub.state.cards.filter((c) => c.parent === parentId).length
    await this.hub.record(actor, {
      type: 'card.update', id: parentId, fields: { stage: 'review', ...(agentId ? { agentId } : {}), prId: linked[0].id, progress: 1, shipWanted: undefined } satisfies Partial<Card>,
      activity: { at, by, kind: 'completed', text: `Shipped the shared tree of ${parts} parts${actor.kind === 'hub' ? ', as the binder’s GitHub App, one commit per part' : ''}: ${linked.map((p) => `${p.repo}#${p.number}`).join(', ')}${report.note ? `. ${report.note}` : ''}` },
    })
    return { ok: true, pull_requests: linked.map((p) => p.url) }
  }

  /**
   * A part's changes taken out of the tree, to drop the part or work it again: each file it changed last goes back to
   * what it was before the part first changed it (its base commit's, read from GitHub, when the part made the first
   * change). A file another part changed after it is kept as it is, and named. The part's leases and the files it had
   * for the whole tree go too. What comes back reaches the other parts' machines with their next step.
   */
  async takeOut(partId: string) {
    const part = this.hub.state.cards.find((c) => c.id === partId)
    const parent = part?.parent ? this.hub.state.cards.find((c) => c.id === part.parent) : undefined
    if (!part || !parent?.sharedTree) throw new Refused('That card isn’t a part of a shared tree.')
    return this.inTurn(parent.id, async () => {
      const tree = await this.load(parent.id)
      if (tree.shipped) throw new Refused('Its tree was shipped: its pull requests have it now.')
      const reverted: string[] = []
      const kept: string[] = []
      const at = new Date().toISOString()
      for (const [key, file] of Object.entries(tree.files)) {
        const mine = file.byPart?.[partId]
        if (!mine) continue
        const { repo, path } = fromTreeKey(key)
        const rest = { ...file.byPart }
        delete rest[partId]
        if (file.part !== partId) {
          kept.push(`${repo}:${path}`)
          tree.files[key] = { ...file, byPart: rest }
          continue
        }
        let before: string | null | undefined
        if (mine.firstV === 0) {
          const github = await this.options.github?.(this.options.repoName?.(repo) ?? repo)
          before = github ? await github.fileAt(this.options.repoName?.(repo) ?? repo, path, tree.bases[repo]).catch(() => undefined) : undefined
          if (before === undefined) throw new Refused(`The hub couldn’t read ${path} as ${repo}’s base commit has it, from GitHub: nothing was taken out.`)
        } else before = await this.keptText(this.beforeKey(parent.id, partId, key))
        tree.seq += 1
        const content = before ?? undefined
        tree.files[key] = { v: file.v + 1, seq: tree.seq, part: 'hub', agent: 'hub', at, hash: content === undefined ? '' : hashOf(content), size: content?.length ?? 0, ...(before === null ? { deleted: true } : {}), byPart: rest }
        const at2 = this.contentKey(parent.id, key)
        this.contents.set(at2, content ?? null)
        await this.kv.set(at2, JSON.stringify(content ?? null), keepSeconds)
        tree.log.push({ seq: tree.seq, key, part: 'hub', agent: 'hub', at, ...(before === null ? { deleted: true } : {}) })
        reverted.push(`${repo}:${path}`)
      }
      for (const [name, lease] of Object.entries(tree.leases)) if (lease.part === partId) delete tree.leases[name]
      for (const [key, owner] of Object.entries(tree.owners)) if (owner === partId) delete tree.owners[key]
      if (tree.log.length > logMost) tree.log = tree.log.slice(-logMost)
      if (tree.shipper?.part === partId) tree.shipper = undefined
      await this.save(tree)
      return { reverted, kept }
    })
  }
}
