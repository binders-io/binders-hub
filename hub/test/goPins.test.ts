import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { defaultRunner, type Agent, type Card, type ChangeSet, type PullRequest } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { compareVersions, parseGoMod, pseudoCommit, siblingsOf, upstreamFirst, type GoPins, type PinAsk } from '../src/goPins.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Merger, type FileAs } from '../src/merger.ts'
import { SharedTrees, type TreeGitHub } from '../src/sharedTrees.ts'
import { GitHubError } from '../src/github.ts'
import { until } from './helpers.ts'

// Go modules across a change's repos (a service on a library): the hub ships the library first and pins it in the
// service at the commit it shipped, pins it again on the merge train at what the library merged as, and makes a go.mod
// both sides changed again with Go rather than sending it to an agent.

const lib = 'module example.test/lib\n\ngo 1.26\n'
const app = (lib: string) => `module example.test/app\n\ngo 1.26\n\nrequire (\n\texample.test/lib ${lib}\n\tgithub.com/other/thing v1.2.0 // indirect\n)\n`

describe('reading go.mod', () => {
  it('finds the module and what it requires, in one-line and block form, past comments and quotes', () => {
    const mod = parseGoMod('// top\nmodule "example.test/app" // here\n\ngo 1.26\nrequire example.test/one v1.0.0\nrequire (\n\texample.test/two v0.3.1-0.20261121102743-3a5122377982 // indirect\n)\n')
    assert.equal(mod.module, 'example.test/app')
    assert.deepEqual([...mod.requires], [['example.test/one', 'v1.0.0'], ['example.test/two', 'v0.3.1-0.20261121102743-3a5122377982']])
    assert.deepEqual(siblingsOf(mod, new Map([['example.test/two', 'org/two'], ['example.test/app', 'org/app']])), ['example.test/two'])
  })

  it('orders repos so a library comes before what requires it, and leaves the rest as they were', () => {
    const order = upstreamFirst([
      { repo: 'org/cli', goMod: parseGoMod('module example.test/cli\nrequire example.test/sdk v0.1.0\n') },
      { repo: 'org/docs' },
      { repo: 'org/sdk', goMod: parseGoMod('module example.test/sdk\nrequire example.test/shared v1.0.0\n') },
      { repo: 'org/shared', goMod: parseGoMod('module example.test/shared\n') },
    ])
    assert.deepEqual(order.map((r) => r.repo), ['org/docs', 'org/shared', 'org/sdk', 'org/cli'])
  })

  it('reads the commit a pseudo-version names, and compares versions as Go does', () => {
    assert.equal(pseudoCommit('v1.19.1-0.20261127162930-755f61fa4d63'), '755f61fa4d63')
    assert.equal(pseudoCommit('v0.0.0-20261127162930-755f61fa4d63'), '755f61fa4d63')
    assert.equal(pseudoCommit('v1.19.0'), undefined)
    assert.ok(compareVersions('v1.19.1-0.20261127162930-755f61fa4d63', 'v1.19.0') > 0)
    assert.ok(compareVersions('v1.19.1-0.20261127162930-755f61fa4d63', 'v1.19.1') < 0)
    assert.ok(compareVersions('v1.10.0', 'v1.9.3') > 0)
    assert.equal(compareVersions('v2.0.0+incompatible', 'v2.0.0'), 0)
  })
})

const at = new Date().toISOString()
const you = { kind: 'user' as const, login: 'you' }
const agent = (id: string, name: string): Agent => ({ id, name, provider: 'other', owner: 'you', repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner }, runnerSeen: { version: '0.21.0', parallel: 3, at } })
const base = 'b'.repeat(40)

