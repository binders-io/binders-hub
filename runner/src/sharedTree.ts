import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fromTreeKey, keptLocal, sharedFileMost, sharedSyncMost, treeKey } from '../../shared/sharedTree.ts'

// A part's copy of a shared tree (shared/sharedTree.ts): a worktree of each repo at the tree's base commit, with every
// file the parts have changed laid over it. Between the agent's steps (Claude Code's hooks) it sends what this part
// changed and takes what the others did. Each file it has in common with the hub is kept as it was last in step (its
// "shadow", in the copy's .binders folder), so it can tell its own changes from the others' and merge the two.

/** A repo in the copy: its name on GitHub (lower case), its worktree here, and the commit the tree is laid over. */
export interface TreeRepo {
  repo: string
  dir: string
  base: string
}

/** A file as the hub sends it. */
export interface TreeFileJSON {
  repo: string
  path: string
  v: number
  content?: string
  deleted?: boolean
  exec?: boolean
  by?: string
  part?: string
  at?: string
  /** No part has changed it: it's as its base commit has it. */
  base?: boolean
}

export interface TreeAround {
  presence?: { repo: string; path: string; by: string; part: string; at: string; deleted?: boolean }[]
  owners?: { repo: string; path: string; part: string; mine: boolean }[]
  leases?: { name: string; part: string; by: string; mine: boolean; until: string }[]
  parts?: { id: string; title: string; stage: string; holder?: string; mine: boolean }[]
}

export interface JoinAnswer extends TreeAround {
  bases: Record<string, string>
  seq: number
  files: TreeFileJSON[]
}

interface SyncAnswer extends TreeAround {
  seq: number
  more?: boolean
  accepted: { repo: string; path: string; v: number }[]
  rejected: (TreeFileJSON & { why: string; conflict?: boolean; owner?: string })[]
  changes: TreeFileJSON[]
}

interface Shadow {
  v: number
  hash: string
  deleted?: boolean
  exec?: boolean
}

/** A file as it is on this machine: undefined content when it isn't there. */
interface Local {
  content?: string
  hash: string
  exec?: boolean
}

type Call = <T>(name: string, args: Record<string, unknown>) => Promise<T>

const hashOf = (text: string) => createHash('sha256').update(text).digest('hex')
const gone = ''

/** git, saying how it went rather than throwing: merge-file exits with how many conflicts it left. */
function git(cwd: string, args: string[]) {
  return new Promise<{ code: number; stdout: string }>((done) => {
    execFile('git', args, { cwd, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0
      done({ code, stdout: stdout ?? '' })
    })
  })
}

/** Words for how long ago something was. */
function ago(at: string) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(at)) / 1000))
  return seconds < 60 ? `${seconds} s ago` : `${Math.round(seconds / 60)} min ago`
}

export class TreeCopy {
  readonly partId: string
  readonly root: string
  readonly repos: TreeRepo[]
  private call: Call
  private log: (line: string) => void
  private seq = 0
  private shadow = new Map<string, Shadow>()
  private around: TreeAround = {}
  /** What the agent hasn't been told yet. */
  private notes: string[] = []
  /** Files kept here, the agent told once each: binary, too big, refused by the hub. */
  private keptHere = new Set<string>()
  /** Files the hub refused, as they were: not sent again until they change. */
  private refusedAs = new Map<string, string>()
  /**
   * Files whose sync didn't reach the hub (a firewall in front of it turning the request away, say), and why: each goes
   * alone at every sync until it does, so it holds back nothing else, and the part isn't finished while any is here.
   */
  private unsentAs = new Map<string, { hash: string; why: string }>()
  /** Why the last sync didn't get through at all (the hub away), until one does. */
  private failing?: string
  /** When the agent was last told who else is in a file, so it isn't told at every step. */
  private toldOf = new Map<string, number>()
  private turn: Promise<unknown> = Promise.resolve()

  constructor(call: Call, partId: string, root: string, repos: TreeRepo[], log: (line: string) => void) {
    this.call = call
    this.partId = partId
    this.root = root
    this.repos = repos
    this.log = log
  }

  private get stateDir() {
    return join(this.root, '.binders', 'shared-tree')
  }

