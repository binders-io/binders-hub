import { execFile } from 'node:child_process'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { compareVersions, parseGoMod, vendors, type GoPins, type PinAsk } from './goPins.ts'

const run = promisify(execFile)

// Bringing a pull request up to date with its base when GitHub can't do it alone: the hub keeps a working copy of the
// repo, merges the base into the pull request's branch, and settles the conflicts that have one right answer, where
// both sides only added lines at the same place (two new routes, list entries, CSS rules), or one side only added lines
// next to what the other changed. A conflict where both sides changed the same lines is left for an agent. Nothing is
// ever forced.

export interface Resolution {
  /** Merged and pushed: the pull request now has its base in it. */
  pushed: boolean
  /** Files where both sides' additions were kept. */
  kept: string[]
  /** Files with conflicts it couldn't settle: someone has to. */
  left: string[]
}

export interface MergerOptions {
  /** Where the working copies live. */
  dir: string
  /** The repo's address and a token that can push to it. */
  access: (repo: string) => Promise<{ url: string; token: string } | undefined>
  author: { name: string; email: string }
  /** Go, to pin modules and to make a go.mod and go.sum both sides changed again (goPins.ts). */
  go?: GoPins
}

/** A repo's part of a change set's integration (Merger.integrate). */
export interface Integrated {
  /** The integration branch's commit. */
  head: string
  /** The pull requests in it, in order (each id). */
  merged: string[]
  /** Files where both sides only added lines, or a go.mod and go.sum made again. */
  settled: string[]
  /** The pull requests left out: they conflict with what's in it, in these files. */
  conflicts: { prId: string; files: string[] }[]
  /** The branch moved (or was made). */
  pushed: boolean
}

type Git = (args: string[], network?: boolean) => Promise<{ stdout: string; stderr: string }>

/** A file a commit is to have, for Go to pin in: its text, or deleted. */
export interface FileAs {
  path: string
  content?: string
  deleted?: boolean
}

export class Merger {
  private options: MergerOptions
  /** One repo at a time: a working copy has one checkout. */
  private queues = new Map<string, Promise<unknown>>()

  constructor(options: MergerOptions) {
    this.options = options
  }

  /** Merges `base` into `head` and pushes, settling additions on both sides; reports what it couldn't settle. */
  pullBaseInto(repo: string, base: string, head: string): Promise<Resolution> {
    return this.inTurn(repo, () => this.merge(repo, base, head))
  }

  /** Whether the hub can pin Go modules: it has Go. */
  async pinsGo() {
    return !!this.options.go && (await this.options.go.available())
  }

  /**
   * A repo's go.mod and go.sum as Go makes them with its modules pinned (PinAsk), for files at a commit with some
   * changed: what a shared tree ships, before it has a commit of its own. Every module in the repo is pinned, its root's
   * and one in a folder of it (a tool's, say), each at what of the ask its own go.mod requires; `vendor` is every other
   * file Go changed: a nested module's go.mod and go.sum, what go mod vendor changed (each file's text, or deleted).
   * `goMod` is null for a repo with no go.mod at its root. The working copy is left as the commit has it.
   */
  goPinsAt(repo: string, commit: string, files: FileAs[], ask: PinAsk): Promise<{ goMod: string | null; goSum: string | null; pinned: Record<string, string>; vendor: FileAs[] }> {
    return this.inTurn(repo, async () => {
      const go = this.options.go
      if (!go) throw new Error('The hub has no Go.')
      const { dir, git, auth } = await this.workingCopy(repo)
      await git(['fetch', '-q', '--no-tags', 'origin', commit], true)
      await git(['checkout', '-q', '-f', '--detach', commit])
      await git(['clean', '-fdxq'])
      try {
        for (const file of files) {
          const at = join(dir, file.path)
          if (file.deleted) await rm(at, { force: true })
          else {
            await mkdir(dirname(at), { recursive: true })
            await writeFile(at, file.content ?? '')
          }
        }
        // What the tree has, staged, so what Go changes after is all that differs from it.
        await git(['add', '-A'])
        const pinned = await this.pinModules(dir, git, ask, auth)
        const vendor: FileAs[] = []
        // What Go changed after the tree's files were staged: a change in the working tree (the second column), not one
        // only in the index, which is the tree's own.
        const changed = (await git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames'])).stdout.split('\0').filter((l) => l.length > 3 && l[1] !== ' ')
        for (const line of changed) {
          const path = line.slice(3)
          if (path === 'go.mod' || path === 'go.sum') continue
          if (line[0] === 'D' || line[1] === 'D') {
            vendor.push({ path, deleted: true })
            continue
          }
          const text = await readFile(join(dir, path), 'utf8')
          if (text.includes('\u0000')) throw new Error(`go mod vendor wrote a file that isn’t text (${path}), which the hub can’t ship through GitHub’s API`)
          vendor.push({ path, content: text })
        }
        return { goMod: await readFile(join(dir, 'go.mod'), 'utf8').catch(() => null), goSum: await readFile(join(dir, 'go.sum'), 'utf8').catch(() => null), pinned, vendor }
      } finally {
        await git(['checkout', '-q', '-f', '--detach', commit]).catch(() => undefined)
        await git(['clean', '-fdxq']).catch(() => undefined)
      }
    })
  }

  /** A branch's modules pinned again (PinAsk) and pushed, when that changes its go.mod or go.sum. */
  repin(repo: string, branch: string, ask: PinAsk, message: string | ((pinned: Record<string, string>) => string)): Promise<{ pushed: boolean; pinned: Record<string, string> }> {
    return this.inTurn(repo, async () => {
      const go = this.options.go
      if (!go) throw new Error('The hub has no Go.')
      const { dir, git, auth } = await this.workingCopy(repo)
      await git(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], true)
      await git(['checkout', '-q', '-f', '-B', 'binders-pin', `origin/${branch}`])
      await git(['clean', '-fdxq'])
      const pinned = await this.pinModules(dir, git, ask, auth)
      // What Go changed, in every module of the repo: go.mod and go.sum, and vendor/ where a module vendors.
      const changed = (await git(['status', '--porcelain'])).stdout.trim()
      if (!changed) return { pushed: false, pinned }
      await git(['add', '-A'])
      await git(['commit', '-q', '-m', typeof message === 'string' ? message : message(pinned)])
      await git(['push', '-q', 'origin', `HEAD:refs/heads/${branch}`], true)
      return { pushed: true, pinned }
    })
  }