/** GitHub with several repos, as the hub ships through it. */
function fakeGitHub(files: Record<string, string>) {
  const made = { commits: [] as { repo: string; message: string; tree: string; parents: string[] }[], branches: {} as Record<string, string>, moves: [] as string[], trees: {} as Record<string, { path: string; content?: string; sha?: null }[]> }
  const treeAt = new Map<string, string>()
  const github: TreeGitHub = {
    treeOf: async (_repo, commit) => treeAt.get(commit) ?? 'tree-0',
    makeTree: async (_repo, treeBase, entries) => {
      const sha = `tree-${createHash('sha1').update(JSON.stringify([treeBase, entries])).digest('hex').slice(0, 8)}`
      made.trees[sha] = entries
      return sha
    },
    makeCommit: async (repo, message, tree, parents) => {
      made.commits.push({ repo, message, tree, parents })
      const sha = `${repo.split('/')[1]}-${made.commits.length}`.padEnd(12, '0')
      treeAt.set(sha, tree)
      return sha
    },
    pointBranch: async (repo, _branch, commit) => { made.branches[repo] = commit; made.moves.push(`${repo}@${commit}`) },
    headOf: async (repo) => made.branches[repo],
    defaultBranch: async () => 'main',
    pullFor: async (repo) => ({ number: repo.endsWith('lib') ? 5 : 6, url: `https://github.test/${repo}/pull/${repo.endsWith('lib') ? 5 : 6}` }),
    fileAt: async (repo, path) => files[`${repo}:${path}`] ?? null,
  }
  return { github, made }
}

