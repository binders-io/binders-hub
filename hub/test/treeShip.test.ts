import { createHash } from 'node:crypto'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { defaultRunner, resumeFor, type Agent, type Card } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'
import { failure, GitHubError } from '../src/github.ts'
import { SharedTrees, type ShipAs, type TreeGitHub } from '../src/sharedTrees.ts'
import { until } from './helpers.ts'

// A shared tree ships as one commit per part, in the order the parts finished: by the hub itself (as the binder's
// GitHub App) or by the runner of the person whose agent finished last, as the binder says. A part can be dropped, or
// worked again, its changes taken out of the tree.

const at = new Date().toISOString()
const you = { kind: 'user' as const, login: 'you' }
const make = (id: string, name: string): Agent => ({ id, name, provider: 'other', owner: 'you', repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner }, runnerSeen: { version: '0.21.0', parallel: 3, at } })
const base = 'a'.repeat(40)

/** GitHub, as the hub ships through it: what it was asked to make. */
function fakeGitHub(files: Record<string, string | null> = {}) {
  const made = { trees: [] as { base: string; entries: { path: string; content?: string; sha?: null }[] }[], commits: [] as { message: string; tree: string; parents: string[] }[], branch: '', branches: {} as Record<string, string>, moves: [] as string[], created: [] as boolean[], pulls: [] as { head: string; title: string }[] }
  // Trees are named by what's in them, as git's are: the same files on the same tree make the same tree.
  const treeAt = new Map<string, string>()
  const github: TreeGitHub = {
    treeOf: async (_repo, commit) => treeAt.get(commit) ?? 'tree-0',
    makeTree: async (_repo, treeBase, entries) => { made.trees.push({ base: treeBase, entries }); return `tree-${createHash('sha1').update(JSON.stringify([treeBase, entries])).digest('hex').slice(0, 8)}` },
    makeCommit: async (_repo, message, tree, parents) => { made.commits.push({ message, tree, parents }); treeAt.set(`commit-${made.commits.length}`, tree); return `commit-${made.commits.length}` },
    pointBranch: async (repo, branch, commit, exists) => { made.branch = `${branch}@${commit}`; made.branches[repo] = commit; made.moves.push(`${repo}@${commit}`); made.created.push(exists === false) },
    headOf: async (repo) => made.branches[repo],
    defaultBranch: async () => 'main',
    pullFor: async (repo, head, _base, title) => { made.pulls.push({ head, title }); const number = repo === 'org/lib' ? 43 : 42; return { number, url: `https://github.test/${repo}/pull/${number}` } },
    fileAt: async (_repo, path) => (path in files ? files[path] : null),
  }
  return { github, made }
}

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const close of closers) await close()
})

async function setUp(shipAs: ShipAs, gitHubFiles: Record<string, string | null> = {}) {
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: make('a1', 'One') }, { type: 'agent.put', agent: make('a2', 'Two') }])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  const fake = fakeGitHub(gitHubFiles)
  actions.trees = new SharedTrees(hub, new MemoryKV(), actions, { shipAs: () => shipAs, github: async () => fake.github, repoName: (r) => (r === 'org/app' ? 'Org/App' : r) })
  const parent = await actions.createCard(you, { binderId: 'b1', title: 'Feature flags', brief: 'Flags, end to end.' })
  const [front, back] = await actions.splitCard('you', parent.id, [{ title: 'The frontend', agent: 'One' }, { title: 'The backend', agent: 'Two' }], { shared: true })
  await actions.claim('a1', front.id)
  await actions.claim('a2', back.id)
  const trees = actions.trees
  await trees.join('a1', front.id, { 'Org/App': base })
  return { hub, actions, trees, parent, front, back, made: fake.made }
}

const of = (hub: Hub, id: string): Card => hub.state.cards.find((c) => c.id === id)!
const change = (path: string, base_v: number, content: string) => ({ repo: 'org/app', path, base_v, content })