  /**
   * Every Go module in a working copy pinned (PinAsk): its root's, and each in a folder of it (not vendored or test
   * data), each at what of the ask its own go.mod requires, so Go never adds a requirement a module didn't have. A
   * folder's module that requires none of it is left alone. The versions pinned, by module.
   */
  private async pinModules(dir: string, git: Git, ask: PinAsk, auth: Record<string, string>): Promise<Record<string, string>> {
    const go = this.options.go
    if (!go) throw new Error('The hub has no Go.')
    const listed = (await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/go.mod'])).stdout.split('\0').filter(Boolean)
    const folders = [...new Set(listed.map((path) => dirname(path)))].filter((folder) => !/(^|\/)(vendor|testdata)(\/|$)/.test(folder)).sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))
    const pinned: Record<string, string> = {}
    for (const folder of folders) {
      const at = join(dir, folder)
      const mod = parseGoMod(await readFile(join(at, 'go.mod'), 'utf8').catch(() => ''))
      const pins = ask.pins.filter((p) => p.module !== mod.module && mod.requires.has(p.module))
      const keep = folder === '.' ? ask.keep : undefined
      if (!pins.length && !keep?.size) continue
      Object.assign(pinned, await go.pin(at, { pins, ...(keep ? { keep } : {}) }, auth))
    }
    return pinned
  }

  /** One repo at a time: a working copy has one checkout. */
  private inTurn<T>(repo: string, work: () => Promise<T>): Promise<T> {
    const before = this.queues.get(repo) ?? Promise.resolve()
    const next = before.catch(() => undefined).then(work)
    this.queues.set(repo, next.catch(() => undefined))
    return next
  }

  /** The hub's working copy of a repo, made the first time, and git to run in it. */
  private async workingCopy(repo: string) {
    const target = await this.options.access(repo)
    if (!target) throw new Error(`The hub can’t reach ${repo}.`)
    const dir = join(this.options.dir, repo.replace('/', '__'))
    // The token goes in a header from the environment, never on git's command line.
    const auth: Record<string, string> = /^https?:/.test(target.url)
      ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `http.${new URL(target.url).origin}/.extraheader`, GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${target.token}`).toString('base64')}` }
      : {}
    const { name, email } = this.options.author
    const git = (args: string[], network = false) => run('git', ['-c', 'commit.gpgsign=false', '-c', 'merge.conflictstyle=diff3', ...args], {
      cwd: dir, maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, ...(network ? auth : {}), GIT_CEILING_DIRECTORIES: this.options.dir, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_TERMINAL_PROMPT: '0' },
    })
    if (!(await access(join(dir, '.git')).then(() => true, () => false))) {
      await mkdir(dir, { recursive: true })
      await git(['init', '-q'])
      await git(['remote', 'add', 'origin', target.url])
    }
    return { dir, git, auth }
  }

  private async merge(repo: string, base: string, head: string): Promise<Resolution> {
    const { dir, git, auth } = await this.workingCopy(repo)
    await git(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`, `+refs/heads/${head}:refs/remotes/origin/${head}`], true)
    await git(['checkout', '-q', '-f', '-B', 'binders-merge', `origin/${head}`])
    await git(['clean', '-fdq'])
    const done = await this.mergeIn(dir, git, auth, `origin/${base}`, `Bring ${base} into ${head}`, base)
    if (!done.merged) return { pushed: false, kept: [], left: done.left }
    await git(['push', '-q', 'origin', `HEAD:refs/heads/${head}`], true)
    return { pushed: true, kept: done.kept, left: [] }
  }

  /**
   * Merges `ref` into what's checked out, settling the conflicts that have one right answer (both sides only added
   * lines), and a go.mod and go.sum both sides changed made again by Go: `ref`'s, with what's checked out required at a
   * newer version kept, then tidied. A conflict it can't settle is left as it was (the merge aborted), with its files.
   */
  private async mergeIn(dir: string, git: Git, auth: Record<string, string>, ref: string, title: string, theirName: string): Promise<{ merged: boolean; kept: string[]; left: string[] }> {
    const merged = await git(['merge', '--no-ff', '--no-edit', '-m', title, ref]).then(() => true, () => false)
    if (merged) return { merged: true, kept: [], left: [] }
    const conflicted = (await git(['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean)
    const kept: string[] = []
    const left: string[] = []
    // A go.mod or go.sum both sides changed (each pinned a module, or added one) is made again by Go once the rest is
    // settled: the other side's, with what this side required at a newer version kept, tidied.
    const goFiles = (await this.pinsGo()) ? conflicted.filter((f) => /(^|\/)go\.(mod|sum)$/.test(f)) : []
    for (const file of conflicted) {
      if (goFiles.includes(file)) continue
      const text = await readFile(join(dir, file), 'utf8').catch(() => undefined)
      const settled = text !== undefined && !text.includes('\u0000') ? keepBothAdditions(text) : undefined
      if (settled === undefined) {
        left.push(file)
        continue
      }
      await writeFile(join(dir, file), settled)
      await git(['add', '--', file])
      kept.push(file)
    }
    if (left.length) {
      await git(['merge', '--abort']).catch(() => undefined)
      return { merged: false, kept: [], left }
    }
    for (const moduleDir of [...new Set(goFiles.map((f) => dirname(f)))]) {
      const at = (name: string) => (moduleDir === '.' ? name : `${moduleDir}/${name}`)
      const ours = parseGoMod(await git(['show', `:2:${at('go.mod')}`]).then((r) => r.stdout, () => ''))
      const theirs = parseGoMod(await git(['show', `:3:${at('go.mod')}`]).then((r) => r.stdout, async () => (await git(['show', `${ref}:${at('go.mod')}`])).stdout))
      const keep = new Map([...ours.requires].filter(([path, version]) => !theirs.requires.has(path) || compareVersions(version, theirs.requires.get(path)!) > 0))
      for (const name of ['go.mod', 'go.sum']) {
        if (goFiles.includes(at(name))) await git(['checkout', '--theirs', '--', at(name)])
      }
      try {
        await this.options.go!.pin(join(dir, moduleDir), { pins: [], keep }, auth)
      } catch {
        await git(['merge', '--abort']).catch(() => undefined)
        return { merged: false, kept: [], left: goFiles.filter((f) => dirname(f) === moduleDir) }
      }
      await git(['add', '-A', '--', at('go.mod'), ...(await access(join(dir, at('go.sum'))).then(() => [at('go.sum')], () => [])), ...((await vendors(join(dir, moduleDir))) ? [at('vendor')] : [])])
      kept.push(...goFiles.filter((f) => dirname(f) === moduleDir))
    }
    // A merge git refused with nothing in conflict (unrelated histories, say) has nothing to commit: it's left as it was.
    if (!conflicted.length) {
      await git(['merge', '--abort']).catch(() => undefined)
      throw new Error(`git couldn’t merge ${ref}`)
    }
    const added = kept.filter((f) => !goFiles.includes(f))
    const made = kept.filter((f) => goFiles.includes(f))
    await git(['commit', '-q', '--no-edit', '-m', [title, added.length ? `Both sides added lines in ${added.join(', ')}; both are kept.` : '', made.length ? `Both sides changed ${made.join(', ')}: made again from ${theirName}'s, keeping the newer version of what this branch required, then go mod tidy.` : ''].filter(Boolean).join('\n\n')])
    return { merged: true, kept, left: [] }
  }

  /**
   * A change set's pull requests in a repo merged together in `branch` (SetIntegration), and pushed: made from the base
   * the first time, then kept, so what an agent resolved there stays. The base's newer commits come in first; then each
   * pull request not already in it, in order, settled as the merge train would. One that conflicts is left out, with
   * its files, and the rest go on. Never forced.
   */
  integrate(repo: string, plan: { base: string; branch: string; pulls: { id: string; branch: string }[] }): Promise<Integrated> {
    return this.inTurn(repo, async () => {
      const { dir, git, auth } = await this.workingCopy(repo)
      const branches = [...new Set([plan.base, ...plan.pulls.map((p) => p.branch)])]
      await git(['fetch', '-q', '--no-tags', 'origin', ...branches.map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`)], true)
      const had = await git(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${plan.branch}:refs/remotes/origin/${plan.branch}`], true).then(() => true, () => false)
      await git(['checkout', '-q', '-f', '-B', 'binders-integrate', `origin/${had ? plan.branch : plan.base}`])
      await git(['clean', '-fdq'])
      const before = (await git(['rev-parse', 'HEAD'])).stdout.trim()
      const contains = (ref: string) => git(['merge-base', '--is-ancestor', ref, 'HEAD']).then(() => true, () => false)
      const settled = new Set<string>()
      if (had && !(await contains(`origin/${plan.base}`))) {
        const done = await this.mergeIn(dir, git, auth, `origin/${plan.base}`, `Bring ${plan.base} into ${plan.branch}`, plan.base)
        if (!done.merged) throw new Error(`${plan.base} has changes to the same lines as what’s integrated, in ${done.left.join(', ')}: resolve them in ${plan.branch}`)
        for (const file of done.kept) settled.add(file)
      }
      const merged: string[] = []
      const conflicts: { prId: string; files: string[] }[] = []
      for (const pull of plan.pulls) {
        if (await contains(`origin/${pull.branch}`)) {
          merged.push(pull.id)
          continue
        }
        const done = await this.mergeIn(dir, git, auth, `origin/${pull.branch}`, `Merge ${pull.id} (${pull.branch}) into ${plan.branch}`, pull.branch)
          .catch((error: Error) => ({ merged: false, kept: [] as string[], left: [`(${error.message})`] }))
        if (!done.merged) {
          conflicts.push({ prId: pull.id, files: done.left })
          continue
        }
        merged.push(pull.id)
        for (const file of done.kept) settled.add(file)
      }
      const head = (await git(['rev-parse', 'HEAD'])).stdout.trim()
      const pushed = !had || head !== before
      if (pushed) await git(['push', '-q', 'origin', `HEAD:refs/heads/${plan.branch}`], true)
      return { head, merged, settled: [...settled], conflicts, pushed }
    })
  }
}