describe('a tree whose repos are a Go library and a service on it', () => {
  async function setUp(pins: (repo: string, commit: string, files: FileAs[], ask: PinAsk) => Promise<{ goMod: string; goSum: string | null; pinned: Record<string, string> }>, failing = 0) {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: agent('a1', 'One') }, { type: 'agent.put', agent: agent('a2', 'Two') }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const fake = fakeGitHub({ 'org/app:go.mod': app('v1.0.0'), 'org/app:go.sum': 'old sums\n', 'org/lib:go.mod': lib })
    // GitHub failing on its side the first times the library's go.mod is asked for.
    let fails = failing
    const fileAt = fake.github.fileAt
    fake.github.fileAt = async (repo, path, commit) => {
      if (repo === 'org/lib' && path === 'go.mod' && fails-- > 0) throw new GitHubError(500, 'Something went wrong on our side')
      return fileAt(repo, path, commit)
    }
    actions.trees = new SharedTrees(hub, new MemoryKV(), actions, { shipAs: () => 'hub', github: async () => fake.github, repoName: (r) => r, pins })
    actions.trees.goModRetryMs = 1
    const parent = await actions.createCard(you, { binderId: 'b1', title: 'Flags', brief: 'Flags, in the library and the service.' })
    // The service's part finishes first: without the hub's order, its repo would ship first.
    const [service, library] = await actions.splitCard('you', parent.id, [{ title: 'The service', agent: 'One' }, { title: 'The library', agent: 'Two' }], { shared: true })
    await actions.claim('a1', service.id)
    await actions.claim('a2', library.id)
    await actions.trees.join('a1', service.id, { 'org/app': base, 'org/lib': base })
    await actions.trees.sync('a1', service.id, 0, [{ repo: 'org/app', path: 'flags.go', base_v: 0, content: 'package app // uses lib.Flag' }, { repo: 'org/app', path: 'go.mod', base_v: 0, content: app('v1.0.1-0.20261121000000-aaaaaaaaaaaa') }])
    await actions.trees.sync('a2', library.id, 0, [{ repo: 'org/lib', path: 'flag.go', base_v: 0, content: 'package lib // Flag' }])
    const ship = async () => {
      await actions.complete('a1', service.id, 'Service.')
      await actions.trees.finish('a1', service.id)
      await new Promise((done) => setTimeout(done, 5))
      await actions.complete('a2', library.id, 'Library.')
      await actions.trees.finish('a2', library.id)
      await until(() => hub.state.cards.find((c) => c.id === parent.id)!.stage === 'review')
    }
    return { hub, actions, parent, made: fake.made, ship, service, library }
  }

  it('ships the library first, then the service with the library pinned at the commit it shipped as', async () => {
    const asked: { repo: string; commit: string; files: string[]; ask: PinAsk }[] = []
    const { hub, parent, made, ship } = await setUp(async (repo, commit, files, ask) => {
      asked.push({ repo, commit, files: files.map((f) => f.path).sort(), ask })
      return { goMod: app(`v1.0.1-0.20261128000000-${ask.pins[0].rev.slice(0, 12)}`), goSum: 'tidied sums\n', pinned: { 'example.test/lib': 'v1.0.1-0.20261128000000-lib-10000000' }, vendor: [{ path: 'vendor/modules.txt', content: '# example.test/lib\n' }, { path: 'vendor/example.test/old/old.go', deleted: true }] }
    })
    await ship()
    assert.deepEqual(made.moves.map((m) => m.split('@')[0]), ['org/lib', 'org/app'], 'the library ships first')
    const libCommit = made.branches['org/lib']
    assert.deepEqual(asked, [{ repo: 'org/app', commit: base, files: ['flags.go', 'go.mod'], ask: { pins: [{ module: 'example.test/lib', rev: libCommit }] } }])
    // The service: its part's commit, then the hub's pin on top, with go.mod and go.sum as Go made them.
    const appCommits = made.commits.filter((c) => c.repo === 'org/app')
    assert.deepEqual(appCommits.map((c) => c.message.split('\n')[0]), ['The service', 'Pin lib at this change\'s own commits'])
    const shaOf = (c: (typeof made.commits)[number]) => `${c.repo.split('/')[1]}-${made.commits.indexOf(c) + 1}`.padEnd(12, '0')
    assert.equal(appCommits[1].parents[0], shaOf(appCommits[0]))
    assert.deepEqual(made.trees[appCommits[1].tree].map((e) => `${e.path}=${e.sha === null ? '(deleted)' : e.content}`), [`go.mod=${app(`v1.0.1-0.20261128000000-${libCommit.slice(0, 12)}`)}`, 'go.sum=tidied sums\n', 'vendor/modules.txt=# example.test/lib\n', 'vendor/example.test/old/old.go=(deleted)'])
    assert.equal(made.branches['org/app'], shaOf(appCommits[1]))
    assert.match(hub.state.cards.find((c) => c.id === parent.id)!.activity.at(-1)!.text, /org\/app has lib pinned at the tree’s commit\./)
  })

  it('pins a module in a folder of a repo with no root module (a tool’s), in the same commit', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: agent('a1', 'One') }, { type: 'agent.put', agent: agent('a2', 'Two') }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const tool = 'module example.test/app/flags\n\nrequire example.test/lib v1.0.1-0.20261121000000-aaaaaaaaaaaa\n'
    const fake = fakeGitHub({ 'org/app:scripts/flags/go.mod': tool, 'org/lib:go.mod': lib })
    const listed: string[] = []
    ;(fake.github as unknown as { goModPaths: (repo: string, commit: string) => Promise<string[]> }).goModPaths = async (repo) => {
      listed.push(repo)
      return repo === 'org/app' ? ['scripts/flags/go.mod'] : []
    }
    const asked: { repo: string; ask: PinAsk }[] = []
    actions.trees = new SharedTrees(hub, new MemoryKV(), actions, {
      shipAs: () => 'hub', github: async () => fake.github, repoName: (r) => r,
      pins: async (repo, _commit, _files, ask) => {
        asked.push({ repo, ask })
        return { goMod: null, goSum: null, pinned: { 'example.test/lib': `v1.0.1-0.20261128000000-${ask.pins[0].rev.slice(0, 12)}` }, vendor: [{ path: 'scripts/flags/go.mod', content: `pinned at ${ask.pins[0].rev.slice(0, 12)}\n` }, { path: 'scripts/flags/go.sum', content: 'tidied\n' }] }
      },
    })
    const parent = await actions.createCard(you, { binderId: 'b1', title: 'Flags', brief: 'A flag, in the library and the tool.' })
    const [toolPart, library] = await actions.splitCard('you', parent.id, [{ title: 'The tool', agent: 'One' }, { title: 'The library', agent: 'Two' }], { shared: true })
    await actions.claim('a1', toolPart.id)
    await actions.claim('a2', library.id)
    await actions.trees.join('a1', toolPart.id, { 'org/app': base, 'org/lib': base })
    await actions.trees.sync('a1', toolPart.id, 0, [{ repo: 'org/app', path: 'scripts/flags/check.go', base_v: 0, content: 'package main // checks lib.Flags' }])
    await actions.trees.sync('a2', library.id, 0, [{ repo: 'org/lib', path: 'flag.go', base_v: 0, content: 'package lib // Flag' }])
    await actions.complete('a2', library.id, 'Library.')
    await actions.trees.finish('a2', library.id)
    await actions.complete('a1', toolPart.id, 'Tool.')
    await actions.trees.finish('a1', toolPart.id)
    await until(() => hub.state.cards.find((c) => c.id === parent.id)!.stage === 'review')
    const libCommit = fake.made.branches['org/lib']
    assert.deepEqual(asked, [{ repo: 'org/app', ask: { pins: [{ module: 'example.test/lib', rev: libCommit }] } }])
    const appCommits = fake.made.commits.filter((c) => c.repo === 'org/app')
    assert.deepEqual(appCommits.map((c) => c.message.split('\n')[0]), ['The tool', 'Pin lib at this change\'s own commits'])
    assert.deepEqual(fake.made.trees[appCommits[1].tree].map((e) => e.path), ['scripts/flags/go.mod', 'scripts/flags/go.sum'], 'no root go.mod written')
  })

  it('asks GitHub for a go.mod again when it fails on its side, and says so when it still can’t', async () => {
    const pins = async (_repo: string, _commit: string, _files: FileAs[], ask: PinAsk) => ({ goMod: app(`v1.0.1-0.20261128000000-${ask.pins[0].rev.slice(0, 12)}`), goSum: 'tidied sums\n', pinned: {} })
    const once = await setUp(pins, 1)
    await once.ship()
    assert.deepEqual(once.made.moves.map((m) => m.split('@')[0]), ['org/lib', 'org/app'], 'read on the second ask: ordered and pinned')
    assert.ok(once.made.commits.some((c) => c.message.startsWith('Pin lib')))
    const twice = await setUp(pins, 2)
    await twice.ship()
    assert.equal(twice.made.commits.some((c) => c.message.startsWith('Pin')), false)
    assert.match(twice.hub.state.cards.find((c) => c.id === twice.parent.id)!.activity.at(-1)!.text, /org\/lib’s go\.mod couldn’t be read from GitHub \(GitHub answered 500\), so its Go modules weren’t pinned: ship it again from the card\./)
  })

  it('ships anyway when Go can’t pin, and says why', async () => {
    const { hub, parent, made, ship } = await setUp(async () => { throw new Error('go get failed: unknown revision') })
    await ship()
    assert.deepEqual(made.moves.map((m) => m.split('@')[0]), ['org/lib', 'org/app'])
    assert.equal(made.commits.some((c) => c.message.startsWith('Pin')), false)
    assert.match(hub.state.cards.find((c) => c.id === parent.id)!.activity.at(-1)!.text, /org\/app’s go\.mod couldn’t be pinned at the tree’s lib: go get failed: unknown revision\./)
  })

  it('shipped again with the library unchanged, moves neither branch: the pin is the same', async () => {
    const pins = async (_repo: string, _commit: string, _files: FileAs[], ask: PinAsk) => ({ goMod: app(`v1.0.1-0.20261128000000-${ask.pins[0].rev.slice(0, 12)}`), goSum: 'tidied sums\n', pinned: {} })
    const { hub, actions, parent, made, ship } = await setUp(pins)
    await ship()
    const moves = made.moves.length
    const shipped = () => hub.state.cards.find((c) => c.id === parent.id)!.activity.filter((a) => a.kind === 'completed').length
    await actions.trees.reopen(parent.id, [])
    await actions.trees.shipAgain('you', parent.id)
    await until(() => shipped() === 2)
    assert.equal(made.moves.length, moves, 'same files on both branches: nothing moved')
  })
})