  /** The copy laid over its base commits as the hub has the tree, carrying on from what this machine kept, if anything. */
  async start(joined: JoinAnswer) {
    await mkdir(this.stateDir, { recursive: true })
    await writeFile(join(this.root, '.binders', '.gitignore'), '*\n', { flag: 'wx' }).catch(() => undefined)
    const kept = await readFile(join(this.stateDir, 'state.json'), 'utf8').then((t) => JSON.parse(t) as { seq: number; files: Record<string, Shadow> }, () => undefined)
    if (kept) {
      for (const [key, shadow] of Object.entries(kept.files)) this.shadow.set(key, shadow)
    }
    this.around = joined
    for (const file of joined.files) await this.take(file, false)
    this.seq = joined.seq
    await this.keep()
    // What was taken in starting is the tree as it is, not news.
    this.notes = []
  }

  /** Sends this part's changes and takes the others', one sync at a time. */
  sync() {
    const turn = this.turn.then(() => this.syncNow())
    this.turn = turn.catch(() => undefined)
    return turn
  }

  private async syncNow() {
    // A change sent back for merging goes again in the next round, with the version it was merged onto.
    for (let round = 0; round < 3; round++) {
      const { changes, cut } = await this.changesHere()
      // A file that has nothing left to send (changed back, say) is no longer waiting.
      for (const key of this.unsentAs.keys()) if (!changes.some((c) => c.key === key)) this.unsentAs.delete(key)
      const alone = changes.filter((c) => this.unsentAs.has(c.key))
      const batch = changes.filter((c) => !this.unsentAs.has(c.key))
      let again = cut
      try {
        again = (await this.send(batch)) || again
      } catch (error) {
        // Turned away whole (a page instead of an answer, a 403 or 413): each file goes alone, so the rest get through
        // and only the one it's about waits. Anything else, or when no file gets through, is the hub away, not a file.
        if (!batch.length || !turnedAway(error as Error)) throw this.away(error as Error)
        if (batch.length === 1) this.cannotSend(batch[0], error as Error)
        else {
          let through = 0
          const refused: { one: (typeof batch)[number]; error: Error }[] = []
          for (const one of batch) {
            await this.send([one]).then((more) => { through++; again = more || again }, (e: Error) => { refused.push({ one, error: e }) })
          }
          if (!through) throw this.away(error as Error)
          for (const { one, error: e } of refused) if (turnedAway(e)) this.cannotSend(one, e)
        }
      }
      for (const one of alone) {
        await this.send([one]).then((more) => { this.unsentAs.delete(one.key); again = more || again }, (e: Error) => {
          if (!turnedAway(e)) throw this.away(e)
          this.cannotSend(one, e)
        })
      }
      this.failing = undefined
      if (!again) return
    }
  }

  /** The hub away: said when the part would finish. */
  private away(error: Error) {
    this.failing = brief(error.message)
    return error
  }

  /** A file the hub couldn't be reached with: it stays here, the agent told once for each version of it. */
  private cannotSend(change: { key: string; local: Local }, error: Error) {
    const why = brief(error.message)
    const was = this.unsentAs.get(change.key)
    this.unsentAs.set(change.key, { hash: change.local.hash, why })
    const { path } = fromTreeKey(change.key)
    this.log(`${path} couldn’t reach the hub’s tree: ${why}`)
    if (was?.hash !== change.local.hash) this.notes.push(`${path} couldn’t reach the hub’s tree: ${why}. It stays on this machine, sent again at each step, and this part can’t be finished while it does. If it keeps failing, ask a person (ask), naming the file and why.`)
  }

  /**
   * Whether the part may be finished: every change here has reached the hub. Synced first, to the end; when something
   * hasn't, why, for the agent.
   */
  async unfinished(): Promise<string | undefined> {
    await this.sync().catch((error: Error) => this.away(error))
    const left = [...this.unsentAs].map(([key, u]) => `${fromTreeKey(key).path} (${u.why})`)
    if (left.length) return `Not yet: ${left.join('; ')} ${left.length === 1 ? 'hasn’t' : 'haven’t'} reached the hub’s tree, and finishing now would ship the tree without ${left.length === 1 ? 'it' : 'them'}. If it keeps failing, ask a person with ask, naming ${left.length === 1 ? 'the file' : 'the files'} and why; don’t change a file only to get it through.`
    if (this.failing) return `Not yet: this part’s last changes haven’t reached the hub’s tree (${this.failing}). Try again in a moment; if it keeps failing, ask a person with ask.`
    return undefined
  }