describe('a shared tree’s ship plan', () => {
  it('is one commit per part, in the order they finished, each with its newest files, and ends where the tree is', async () => {
    const { actions, trees, parent, front, back } = await setUp('owner')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'front 1'), change('shared/types.ts', 0, 'types by front')])
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 0, 'back 1'), change('shared/types.ts', 1, 'types by back')])
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 1, 'front 2')])
    // The backend finishes first: its commit comes first.
    await actions.complete('a2', back.id, 'The API is in.')
    await new Promise((done) => setTimeout(done, 5))
    await actions.complete('a1', front.id, 'The page is in.')
    const plan = (await trees.plan(parent.id))['org/app']
    assert.equal(plan.base, base)
    assert.deepEqual(plan.commits.map((c) => [c.title, c.files.map((f) => `${f.path}=${f.content}`).sort()]), [
      ['The backend', ['api/flags.go=back 1', 'shared/types.ts=types by back']],
      ['The frontend', ['web/flags.ts=front 2']],
    ])
    assert.match(plan.commits[0].message, /^The backend\n\nThe API is in\.\n\nPart 1 of 2 of “Feature flags”/)
    // The last part's runner is given the plan with the tree to ship.
    const answer = await trees.finish('a1', front.id) as { ship: boolean; plan: unknown }
    assert.equal(answer.ship, true)
    assert.deepEqual(answer.plan, await trees.plan(parent.id))
  })
})