/** Go, as the merger runs it: what it was asked, and a go.mod made from the base's with what was kept. */
function fakeGo() {
  const asked: PinAsk[] = []
  const go = {
    available: async () => true,
    pin: async (dir: string, ask: PinAsk) => {
      asked.push(ask)
      const keep = [...(ask.keep ?? [])].map(([p, v]) => `require ${p} ${v}\n`).join('')
      const pins = ask.pins.map((p) => `require ${p.module} v0.0.0-20261128000000-${p.rev.slice(0, 12)}\n`).join('')
      writeFileSync(join(dir, 'go.mod'), `${readFileSync(join(dir, 'go.mod'), 'utf8')}${keep}${pins}`)
      writeFileSync(join(dir, 'go.sum'), 'tidied\n')
      // go mod vendor, for a module that vendors: the list made again, the pinned module's files in, the old one's out.
      if (existsSync(join(dir, 'vendor', 'modules.txt'))) {
        writeFileSync(join(dir, 'vendor', 'modules.txt'), `# ${ask.pins.map((p) => p.module).join(' ')}\n`)
        mkdirSync(join(dir, 'vendor', 'example.test', 'lib'), { recursive: true })
        writeFileSync(join(dir, 'vendor', 'example.test', 'lib', 'lib.go'), 'package lib\n')
        rmSync(join(dir, 'vendor', 'example.test', 'old'), { recursive: true, force: true })
      }
      return Object.fromEntries(ask.pins.map((p) => [p.module, `v0.0.0-20261128000000-${p.rev.slice(0, 12)}`]))
    },
  }
  return { go: go as unknown as GoPins, asked }
}