  /** One sync of these changes: what's taken, merged or refused, and what the others changed. Whether there's more. */
  private async send(changes: { key: string; local: Local; sent: Record<string, unknown> }[]) {
    const answer = await this.call<SyncAnswer>('sync_shared_tree', { id: this.partId, since: this.seq, changes: changes.map((c) => c.sent) })
    this.around = answer
    for (const taken of answer.accepted) {
      const sent = changes.find((c) => c.key === treeKey(taken.repo, taken.path))
      if (sent) await this.remember(sent.key, taken.v, sent.local.content, sent.local.exec)
    }
    // A change merged with another part's goes again in the next round.
    let again = false
    for (const refused of answer.rejected) {
      const key = treeKey(refused.repo, refused.path)
      const sent = changes.find((c) => c.key === key)
      if (refused.conflict) {
        // Another part changed it since: theirs, merged with what this part did.
        if ((await this.take(refused, true)) === 'merged') again = true
      } else if (refused.owner) {
        await this.take({ ...refused, v: refused.v ?? 0 }, false, true)
        this.notes.push(`Your change to ${refused.path} was undone: part “${refused.owner}” changes it for the whole tree. Ask its agent (binders message, or message_agent) for what you need in it.`)
      } else if (sent) {
        this.refusedAs.set(key, sent.local.hash)
        if (!this.keptHere.has(key)) this.notes.push(`${refused.path} stays on this machine and won’t ship with the tree: ${refused.why}`)
        this.keptHere.add(key)
      }
    }
    for (const file of answer.changes) await this.take(file, true)
    this.seq = answer.seq
    await this.keep()
    if (answer.rejected.length) this.log(`${answer.rejected.length} of its changes came back: ${answer.rejected.map((r) => `${r.path} (${r.why})`).join('; ').slice(0, 400)}`)
    return again || !!answer.more
  }