/** Whether `side` is `ancestor` kept as it was, with lines only added before and after it: those lines, if so. */
function onlyAdded(ancestor: string[], side: string[]): { before: string[]; after: string[] } | undefined {
  for (let start = 0; start + ancestor.length <= side.length; start++) {
    if (ancestor.every((line, k) => side[start + k] === line)) return { before: side.slice(0, start), after: side.slice(start + ancestor.length) }
  }
  return undefined
}

/**
 * One conflict, settled when it has one right answer: both sides only added lines (the base's first), or one side only
 * added lines around what was there, which go around the other side's change. Undefined when both changed what was
 * there.
 */
export function settleHunk(ancestor: string[], ours: string[], theirs: string[]): string[] | undefined {
  if (!ancestor.some((l) => l.trim())) return [...theirs, ...ours]
  const oursAdded = onlyAdded(ancestor, ours)
  if (oursAdded) return [...oursAdded.before, ...theirs, ...oursAdded.after]
  const theirsAdded = onlyAdded(ancestor, theirs)
  if (theirsAdded) return [...theirsAdded.before, ...ours, ...theirsAdded.after]
  return undefined
}

/**
 * A file with diff3 conflict markers, settled where every conflict is two additions at the same place (the common
 * ancestor had nothing there): the base's lines, then the pull request's. Undefined if any conflict changed lines that
 * were there before, as that needs someone who knows what both sides meant.
 */
export function keepBothAdditions(text: string): string | undefined {
  const lines = text.split('\n')
  const out: string[] = []
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('<<<<<<< ')) {
      out.push(lines[i])
      continue
    }
    const ours: string[] = []
    const ancestor: string[] = []
    const theirs: string[] = []
    let part: string[] = ours
    let sawAncestor = false
    let j = i + 1
    for (; j < lines.length; j++) {
      const line = lines[j]
      if (line.startsWith('||||||| ')) { part = ancestor; sawAncestor = true }
      else if (line === '=======') part = theirs
      else if (line.startsWith('>>>>>>> ')) break
      else part.push(line)
    }
    // Unclosed markers, or no common ancestor section (not diff3): not ours to settle.
    if (j >= lines.length || part !== theirs || !sawAncestor) return undefined
    // "Ours" is the pull request's branch (checked out), "theirs" the base being brought in.
    const settled = settleHunk(ancestor, ours, theirs)
    if (!settled) return undefined
    out.push(...settled)
    i = j
  }
  return out.join('\n')
}