describe('a pull request whose go.mod both it and main changed', () => {
  it('is brought up to date by the hub: main’s go.mod, what it required at a newer version kept, then tidied', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'gopins-remote-'))
    const work = mkdtempSync(join(tmpdir(), 'gopins-work-'))
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@binders.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd }).toString()
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    git(work, 'init', '-q', '-b', 'main')
    const mod = (lines: string) => writeFileSync(join(work, 'go.mod'), `module example.test/app\n\ngo 1.26\n\n${lines}`)
    mod('require example.test/lib v1.0.0\nrequire example.test/kit v1.1.0\n'); writeFileSync(join(work, 'go.sum'), 'start\n'); writeFileSync(join(work, 'app.go'), 'package app\n')
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'main')
    // The pull request pins lib at its tree's commit and needs a newer kit; main pinned lib at another change's.
    git(work, 'checkout', '-q', '-b', 'binders/card-2')
    mod('require example.test/lib v1.0.1-0.20261127000000-bbbbbbbbbbbb\nrequire example.test/kit v1.2.0\n'); writeFileSync(join(work, 'go.sum'), 'pr\n'); writeFileSync(join(work, 'flags.go'), 'package app\n')
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'flags'); git(work, 'push', '-q', 'origin', 'binders/card-2')
    git(work, 'checkout', '-q', 'main')
    mod('require example.test/lib v1.0.1-0.20261126000000-aaaaaaaaaaaa\nrequire example.test/kit v1.1.0\n'); writeFileSync(join(work, 'go.sum'), 'main\n')
    git(work, 'commit', '-qam', 'another change'); git(work, 'push', '-q', 'origin', 'main')

    const { go, asked } = fakeGo()
    const merger = new Merger({ dir: mkdtempSync(join(tmpdir(), 'gopins-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' }, go })
    const result = await merger.pullBaseInto('org/app', 'main', 'binders/card-2')
    assert.deepEqual(result, { pushed: true, kept: ['go.mod', 'go.sum'], left: [] })
    // Kept: the newer kit and the pull request's lib (newer than main's); Go made the rest.
    assert.deepEqual([...(asked[0].keep ?? [])], [['example.test/lib', 'v1.0.1-0.20261127000000-bbbbbbbbbbbb'], ['example.test/kit', 'v1.2.0']])
    const merged = git(remote, 'show', 'binders/card-2:go.mod')
    assert.match(merged, /^module example\.test\/app\n\ngo 1\.26\n\nrequire example\.test\/lib v1\.0\.1-0\.20261126000000-aaaaaaaaaaaa\n/)
    assert.equal(git(remote, 'show', 'binders/card-2:go.sum'), 'tidied\n')
    assert.equal(git(remote, 'show', 'binders/card-2:flags.go'), 'package app\n')
    assert.match(git(remote, 'log', '-1', '--format=%B', 'binders/card-2'), /Both sides changed go\.mod, go\.sum: made again from main's/)
  })

  it('pins a branch again and pushes, only when that changes it', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'gopins-remote-'))
    const work = mkdtempSync(join(tmpdir(), 'gopins-work-'))
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@binders.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd }).toString()
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    git(work, 'init', '-q', '-b', 'binders/card-3')
    writeFileSync(join(work, 'go.mod'), 'module example.test/app\n\nrequire example.test/lib v0.0.0-20261101000000-aaaaaaaaaaaa\n')
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'binders/card-3')
    const { go } = fakeGo()
    const merger = new Merger({ dir: mkdtempSync(join(tmpdir(), 'gopins-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' }, go })
    const pinned = await merger.repin('org/app', 'binders/card-3', { pins: [{ module: 'example.test/lib', rev: 'c'.repeat(40) }] }, 'Pin lib at what merged')
    assert.deepEqual(pinned, { pushed: true, pinned: { 'example.test/lib': 'v0.0.0-20261128000000-cccccccccccc' } })
    assert.match(git(remote, 'show', 'binders/card-3:go.mod'), /require example\.test\/lib v0\.0\.0-20261128000000-cccccccccccc/)
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'binders/card-3').trim(), 'Pin lib at what merged')
  })
})