describe('a binder whose shared trees the hub ships', () => {
  it('ships as its GitHub App when the last part is done: a commit per part on the base, its branch, its pull request', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 0, 'api')])
    await actions.complete('a1', front.id, 'Page.')
    assert.deepEqual(await trees.finish('a1', front.id), { ship: false, waiting_for: ['The backend'] })
    await actions.complete('a2', back.id, 'API.')
    assert.deepEqual(await trees.finish('a2', back.id), { ship: false, shipping: 'the hub' })
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.commits.map((c) => c.parents), [[base], ['commit-1']])
    assert.deepEqual(made.trees.map((t) => t.entries.map((e) => e.path)), [['web/flags.ts'], ['api/flags.go']])
    assert.equal(made.branch, `binders/${parent.id}@commit-2`)
    assert.deepEqual(made.pulls, [{ head: `binders/${parent.id}`, title: 'Feature flags' }])
    assert.match(of(hub, parent.id).activity.at(-1)!.text, /as the binder’s GitHub App, one commit per part: Org\/App#42/)
    assert.equal(hub.state.pulls[0]?.id, 'Org/App#42')
  })

  it('drops a part, taking its changes out, and ships the rest without it', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub', { 'shared/types.ts': 'as on main' })
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page'), change('shared/types.ts', 0, 'front’s types')])
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 0, 'api')])
    await actions.complete('a1', front.id, 'Page.')
    await trees.finish('a1', front.id)
    await actions.release('a2', back.id, 'Not today').catch(() => undefined)
    // The backend is dropped: its file goes; the frontend's stay; the rest ships.
    await actions.dropPart('you', back.id)
    assert.equal(hub.state.cards.some((c) => c.id === back.id), false)
    assert.match(of(hub, parent.id).activity.find((a) => a.text.startsWith('Dropped'))!.text, /Its changes to api\/flags\.go are taken out of the tree/)
    await until(() => of(hub, parent.id).stage === 'review')
    const shipped = made.trees.flatMap((t) => t.entries)
    // api/flags.go was the backend's new file, never on GitHub: with it taken out there's nothing of it to ship.
    assert.equal(shipped.some((e) => e.path === 'api/flags.go'), false)
    assert.equal(shipped.find((e) => e.path === 'web/flags.ts')?.content, 'page')
  })

  it('leaves out a delete of a file its base never had, which GitHub refuses, and keeps one of a file it has', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub', { 'old/readme.md': 'on main' })
    const gone = (path: string, base_v: number) => ({ repo: 'org/app', path, base_v, deleted: true })
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page'), change('web/zz_scratch.test.ts', 0, 'a probe')])
    await trees.sync('a1', front.id, 0, [gone('web/zz_scratch.test.ts', 1), gone('old/readme.md', 0)])
    // The backend only made a cache and took it out again: it has nothing to commit.
    await trees.sync('a2', back.id, 0, [change('cache/stat-index.json', 0, '{}')])
    await trees.sync('a2', back.id, 0, [gone('cache/stat-index.json', 1)])
    await actions.complete('a2', back.id, 'Nothing.')
    await new Promise((done) => setTimeout(done, 5))
    await actions.complete('a1', front.id, 'Page.')
    await trees.finish('a1', front.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.trees.map((t) => t.entries.map((e) => `${e.path}${e.sha === null ? ' (deleted)' : ''}`).sort()), [['old/readme.md (deleted)', 'web/flags.ts']])
    assert.deepEqual(made.commits.map((c) => [c.message.split('\n')[0], c.parents]), [['The frontend', [base]]])
    assert.equal(made.branch, `binders/${parent.id}@commit-1`)
  })

  it('sends a tree whose checks failed back to the part that wrote the repo, in the tree opened again, and ships again keeping a repo that didn’t change', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await trees.join('a2', back.id, { 'org/lib': base })
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page'), { repo: 'org/lib', path: 'go.mod', base_v: 0, content: 'module lib' }])
    await trees.sync('a2', back.id, 0, [{ repo: 'org/lib', path: 'api/flags.go', base_v: 0, content: 'api' }])
    await actions.complete('a1', front.id, 'Page.')
    await trees.finish('a1', front.id)
    await new Promise((done) => setTimeout(done, 5))
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(Object.keys(made.branches).sort(), ['Org/App', 'org/lib'])
    const moved = made.moves.length
    // The library's checks fail, and the app's pass.
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/lib#43', fields: { head: 'b'.repeat(40), checks: [{ name: 'test', state: 'failed', url: 'https://github.test/runs/test' }] } })
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'Org/App#42', fields: { head: 'c'.repeat(40), checks: [{ name: 'test', state: 'passed' }] } })
    await actions.sendBackFailedChecks()
    assert.equal(of(hub, parent.id).stage, 'ready')
    assert.match(of(hub, parent.id).activity.at(-1)!.text, /^lib#43’s checks \(test\) failed\. Sent back to “The backend”, in its shared tree: it ships again when that part is done\.$/)
    assert.equal(of(hub, front.id).stage, 'live', 'the part that didn’t write the library stays done')
    const sentBack = of(hub, back.id)
    assert.equal(sentBack.stage, 'ready')
    assert.equal(sentBack.agentId, undefined)
    assert.equal(sentBack.meantFor, 'a2')
    assert.match(sentBack.activity.at(-1)!.text, /^The shared tree’s pull requests failed their checks: lib#43: test \(https:\/\/github\.test\/runs\/test\)\. Find out why/)
    assert.match(sentBack.activity.at(-1)!.text, /\(App#42 at cccccccccccc, lib#43 at bbbbbbbbbbbb\)/)
    // Its agent works it again in the tree; when it's done, the tree ships again: the library moves on, the app keeps its commits.
    await actions.claim('a2', back.id)
    await trees.join('a2', back.id, {})
    // The frontend had the library's go.mod; with every part done, the backend may change it now.
    const synced = await trees.sync('a2', back.id, 0, [{ repo: 'org/lib', path: 'api/flags.go', base_v: 1, content: 'api, fixed' }, { repo: 'org/lib', path: 'go.mod', base_v: 1, content: 'module lib // pinned' }])
    assert.deepEqual(synced.rejected, [])
    await actions.complete('a2', back.id, 'Fixed the test.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.moves.slice(moved).map((m) => m.split('@')[0]), ['org/lib'])
    assert.deepEqual(made.trees.at(-1)?.entries.map((e) => `${e.path}=${e.content}`).sort(), ['api/flags.go=api, fixed', 'go.mod=module lib // pinned'])
    // The same commit isn't sent back twice.
    await actions.sendBackFailedChecks()
    assert.equal(of(hub, parent.id).stage, 'review')
  })

  it('sends a tree in review back to its parts with a person’s words, each told its repos, to another agent when theirs is gone, and ships again to the same pull requests', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await hub.record({ kind: 'user', login: 'you' }, { type: 'agent.put', agent: make('a3', 'Three') })
    await trees.join('a2', back.id, { 'org/lib': base })
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await trees.sync('a2', back.id, 0, [{ repo: 'org/lib', path: 'api/flags.go', base_v: 0, content: 'api' }])
    await actions.complete('a1', front.id, 'Page.')
    await trees.finish('a1', front.id)
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    await assert.rejects(actions.sendBackFromReview('you', parent.id, ''), /Say what to change/)
    // The backend's agent was removed since.
    await hub.record({ kind: 'user', login: 'you' }, { type: 'agent.put', agent: { ...make('a2', 'Two'), revoked: true } })
    await assert.rejects(actions.sendBackFromReview('you', parent.id, 'x', 'Nobody'), /no agent called Nobody/)
    await actions.sendBackFromReview('you', parent.id, 'The Challenge found two things: the flag defaults to on (api/flags.go), and the page reads it wrong (web/flags.ts).')
    assert.equal(of(hub, parent.id).stage, 'ready')
    assert.match(of(hub, parent.id).activity.at(-1)!.text, /^@you sent it back to “The frontend”, “The backend”, in its shared tree/)
    const [frontNow, backNow] = [of(hub, front.id), of(hub, back.id)]
    assert.deepEqual([frontNow.stage, frontNow.meantFor, backNow.stage, backNow.meantFor], ['ready', 'a1', 'ready', undefined], 'each to its own agent while it’s here, else any')
    assert.match(frontNow.activity.at(-1)!.text, /^The Challenge found two things[\s\S]*Yours to fix in the shared tree: App#42 \(other parts were sent back/)
    assert.match(backNow.activity.at(-1)!.text, /Yours to fix in the shared tree: lib#43/)
    // A third agent takes the backend's part, fixes it in the tree, and the tree ships again to the same pull requests.
    await actions.claim('a3', back.id)
    await trees.join('a3', back.id, {})
    await trees.sync('a3', back.id, 0, [{ repo: 'org/lib', path: 'api/flags.go', base_v: 1, content: 'api, off by default' }])
    await actions.complete('a3', back.id, 'Off by default.')
    await trees.finish('a3', back.id)
    await actions.claim('a1', front.id)
    await trees.join('a1', front.id, {})
    await actions.complete('a1', front.id, 'Reads it right now.')
    await trees.finish('a1', front.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.pulls.map((p) => p.head).filter((h, i, all) => all.indexOf(h) === i), [`binders/${parent.id}`], 'the same branch, so the same pull requests')
    assert.equal(made.trees.at(-1)?.entries.find((e) => e.path === 'api/flags.go')?.content, 'api, off by default')
  })

  it('says it on the card when the hub no longer has the tree to send it back to', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    await actions.complete('a2', back.id, 'Nothing.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    // Fourteen days on, the tree is gone.
    actions.trees = new SharedTrees(hub, new MemoryKV(), actions, { shipAs: () => 'hub' })
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'Org/App#42', fields: { head: 'd'.repeat(40), checks: [{ name: 'lint', state: 'failed' }] } })
    await actions.sendBackFailedChecks()
    assert.equal(of(hub, parent.id).stage, 'review')
    assert.equal(of(hub, front.id).stage, 'live')
    assert.equal(of(hub, parent.id).activity.at(-1)!.text, 'App#42’s checks (lint) failed. The hub no longer has its shared tree to send it back to its parts: fix it on the branches.')
  })

  it('says which repo a ship failed in and which secrets GitHub found, so a person knows where to look', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    // GitHub's push protection, as it answers a ref update: paragraphs, and the kinds of secret, never the secret.
    const github = (actions.trees as unknown as { options: { github: () => Promise<TreeGitHub> } }).options.github
    const real = await github()
    real.pointBranch = async () => { throw new Error(failure({ message: 'Repository rule violations found\n\nSecret detected in content\n\n', metadata: { secret_scanning: { bypass_placeholders: [{ placeholder_id: 'p1', token_type: 'databricks_access_token' }, { placeholder_id: 'p2', token_type: 'databricks_access_token' }] } } }, 409)) }
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).activity.some((a) => a.text.startsWith('Every part is done, but')))
    assert.equal(of(hub, parent.id).activity.at(-1)!.text, 'Every part is done, but the shared tree couldn’t be shipped: Org/App: Repository rule violations found. Secret detected in content (secrets GitHub found: databricks_access_token). The tree is still on the hub for 14 days, and on the machine of each part. Ship it again from the card.')
    assert.equal(made.pulls.length, 0)
  })

  it('ships a repo as one commit when push protection refuses a part’s commit for a secret a later part took out', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    // The frontend wrote a fake token in a test; the backend, finishing later, took it out again.
    await trees.sync('a1', front.id, 0, [change('web/flags.test.ts', 0, 'const token = "SECRET"')])
    await actions.complete('a1', front.id, 'Page.')
    await new Promise((done) => setTimeout(done, 5))
    await trees.sync('a2', back.id, 0, [change('web/flags.test.ts', 1, 'const token = "S" + "ECRET"')])
    await actions.complete('a2', back.id, 'Took the literal out.')
    // GitHub reads every commit pushed: any history through the frontend's commit is refused, one commit of the end isn't.
    const github = await (actions.trees as unknown as { options: { github: () => Promise<TreeGitHub> } }).options.github()
    const point = github.pointBranch
    github.pointBranch = async (repo, branch, commit) => {
      const made1 = made.commits[Number(commit.split('-')[1]) - 1]
      if (made1.parents[0] !== base) throw new Error(failure({ message: 'Repository rule violations found\n\nSecret detected in content\n\n' }, 409))
      return point(repo, branch, commit)
    }
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    const last = made.commits.at(-1)!
    assert.deepEqual(last.parents, [base])
    assert.match(last.message, /^Feature flags\n\nShipped from a Binders shared tree of 2 parts, as one commit: GitHub's push protection refused a part's work/)
    assert.equal(made.branch, `binders/${parent.id}@commit-${made.commits.length}`)
    assert.deepEqual(made.trees.at(-1)!.entries.map((e) => `${e.path}=${e.content}`), ['web/flags.test.ts=const token = "S" + "ECRET"'], 'the one commit holds each file as it ends')
  })

  it('ships as one commit of the files as they end when GitHub refuses a part’s tree for a secret a later part took out', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.test.ts', 0, 'const token = "SECRET"'), change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    await new Promise((done) => setTimeout(done, 5))
    await trees.sync('a2', back.id, 0, [change('web/flags.test.ts', 1, 'const token = "S" + "ECRET"'), change('api/flags.go', 0, 'api')])
    await actions.complete('a2', back.id, 'Took the literal out.')
    // GitHub reads the files it's handed for a tree: the frontend's, with the secret, is refused.
    const github = await (actions.trees as unknown as { options: { github: () => Promise<TreeGitHub> } }).options.github()
    const makeTree = github.makeTree
    github.makeTree = async (repo, treeBase, entries) => {
      if (entries.some((e) => e.content?.includes('"SECRET"'))) throw new Error(failure({ message: 'Repository rule violations found\n\nSecret detected in content\n\n' }, 409))
      return makeTree(repo, treeBase, entries)
    }
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    const last = made.commits.at(-1)!
    assert.deepEqual(last.parents, [base])
    assert.match(last.message, /as one commit: GitHub's push protection refused a part's work that held a secret a later part took out/)
    assert.deepEqual(made.trees.at(-1)!.entries.map((e) => `${e.path}=${e.content}`).sort(), ['api/flags.go=api', 'web/flags.test.ts=const token = "S" + "ECRET"', 'web/flags.ts=page'])
    assert.equal(made.branch, `binders/${parent.id}@commit-${made.commits.length}`)
  })

  it('makes a branch the repo hasn’t got, and tries one commit when GitHub fails on its side making a part’s history', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    await new Promise((done) => setTimeout(done, 5))
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 0, 'api')])
    await actions.complete('a2', back.id, 'API.')
    // GitHub answers the first part's tree with a 500, once.
    const github = await (actions.trees as unknown as { options: { github: () => Promise<TreeGitHub> } }).options.github()
    const makeTree = github.makeTree
    let failed = false
    github.makeTree = async (repo, treeBase, entries) => {
      if (!failed && treeBase === 'tree-0' && entries.length === 1) { failed = true; throw new GitHubError(500, 'Something went wrong on our side and we cannot service your request.') }
      return makeTree(repo, treeBase, entries)
    }
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.commits.at(-1)!.parents, [base])
    assert.deepEqual(made.trees.at(-1)!.entries.map((e) => e.path).sort(), ['api/flags.go', 'web/flags.ts'])
    assert.deepEqual(made.created, [true], 'the branch was made, not first asked to move')
  })

  it('says GitHub’s status when it fails on its side, and the repo', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp('hub')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    const github = await (actions.trees as unknown as { options: { github: () => Promise<TreeGitHub> } }).options.github()
    github.makeTree = async () => { throw new GitHubError(502, 'Server Error') }
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).activity.some((a) => a.text.startsWith('Every part is done, but')))
    assert.match(of(hub, parent.id).activity.at(-1)!.text, /couldn’t be shipped: Org\/App: Server Error \(GitHub answered 502\)\./)
  })

  it('ships only the binder’s repos: what a tree holds in another is left out and said, and joining never lays it out', async () => {
    const { hub, actions, trees, parent, front, back, made } = await setUp('hub')
    // A machine offered a clone that isn't the binder's, and its antivirus took a file out of it, which got in.
    await trees.join('a2', back.id, { 'someone/side-project': base })
    await trees.sync('a2', back.id, 0, [{ repo: 'someone/side-project', path: 'poc/exploit.py', base_v: 0, deleted: true }])
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    // The binder lists its repos.
    await hub.record(you, { type: 'binder.put', binder: { id: 'b1', name: 'T', repos: ['Org/App'] } })
    const joined = await trees.join('a1', front.id, { 'someone/another': base })
    assert.deepEqual(Object.keys(joined.bases), ['org/app'], 'neither the old outside repo nor a newly offered one')
    assert.deepEqual(joined.files.map((f) => `${f.repo}:${f.path}`), ['org/app:web/flags.ts'])
    await actions.complete('a1', front.id, 'Page.')
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    await until(() => of(hub, parent.id).stage === 'review')
    assert.deepEqual(made.trees.flatMap((t) => t.entries.map((e) => e.path)), ['web/flags.ts'])
    assert.match(of(hub, parent.id).activity.at(-1)!.text, /Org\/App#42\. What it held in someone\/side-project was left out: it isn’t one of the binder’s repos\.$/)
  })

  it('works a part again: its files back as they were before it, the part in Ready, what another part changed since kept', async () => {
    const { hub, actions, trees, front, back } = await setUp('hub', { 'shared/types.ts': 'as on main' })
    await trees.sync('a1', front.id, 0, [change('shared/types.ts', 0, 'front’s types'), change('web/flags.ts', 0, 'page')])
    await trees.sync('a2', back.id, 0, [change('shared/types.ts', 1, 'both')])
    await actions.release('a1', front.id, 'Wrong approach').catch(() => undefined)
    const said = await actions.rerunPart('you', front.id)
    assert.deepEqual(said, { reverted: ['org/app:web/flags.ts'], kept: ['org/app:shared/types.ts'] })
    assert.equal(of(hub, front.id).stage, 'ready')
    // The other part hears the file went, with its next step.
    const heard = await trees.sync('a2', back.id, 0, [])
    assert.deepEqual((heard.changes.find((c) => c.path === 'web/flags.ts') as { deleted?: boolean } | undefined)?.deleted, true)
  })
})

