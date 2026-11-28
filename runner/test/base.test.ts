import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runner } from '../src/runner.ts'

// A card's work goes to a branch of its own choosing (a release candidate): it starts from that branch in each repo
// that has it, and from the default branch in one that doesn't.

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

describe('a card with a branch its work goes to', () => {
  it('starts from that branch where the repo has it, and from the default branch where it doesn’t', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'card-base-'))
    const origin = join(dir, 'origin.git')
    const seed = join(dir, 'seed')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    execFileSync('git', ['init', '-q', '-b', 'main', seed])
    await writeFile(join(seed, 'README.md'), 'main\n')
    git(seed, 'add', '-A')
    git(seed, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'First')
    git(seed, 'remote', 'add', 'origin', origin)
    git(seed, 'push', '-q', 'origin', 'main')
    git(seed, 'checkout', '-q', '-b', 'v0.19')
    await writeFile(join(seed, 'RC.md'), 'release candidate\n')
    git(seed, 'add', '-A')
    git(seed, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'RC')
    git(seed, 'push', '-q', 'origin', 'v0.19')
    const work = join(dir, 'work')
    execFileSync('git', ['clone', '-q', origin, work])
    const rc = git(origin, 'rev-parse', 'v0.19')
    const main = git(origin, 'rev-parse', 'main')
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: work, log: () => {} }) as unknown as { makeWorktree: (card: { id: string; title: string; stage: string; base?: string }, repo: string, wanted: string) => Promise<string> }
    const onRc = await runner.makeWorktree({ id: 'card-rc', title: 'RC', stage: 'working', base: 'v0.19' }, work, join(dir, 'wt-rc'))
    assert.equal(git(onRc, 'rev-parse', 'HEAD'), rc)
    const onMain = await runner.makeWorktree({ id: 'card-main', title: 'Main', stage: 'working' }, work, join(dir, 'wt-main'))
    assert.equal(git(onMain, 'rev-parse', 'HEAD'), main)
    const missing = await runner.makeWorktree({ id: 'card-gone', title: 'Gone', stage: 'working', base: 'v9.99' }, work, join(dir, 'wt-gone'))
    assert.equal(git(missing, 'rev-parse', 'HEAD'), main, 'a branch this repo hasn’t: its default branch')
    await rm(dir, { recursive: true, force: true })
  })
})

describe('a card whose worktree folder already holds its branch', () => {
  it('carries on in it, as its agent left it, rather than failing to add a worktree over it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'card-there-'))
    const work = join(dir, 'work')
    execFileSync('git', ['init', '-q', '-b', 'main', work])
    await writeFile(join(work, 'README.md'), 'main\n')
    git(work, 'add', '-A')
    git(work, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'First')
    // Its agent cloned the repo into the card's folder itself, on the card's branch, and did work there.
    const there = join(dir, 'card', 'work')
    execFileSync('git', ['clone', '-q', work, there])
    git(there, 'checkout', '-q', '-b', 'binders/card-there')
    await writeFile(join(there, 'gcp.go'), 'package costest\n')
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: work, log: () => {} }) as unknown as { makeWorktree: (card: { id: string; title: string; stage: string }, repo: string, wanted: string) => Promise<string> }
    assert.equal(await runner.makeWorktree({ id: 'card-there', title: 'There', stage: 'working' }, work, there), there)
    assert.equal(git(there, 'rev-parse', '--abbrev-ref', 'HEAD'), 'binders/card-there')
    assert.equal(git(there, 'status', '--porcelain'), '?? gcp.go', 'its work as it was')
    // Its worktree, switched by its agent to a branch it named for its pull request: carried on in, on that branch.
    const named = join(dir, 'card-named', 'work')
    git(work, 'worktree', 'add', '-q', '-b', 'binders/card-named', named)
    git(named, 'checkout', '-q', '-b', 'v019/defender-chart-rofs')
    await writeFile(join(named, 'chart.yaml'), 'readOnlyRootFilesystem: true\n')
    assert.equal(await runner.makeWorktree({ id: 'card-named', title: 'Named', stage: 'working' }, work, named), named)
    assert.equal(git(named, 'rev-parse', '--abbrev-ref', 'HEAD'), 'v019/defender-chart-rofs')
    assert.equal(git(named, 'status', '--porcelain'), '?? chart.yaml')
    // On the default branch, its work would be pushed there: set aside, kept, and a fresh worktree on the card's branch.
    const onMain = join(dir, 'card-main', 'work')
    execFileSync('git', ['clone', '-q', work, onMain])
    await writeFile(join(onMain, 'notes.txt'), 'kept\n')
    assert.equal(await runner.makeWorktree({ id: 'card-main', title: 'Main', stage: 'working' }, work, onMain), onMain)
    assert.equal(git(onMain, 'rev-parse', '--abbrev-ref', 'HEAD'), 'binders/card-main')
    const kept = (await readdir(join(dir, 'card-main'))).filter((name) => name.startsWith('work.set-aside-'))
    assert.equal(kept.length, 1)
    assert.equal(await readFile(join(dir, 'card-main', kept[0], 'notes.txt'), 'utf8'), 'kept\n', 'what was there is kept')
    // Its worktree left on no branch, as an agent pinning another repo leaves it: moved aside as a worktree still.
    const pinned = join(dir, 'card-pinned', 'work')
    git(work, 'worktree', 'add', '-q', '--detach', pinned, 'main')
    assert.equal(await runner.makeWorktree({ id: 'card-pinned', title: 'Pinned', stage: 'working' }, work, pinned), pinned)
    assert.equal(git(pinned, 'rev-parse', '--abbrev-ref', 'HEAD'), 'binders/card-pinned')
    const movedAside = (await readdir(join(dir, 'card-pinned'))).find((name) => name.startsWith('work.set-aside-'))!
    assert.match(git(work, 'worktree', 'list'), new RegExp(`card-pinned/${movedAside.replace(/[.]/g, '\\.')}\\s`), 'still a worktree of the repo')
    // Files git no longer knows (a worktree whose repo forgot it): set aside the same way.
    const stale = join(dir, 'card-stale', 'work')
    await mkdir(stale, { recursive: true })
    await writeFile(join(stale, '.git'), 'gitdir: /nowhere/.git/worktrees/gone\n')
    await writeFile(join(stale, 'left.txt'), 'left\n')
    assert.equal(await runner.makeWorktree({ id: 'card-stale', title: 'Stale', stage: 'working' }, work, stale), stale)
    assert.equal(git(stale, 'rev-parse', '--abbrev-ref', 'HEAD'), 'binders/card-stale')
    await rm(dir, { recursive: true, force: true })
  })
})