describe('a Go module that vendors what it requires', () => {
  it('has vendor/ made again with its pins: in what a tree ships, and in a branch pinned again', async () => {
    const remote = mkdtempSync(join(tmpdir(), 'gopins-remote-'))
    const work = mkdtempSync(join(tmpdir(), 'gopins-work-'))
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@binders.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd }).toString()
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    git(work, 'init', '-q', '-b', 'main')
    writeFileSync(join(work, 'go.mod'), 'module example.test/cli\n\nrequire example.test/lib v0.0.0-20261101000000-aaaaaaaaaaaa\n')
    mkdirSync(join(work, 'vendor', 'example.test', 'old'), { recursive: true })
    writeFileSync(join(work, 'vendor', 'modules.txt'), '# example.test/old\n')
    writeFileSync(join(work, 'vendor', 'example.test', 'old', 'old.go'), 'package old\n')
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'main')
    git(work, 'push', '-q', 'origin', 'main:binders/card-4')
    const base = git(work, 'rev-parse', 'HEAD').trim()
    const { go } = fakeGo()
    const merger = new Merger({ dir: mkdtempSync(join(tmpdir(), 'gopins-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' }, go })
    const ask = { pins: [{ module: 'example.test/lib', rev: 'd'.repeat(40) }] }
    const made = await merger.goPinsAt('org/cli', base, [{ path: 'cmd.go', content: 'package main\n' }], ask)
    assert.deepEqual(made.vendor.map((f) => `${f.path}${f.deleted ? ' (deleted)' : `=${f.content}`}`).sort(), ['vendor/example.test/lib/lib.go=package lib\n', 'vendor/example.test/old/old.go (deleted)', 'vendor/modules.txt=# example.test/lib\n'])
    const pinned = await merger.repin('org/cli', 'binders/card-4', ask, 'Pin lib at what merged')
    assert.equal(pinned.pushed, true)
    assert.equal(git(remote, 'show', 'binders/card-4:vendor/modules.txt'), '# example.test/lib\n')
    assert.equal(git(remote, 'show', 'binders/card-4:vendor/example.test/lib/lib.go'), 'package lib\n')
    assert.throws(() => git(remote, 'show', 'binders/card-4:vendor/example.test/old/old.go'))
  })
})