describe('a team binder’s tree shipped again', () => {
  it('goes to a runner of an agent that worked a part, which gets the plan and ships it', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp('owner')
    await trees.sync('a1', front.id, 0, [change('web/flags.ts', 0, 'page')])
    await actions.complete('a1', front.id, 'Page.')
    await actions.complete('a2', back.id, 'API.')
    // The first ship failed.
    await trees.finish('a2', back.id)
    await trees.shipped('a2', back.id, { failed: 'GitHub was down' })
    assert.deepEqual(await actions.shipAgain('you', parent.id), { shipping: 'a runner of one of its parts' })
    assert.ok(of(hub, parent.id).shipWanted)
    const server = mcpServer(hub, actions, 'a1', { issueToken: async () => 'unused', publicUrl: 'http://hub.test' })
    const [ours, theirs] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'a1', version: '1' })
    await Promise.all([server.connect(theirs), client.connect(ours)])
    closers.push(() => client.close())
    const call = async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
    const job = JSON.parse(await call('wait_for_work', { ships: true, cards: false, timeout_seconds: 0 }))
    assert.deepEqual([job.kind, job.id], ['ship', parent.id])
    const plan = JSON.parse(await call('get_ship_plan', { id: parent.id }))
    assert.equal(plan.part, front.id)
    assert.equal(plan.plan['org/app'].commits.length, 1)
    await call('ship_shared_tree', { id: front.id, pull_requests: ['Org/App#7'] })
    assert.equal(of(hub, parent.id).stage, 'review')
    assert.equal(of(hub, parent.id).shipWanted, undefined)
  })
})