  /**
   * What this part changed since the hub last had it: every file git sees changed, and every file the tree has. At most
   * 400 files and sharedSyncMost characters a sync (one bigger file alone), cut says when there's more.
   */
  private async changesHere() {
    const out: { key: string; local: Local; sent: Record<string, unknown> }[] = []
    let size = 0
    for (const repo of this.repos) {
      const listed = (await git(repo.dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])).stdout
      const paths = new Set(listed.split('\0').filter((l) => l.length > 3).map((l) => l.slice(3)))
      for (const key of this.shadow.keys()) {
        const { repo: name, path } = fromTreeKey(key)
        if (name === repo.repo) paths.add(path)
      }
      for (const path of paths) {
        if (keptLocal(path) || path.endsWith('/')) continue
        const key = treeKey(repo.repo, path)
        const local = await this.read(repo, path, key)
        if (!local) continue
        const shadow = this.shadow.get(key)
        if (shadow && shadow.hash === local.hash && !!shadow.deleted === (local.content === undefined) && !!shadow.exec === !!local.exec) continue
        // Refused before as it is now: not sent again until it changes.
        if (this.refusedAs.get(key) === local.hash) continue
        const length = local.content?.length ?? 0
        if (out.length && size + length > sharedSyncMost) return { changes: out, cut: true }
        size += length
        out.push({ key, local, sent: { repo: repo.repo, path, base_v: shadow?.v ?? 0, ...(local.content === undefined ? { deleted: true } : { content: local.content }), ...(local.exec ? { exec: true } : {}) } })
        if (out.length >= 400) return { changes: out, cut: true }
      }
    }
    return { changes: out, cut: false }
  }

  /** A file here as it can be shared: undefined when it can't (binary, too big, not a file), with the agent told once. */
  private async read(repo: TreeRepo, path: string, key: string): Promise<Local | undefined> {
    const file = join(repo.dir, path)
    const stat = await lstat(file).catch(() => undefined)
    if (!stat) return { hash: gone }
    if (!stat.isFile()) return undefined
    const tell = (why: string) => {
      if (!this.keptHere.has(key)) this.notes.push(`${path} ${why}: shared trees carry text files only, so it stays on this machine and won’t ship with the tree. Leave it out of the work, or ask a person.`)
      this.keptHere.add(key)
      return undefined
    }
    if (stat.size > sharedFileMost) return tell('is too big to share')
    const bytes = await readFile(file)
    const text = bytes.toString('utf8')
    if (bytes.subarray(0, 8000).includes(0) || !Buffer.from(text, 'utf8').equals(bytes)) return tell('isn’t text')
    return { content: text, hash: hashOf(text), ...(stat.mode & 0o111 ? { exec: true } : {}) }
  }

  private repoOf(name: string) {
    return this.repos.find((r) => r.repo === name.toLowerCase())
  }

  /** A file as its base commit has it: undefined when the commit has no such file. */
  private async atBase(repo: TreeRepo, path: string) {
    const shown = await git(repo.dir, ['show', `${repo.base}:${path}`])
    return shown.code === 0 ? shown.stdout : undefined
  }

  /**
   * Takes the tree's version of a file into the copy. Unchanged here since the copy and the hub last agreed: written as
   * it is. Changed here too: merged three ways, with what they agreed on as the base; the merge is this part's change,
   * sent at the next sync. Where both changed the same lines, theirs is kept, this part's is put aside for the agent,
   * and it's told. `force` writes theirs whatever this part did (a file it may not change).
   */
  private async take(file: TreeFileJSON, tell: boolean, force = false): Promise<'same' | 'written' | 'merged' | 'clash' | 'skipped'> {
    const repo = this.repoOf(file.repo)
    if (!repo || keptLocal(file.path)) return 'skipped'
    const target = resolve(repo.dir, file.path)
    if (!target.startsWith(resolve(repo.dir) + sep)) return 'skipped'
    const key = treeKey(file.repo, file.path)
    const shadow = this.shadow.get(key)
    if (!force && shadow && shadow.v >= file.v && file.v > 0) return 'same'
    // The tree's version: its content, or (v 0, a file no part has changed) the base commit's.
    const theirs = file.base || file.v === 0 ? await this.atBase(repo, file.path) : file.deleted ? undefined : file.content ?? ''
    const local = await this.read(repo, file.path, key)
    if (!local) return 'skipped'
    const agreed = shadow ? (shadow.deleted ? undefined : await this.shadowText(key)) : await this.atBase(repo, file.path)
    const agreedHash = agreed === undefined ? gone : hashOf(agreed)
    const remember = () => this.remember(key, file.v, theirs, file.exec)
    const by = file.by ? `${file.by}${file.part ? ` (part “${file.part}”)` : ''}` : 'another part'
    // Unchanged here: theirs, as it is.
    if (force || local.hash === agreedHash) {
      if (local.hash !== (theirs === undefined ? gone : hashOf(theirs)) || !!local.exec !== !!file.exec) await this.write(target, theirs, file.exec)
      await remember()
      if (tell) this.notes.push(`${file.path} was ${theirs === undefined ? 'deleted' : 'changed'} by ${by}.`)
      return 'written'
    }
    // The same here as theirs already.
    if (local.hash === (theirs === undefined ? gone : hashOf(theirs))) {
      await remember()
      return 'same'
    }
    // Both changed it. A side that deleted it can't be merged line by line.
    const merged = local.content !== undefined && theirs !== undefined ? await this.merge(local.content, agreed ?? '', theirs) : undefined
    if (merged !== undefined) {
      await this.write(target, merged, local.exec)
      await remember()
      if (tell) this.notes.push(`${file.path} was changed by ${by} while you changed it too: the two are merged in the file now. Read it again before changing it.`)
      return 'merged'
    }
    const aside = join(this.stateDir, 'clashes', file.repo.replace('/', '__'), file.path)
    await mkdir(dirname(aside), { recursive: true })
    await writeFile(aside, local.content ?? '(you deleted it)\n')
    await this.write(target, theirs, file.exec)
    await remember()
    this.notes.push(`${file.path} was changed by ${by} in the same lines you changed, at the same time. The file has their version now; yours is in ${relative(repo.dir, aside)}. Read both and make your change again on theirs.`)
    return 'clash'
  }

  /** Three-way merge of text, as git does it: undefined when the two changed the same lines. */
  private async merge(ours: string, base: string, theirs: string) {
    const dir = join(this.stateDir, 'merging')
    await mkdir(dir, { recursive: true })
    const [a, b, c] = ['ours', 'base', 'theirs'].map((n) => join(dir, n))
    await Promise.all([writeFile(a, ours), writeFile(b, base), writeFile(c, theirs)])
    const merged = await git(dir, ['merge-file', '-p', a, b, c])
    return merged.code === 0 ? merged.stdout : undefined
  }

  private async write(target: string, content: string | undefined, exec?: boolean) {
    if (content === undefined) {
      await rm(target, { force: true })
      return
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, content)
    await chmod(target, exec ? 0o755 : 0o644).catch(() => undefined)
  }

  private shadowFile(key: string) {
    return join(this.stateDir, 'files', hashOf(key).slice(0, 32))
  }

  private shadowText(key: string) {
    return readFile(this.shadowFile(key), 'utf8').catch(() => '')
  }

  private async remember(key: string, v: number, content: string | undefined, exec?: boolean) {
    this.shadow.set(key, { v, hash: content === undefined ? gone : hashOf(content), ...(content === undefined ? { deleted: true } : {}), ...(exec ? { exec: true } : {}) })
    await mkdir(join(this.stateDir, 'files'), { recursive: true })
    if (content === undefined) await rm(this.shadowFile(key), { force: true })
    else await writeFile(this.shadowFile(key), content)
  }

  /** What this machine keeps of the tree, to carry on from after a restart: each file's shadow is kept as it's set. */
  private async keep() {
    await writeFile(join(this.stateDir, 'state.json'), JSON.stringify({ seq: this.seq, files: Object.fromEntries(this.shadow) }))
  }

  /** Where a file the agent names is in the tree, if it's in one of its repos. */
  locate(file: string) {
    const target = resolve(file)
    for (const repo of this.repos) {
      const inside = relative(resolve(repo.dir), target)
      if (inside && !inside.startsWith('..') && !inside.startsWith(sep) && !keptLocal(inside.split(sep).join('/'))) return { repo: repo.repo, path: inside.split(sep).join('/') }
    }
    return undefined
  }

  /** The part that changes this file for the whole tree, when it isn't this one. */
  ownerOf(file: string) {
    const found = this.locate(file)
    if (!found) return undefined
    return this.around.owners?.find((o) => !o.mine && o.repo === found.repo && o.path === found.path)?.part
  }

  /** What the agent should know now: what came in since its last step, and who else is in the file it's about to touch. */
  context(file?: string) {
    const lines = this.notes.splice(0)
    const found = file ? this.locate(file) : undefined
    if (found) {
      const key = treeKey(found.repo, found.path)
      const other = this.around.presence?.filter((p) => p.repo === found.repo && p.path === found.path).pop()
      const told = this.toldOf.get(key) ?? 0
      if (other && Date.now() - told > 5 * 60_000) {
        this.toldOf.set(key, Date.now())
        lines.push(`${other.by} (part “${other.part}”) ${other.deleted ? 'deleted' : 'changed'} ${found.path} ${ago(other.at)}, and may change it again: keep your edit to what your part needs.`)
      }
    }
    if (!lines.length) return ''
    return `Shared tree (you work in one tree of files with the other parts of this card):\n${lines.map((l) => `- ${l}`).join('\n')}`
  }

  /** The parts and leases, for the agent's prompt. */
  get state() {
    return this.around
  }
}

/** Whether a sync was turned away for what it carried, rather than not reaching the hub. */
function turnedAway(error: Error) {
  return /<!DOCTYPE|<html/i.test(error.message) || /\b(403|413)\b/.test(error.message)
}

/** Why a sync didn't get through, in a line: a page instead of an answer is something in front of the hub turning it away. */
function brief(message: string) {
  const status = /\b(4\d\d|5\d\d)\b/.exec(message)?.[1]
  if (/<!DOCTYPE|<html/i.test(message)) return `the request was turned away before it reached the hub${status ? ` (${status})` : ''}, by a page such as a firewall's${/cloudflare/i.test(message) ? ' (Cloudflare)' : ''}`
  return message.split('\n')[0].slice(0, 200)
}