describe('a change set’s merge train with a Go library and a service on it', () => {
  async function setUp(fields: { libState: PullRequest['state']; pinnedTree: string; mainTree: string }) {
    const pull = (id: string, repo: string, number: number, extra: Partial<PullRequest> = {}): PullRequest => ({ id, repo, number, title: id, branch: 'binders/card-1', state: 'open', files: [], checks: [], head: `${repo.split('/')[1]}-head`, cardId: 'card-1', ...extra } as unknown as PullRequest)
    const set: ChangeSet = { id: 'set-1', binderId: 'b1', number: 1, title: 'Flags', summary: '', state: 'merging', prIds: ['org/lib#5', 'org/app#6'], noteIds: [] } as unknown as ChangeSet
    const card: Card = { id: 'card-1', title: 'Flags', binderId: 'b1', brief: '', doneWhen: '', size: 'M', stage: 'review', waitsFor: [], activity: [], updatedAt: at } as unknown as Card
    const hub = new Hub(new MemoryLog())
    await hub.start([
      { type: 'binder.put', binder: { id: 'b1', name: 'T' } },
      { type: 'card.put', card },
      { type: 'pr.put', pull: pull('org/lib#5', 'org/lib', 5, { state: fields.libState }) },
      { type: 'pr.put', pull: pull('org/app#6', 'org/app', 6) },
      { type: 'set.put', set },
    ])
    const files: Record<string, string> = { 'org/lib:go.mod': lib, 'org/app:go.mod': app('v1.0.1-0.20261127000000-111111111111') }
    const github = {
      fileAt: async (repo: string, path: string) => files[`${repo}:${path}`] ?? null,
      pull: async (repo: string, number: number) => ({ number, base: 'main', headSha: `${repo.split('/')[1]}-head`, branch: 'binders/card-1' }),
      headOf: async () => '2222222222222222222222222222222222222222',
      get: async () => ({ commit: { tree: { sha: fields.pinnedTree } } }),
      treeOf: async () => fields.mainTree,
    }
    const actions = new Actions(hub, { forRepo: async () => github, asUser: () => undefined } as never)
    const repinned: { repo: string; branch: string; ask: PinAsk; message: string }[] = []
    actions.merger = { pinsGo: async () => true, repin: async (repo: string, branch: string, ask: PinAsk, message: string) => { repinned.push({ repo, branch, ask, message }); return { pushed: true, pinned: {} } } } as unknown as Merger
    const wait = (actions as unknown as { pinForTrain: (s: ChangeSet, p: PullRequest, h: string, b: string) => Promise<string | undefined> }).pinForTrain.bind(actions)
    const appPull = hub.state.pulls.find((p) => p.id === 'org/app#6')!
    return { hub, wait: () => wait(set, appPull, 'app-head', 'binders/card-1'), repinned }
  }

  it('merges the service after the library', async () => {
    const { wait, repinned } = await setUp({ libState: 'open', pinnedTree: 't1', mainTree: 't2' })
    assert.equal(await wait(), 'merges after lib#5, whose Go module it requires')
    assert.equal(repinned.length, 0)
  })

  it('once the library merged, pins the service at what main is at, and its checks run again', async () => {
    const { hub, wait, repinned } = await setUp({ libState: 'merged', pinnedTree: 't1', mainTree: 't2' })
    assert.equal(await wait(), 'pinned lib again at what merged; checks running again')
    assert.deepEqual(repinned.map((r) => [r.repo, r.branch, r.ask.pins]), [['org/app', 'binders/card-1', [{ module: 'example.test/lib', rev: '2222222222222222222222222222222222222222' }]]])
    assert.match(repinned[0].message, /^Pin lib at what merged\n\nexample\.test\/lib at org\/lib's main \(222222222222\): lib#5 merged with change set #1\./)
    assert.match(hub.state.cards.find((c) => c.id === 'card-1')!.activity.at(-1)!.text, /Pinned lib in app#6 at what lib#5 merged as/)
  })

  it('leaves the pin when what merged has the same files as the commit it’s pinned at', async () => {
    const { wait, repinned } = await setUp({ libState: 'merged', pinnedTree: 'same', mainTree: 'same' })
    assert.equal(await wait(), undefined)
    assert.equal(repinned.length, 0)
  })
})

describe('a Go module in a folder of a repo (a tool’s), besides or instead of the root’s', () => {
  function repoWith(files: Record<string, string>, branch = 'binders/card-5') {
    const remote = mkdtempSync(join(tmpdir(), 'gopins-remote-'))
    const work = mkdtempSync(join(tmpdir(), 'gopins-work-'))
    const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@binders.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd }).toString()
    git(remote, 'init', '-q', '--bare', '-b', 'main')
    git(work, 'init', '-q', '-b', 'main')
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(work, dirname(path)), { recursive: true })
      writeFileSync(join(work, path), text)
    }
    git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'main', `main:${branch}`)
    return { remote, git, base: git(work, 'rev-parse', 'HEAD').trim() }
  }
  const lib = { module: 'example.test/lib', rev: 'e'.repeat(40) }
  const other = { module: 'example.test/other', rev: 'f'.repeat(40) }

  it('is pinned at what it requires, with the root’s at what it requires, and the rest left alone', async () => {
    const { remote, base } = repoWith({
      'go.mod': 'module example.test/platform\n\nrequire example.test/other v1.0.0\n',
      'scripts/flags/go.mod': 'module example.test/platform/flags\n\nrequire example.test/lib v0.0.0-20261101000000-aaaaaaaaaaaa\n',
      'tools/lint/go.mod': 'module example.test/platform/lint\n',
      'vendor/example.test/x/go.mod': 'module example.test/x\n\nrequire example.test/lib v1.0.0\n',
      'scripts/flags/testdata/go.mod': 'module example.test/fixture\n\nrequire example.test/lib v1.0.0\n',
    })
    const { go, asked } = fakeGo()
    const merger = new Merger({ dir: mkdtempSync(join(tmpdir(), 'gopins-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' }, go })
    const made = await merger.goPinsAt('org/platform', base, [], { pins: [lib, other] })
    assert.deepEqual(asked.map((a) => a.pins.map((p) => p.module)), [['example.test/other'], ['example.test/lib']], 'the root first, each with what it requires; not a vendored or test-data module, nor one requiring neither')
    assert.match(made.goMod!, /require example\.test\/other v0\.0\.0-20261128000000-ffffffffffff/)
    assert.deepEqual(made.vendor.map((f) => f.path).sort(), ['scripts/flags/go.mod', 'scripts/flags/go.sum'])
    assert.match(made.vendor.find((f) => f.path === 'scripts/flags/go.mod')!.content!, /require example\.test\/lib v0\.0\.0-20261128000000-eeeeeeeeeeee/)
    assert.deepEqual(Object.keys(made.pinned).sort(), ['example.test/lib', 'example.test/other'])
  })

  it('is pinned in a repo with no root module, and a branch pinned again pushes the folder’s go.mod', async () => {
    const { remote, git, base } = repoWith({
      'README.md': 'charts and scripts\n',
      'scripts/flags/go.mod': 'module example.test/platform/flags\n\nrequire example.test/lib v0.0.0-20261101000000-aaaaaaaaaaaa\n',
    })
    const { go } = fakeGo()
    const merger = new Merger({ dir: mkdtempSync(join(tmpdir(), 'gopins-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' }, go })
    const made = await merger.goPinsAt('org/platform', base, [{ path: 'scripts/flags/main.go', content: 'package main\n' }], { pins: [lib] })
    assert.equal(made.goMod, null)
    assert.deepEqual(made.vendor.map((f) => f.path).sort(), ['scripts/flags/go.mod', 'scripts/flags/go.sum'], 'what the tree changed itself isn’t Go’s')
    const again = await merger.repin('org/platform', 'binders/card-5', { pins: [lib, other] }, (pinned) => `Pin ${Object.keys(pinned).join(', ')}`)
    assert.deepEqual(again, { pushed: true, pinned: { 'example.test/lib': 'v0.0.0-20261128000000-eeeeeeeeeeee' } })
    assert.match(git(remote, 'show', 'binders/card-5:scripts/flags/go.mod'), /require example\.test\/lib v0\.0\.0-20261128000000-eeeeeeeeeeee/)
    assert.equal(git(remote, 'log', '-1', '--format=%s', 'binders/card-5').trim(), 'Pin example.test/lib', 'named for what was pinned, not all it was asked')
  })
})