/** An agent's own tools on the hub, as its runner gives them to it. */
async function toolsOf(hub: Hub, actions: Actions, agentId: string) {
  const server = mcpServer(hub, actions, agentId, { issueToken: async () => 'unused', publicUrl: 'http://hub.test' })
  const [ours, theirs] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: agentId, version: '1' })
  await Promise.all([server.connect(theirs), client.connect(ours)])
  closers.push(() => client.close())
  return async (name: string, args: Record<string, unknown>) => ((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text
}

describe('a part that finds another part’s work wrong', () => {
  it('sends it back to its agent and waits, and carries on by itself when that part is done again', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp('hub')
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 0, 'answers 500')])
    await actions.complete('a2', back.id, 'API.')
    await trees.finish('a2', back.id)
    // The frontend's tests find the backend's defect: it's the backend's to fix.
    const call = await toolsOf(hub, actions, 'a1')
    const said = await call('send_back_part', { id: back.id, text: 'GET /flags answers 500 for a viewer: it should answer 200 with the flags.' })
    assert.match(said, /is sent back, in Ready for its agent\. Your part waits for it, blocked/)
    const sent = of(hub, back.id)
    assert.deepEqual([sent.stage, sent.agentId, sent.meantFor, sent.waitedOnBy, sent.partSentBack], ['ready', undefined, 'a2', [front.id], 1])
    assert.match(sent.activity.at(-1)!.text, /^GET \/flags answers 500 for a viewer[^]*\(Sent back by part “The frontend”, which waits for it/)
    assert.equal(of(hub, front.id).stage, 'blocked')
    assert.match(of(hub, front.id).needsYou!, /^Waiting for part “The backend”/)
    assert.equal(of(hub, parent.id).stage, 'ready', 'nothing ships while a part is out')
    // The backend can't send the frontend back while the frontend waits for it.
    await actions.claim('a2', back.id)
    await assert.rejects(actions.sendBackPart('a2', front.id, 'Your page is wrong too.'), /is waiting for your part/)
    // Fixed in the tree and done again: the frontend carries on by itself, told what changed.
    await trees.sync('a2', back.id, 0, [change('api/flags.go', 1, 'answers 200')])
    await actions.complete('a2', back.id, 'Fixed the 500: a viewer reads the flags.')
    const woken = of(hub, front.id)
    assert.deepEqual([woken.stage, woken.needsYou], ['working', undefined])
    assert.equal(woken.activity.at(-1)!.resume, true)
    assert.match(woken.activity.at(-1)!.text, /^“The backend” is done again: Fixed the 500: a viewer reads the flags\. Its changes are in the tree/)
    assert.equal(resumeFor(hub.state, hub.state.agents.find((a) => a.id === 'a1')!)?.id, front.id, 'its runner carries on with it')
    assert.equal(of(hub, back.id).waitedOnBy, undefined)
  })

  it('is what message_agent does about a finished part of its tree, even its own agent’s, and stops at three', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: make('a1', 'One') }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const parent = await actions.createCard(you, { binderId: 'b1', title: 'Roles', brief: 'Roles, end to end.' })
    const [tests, api] = await actions.splitCard('you', parent.id, [{ title: 'The tests', agent: 'One' }, { title: 'The API', agent: 'One' }], { shared: true })
    await actions.claim('a1', tests.id)
    await actions.claim('a1', api.id)
    await actions.complete('a1', api.id, 'API.')
    const call = await toolsOf(hub, actions, 'a1')
    // Its own agent, and finished: before, that was "That's you".
    assert.match(await call('message_agent', { to: 'One', card: api.id, text: 'A viewer gets 403 on /auth/me.' }), /was finished, so it’s sent back to Ready for its agent/)
    assert.deepEqual([of(hub, api.id).stage, of(hub, api.id).meantFor, of(hub, tests.id).stage], ['ready', 'a1', 'blocked'])
    // Three goes, then a person decides.
    await hub.record(you, { type: 'card.update', id: api.id, fields: { partSentBack: 3 } })
    await assert.rejects(actions.sendBackPart('a1', api.id, 'Still 403.', tests.id), /sent back three times already: ask a person/)
    // Not for a card that isn't one of the tree's parts.
    const other = await actions.createCard(you, { binderId: 'b1', title: 'Elsewhere', brief: '' })
    await assert.rejects(actions.sendBackPart('a1', other.id, 'Wrong.'), /isn’t a part of a shared tree/)
  })
})
