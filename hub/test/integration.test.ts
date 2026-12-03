import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { Merger, type Integrated } from '../src/merger.ts'
import { integrationBranch } from '../src/actions/changeSets.ts'
import { Webhooks } from '../src/webhooks.ts'
import type { PinAsk } from '../src/goPins.ts'
import type { Card, ChangeSet, PullRequest } from '../../shared/work.ts'

// A change set's pull requests merged together before it's approved: in each repo one branch, the same name in every
// repo, with the set's pull requests merged in order and what has one right answer settled; Go modules of the set's
// repos pinned at what's integrated; a pull request from it, checked as one. What can't be merged goes to one card. A
// set integrated cleanly merges its integration pull requests, and the pull requests in them with them.

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@binders.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], { cwd }).toString()

/** A repo on a bare remote with main and a branch for each pull request, each changing files from main. */
function remoteWith(branches: Record<string, Record<string, string>>) {
  const remote = mkdtempSync(join(tmpdir(), 'integrate-remote-'))
  const work = mkdtempSync(join(tmpdir(), 'integrate-work-'))
  git(remote, 'init', '-q', '--bare')
  git(work, 'init', '-q')
  writeFileSync(join(work, 'routes.txt'), 'home\n')
  writeFileSync(join(work, 'seed.txt'), 'admin: all\n')
  git(work, 'add', '.'); git(work, 'commit', '-q', '-m', 'start'); git(work, 'remote', 'add', 'origin', remote); git(work, 'push', '-q', 'origin', 'main')
  for (const [branch, files] of Object.entries(branches)) {
    git(work, 'checkout', '-q', '-B', branch, 'main')
    for (const [path, text] of Object.entries(files)) writeFileSync(join(work, path), text)
    git(work, 'commit', '-qam', branch); git(work, 'push', '-q', 'origin', branch)
  }
  git(work, 'checkout', '-q', 'main')
  return { remote, work }
}

const merger = (remote: string) => new Merger({ dir: mkdtempSync(join(tmpdir(), 'integrate-repos-')), access: async () => ({ url: remote, token: 'unused' }), author: { name: 'Hub', email: 'hub@binders.invalid' } })

describe('a repo’s part of a change set merged together', () => {
  const branches = {
    'binders/card-1': { 'routes.txt': 'home\nprojects\n' },
    'binders/card-2': { 'routes.txt': 'home\ncosts\n' },
    'binders/card-3': { 'seed.txt': 'admin: all, roles viewer\n' },
    'binders/card-4': { 'seed.txt': 'admin: everything but billing\n' },
  }
  const pulls = Object.keys(branches).map((branch, i) => ({ id: `org/app#${i + 1}`, branch }))

  it('merges the set’s pull requests in order into one branch, keeps both sides’ additions, and leaves out one that conflicts', async () => {
    const { remote } = remoteWith(branches)
    const done = await merger(remote).integrate('org/app', { base: 'main', branch: 'binders/integrate/set-1', pulls })
    assert.deepEqual(done.merged, ['org/app#1', 'org/app#2', 'org/app#3'])
    assert.deepEqual(done.settled, ['routes.txt'], 'both added a route at the same place: both kept')
    assert.deepEqual(done.conflicts, [{ prId: 'org/app#4', files: ['seed.txt'] }])
    assert.equal(done.pushed, true)
    assert.equal(git(remote, 'show', 'binders/integrate/set-1:routes.txt'), 'home\ncosts\nprojects\n', 'both kept (what comes in goes first, as the train settles a base into a branch)')
    assert.equal(git(remote, 'show', 'binders/integrate/set-1:seed.txt'), 'admin: all, roles viewer\n', 'the one that conflicts isn’t in it')
    assert.equal(git(remote, 'rev-parse', 'binders/integrate/set-1').trim(), done.head)
  })

  it('carries on from what’s there: an agent’s resolution stays, nothing new moves nothing, and main’s newer commits come in', async () => {
    const { remote, work } = remoteWith(branches)
    const hub = merger(remote)
    const first = await hub.integrate('org/app', { base: 'main', branch: 'binders/integrate/set-1', pulls })
    assert.equal(first.conflicts.length, 1)
    // An agent merges the one left out, resolving it, and pushes to the integration branch.
    git(work, 'fetch', '-q', 'origin')
    git(work, 'checkout', '-q', '-B', 'resolve', 'origin/binders/integrate/set-1')
    try { git(work, 'merge', '-q', 'origin/binders/card-4') } catch { /* the conflict, resolved below */ }
    writeFileSync(join(work, 'seed.txt'), 'admin: everything but billing, roles viewer\n')
    git(work, 'add', 'seed.txt'); git(work, 'commit', '-q', '--no-edit'); git(work, 'push', '-q', 'origin', 'HEAD:binders/integrate/set-1')
    const resolved = git(work, 'rev-parse', 'HEAD').trim()
    const again = await hub.integrate('org/app', { base: 'main', branch: 'binders/integrate/set-1', pulls })
    assert.deepEqual(again.merged, pulls.map((p) => p.id))
    assert.deepEqual(again.conflicts, [])
    assert.equal(again.pushed, false, 'everything was in already')
    assert.equal(again.head, resolved)
    // main moves on: integrated again, it comes in, and the resolution stays.
    git(work, 'checkout', '-q', 'main'); writeFileSync(join(work, 'README'), 'hello\n'); git(work, 'add', 'README'); git(work, 'commit', '-q', '-m', 'readme'); git(work, 'push', '-q', 'origin', 'main')
    const third = await hub.integrate('org/app', { base: 'main', branch: 'binders/integrate/set-1', pulls })
    assert.equal(third.pushed, true)
    assert.equal(git(remote, 'show', 'binders/integrate/set-1:README'), 'hello\n')
    assert.equal(git(remote, 'show', 'binders/integrate/set-1:seed.txt'), 'admin: everything but billing, roles viewer\n')
  })
})

const at = '2026-12-01T10:00:00.000Z'
const lib = 'module example.test/lib\n\ngo 1.26\n'
const app = 'module example.test/app\n\ngo 1.26\n\nrequire example.test/lib v1.0.1-0.20261201000000-111111111111\n'

/** A hub with a set of a library's pull request and two of a service on it, a live agent with the work, and stand-ins. */
async function setUp(state: ChangeSet['state'] = 'review', integration?: ChangeSet['integration']) {
  const pull = (id: string, repo: string, number: number, extra: Partial<PullRequest> = {}): PullRequest => ({ id, repo, number, title: id, branch: `binders/card-${number}`, url: `https://github.test/${repo}/pull/${number}`, state: 'open', files: [], checks: [{ name: 'ci', state: 'passed' }], head: `${repo.split('/')[1]}-${number}-head`, cardId: `card-${number}`, ...extra })
  const card = (n: number): Card => ({ id: `card-${n}`, title: `Work ${n}`, binderId: 'b1', brief: '', doneWhen: '', size: 'M', stage: 'review', waitsFor: [], activity: [], createdAt: at, createdBy: 'ana', updatedAt: at, meantFor: 'agent-1' })
  const set: ChangeSet = { id: 'set-1', binderId: 'b1', number: 1, title: 'V1', summary: '', state, prIds: ['org/lib#5', 'org/app#6', 'org/app#7'], noteIds: [], ...(integration ? { integration } : {}) }
  const hub = new Hub(new MemoryLog())
  await hub.start([
    { type: 'binder.put', binder: { id: 'b1', name: 'T' } },
    { type: 'agent.put', agent: { id: 'agent-1', name: 'Builder', provider: 'claude', owner: 'ana', repos: [], binders: [], skills: [], createdAt: at } },
    { type: 'card.put', card: card(5) }, { type: 'card.put', card: card(6) }, { type: 'card.put', card: card(7) },
    { type: 'pr.put', pull: pull('org/lib#5', 'org/lib', 5) },
    { type: 'pr.put', pull: pull('org/app#6', 'org/app', 6) },
    { type: 'pr.put', pull: pull('org/app#7', 'org/app', 7) },
    ...(integration ? integration.repos.map((r) => ({ type: 'pr.put' as const, pull: pull(r.pull!.id, r.repo, r.pull!.number, { cardId: undefined, branch: integration.branch, head: r.head, integrates: 'set-1' }) })) : []),
    { type: 'set.put', set },
  ])
  const asked = { integrate: [] as { repo: string; pulls: string[] }[], repin: [] as { repo: string; ask: PinAsk }[], pullFor: [] as { repo: string; head: string; body: string }[], merged: [] as string[], closed: [] as string[], comments: [] as string[] }
  let results: Record<string, Integrated> = {}
  const github = {
    pull: async (repo: string, number: number) => ({ number, base: 'main', headSha: `${repo.split('/')[1]}-${number}-head`, branch: `binders/card-${number}`, state: 'open', merged: false, mergeable: true, mergeableState: 'clean', title: '', body: '', url: '' }),
    headOf: async (repo: string, branch: string) => (branch === 'main' ? `${repo.split('/')[1]}-main` : `${repo.split('/')[1]}-integrated-pinned`),
    fileAt: async (repo: string) => (repo.endsWith('lib') ? lib : app),
    pullFor: async (repo: string, head: string, _base: string, _title: string, body: string) => {
      asked.pullFor.push({ repo, head, body })
      const number = repo.endsWith('lib') ? 50 : 60
      return { number, url: `https://github.test/${repo}/pull/${number}` }
    },
    checks: async () => [{ name: 'ci', state: 'running' }],
    // What merged has the same files as the integrated commit a service is pinned at: nothing to pin again.
    get: async () => ({ commit: { tree: { sha: 'integrated-tree' } } }),
    treeOf: async () => 'integrated-tree',
    includes: async () => true,
    merge: async (repo: string, number: number) => { asked.merged.push(`${repo}#${number}`); return { merged: true, sha: `${repo.split('/')[1]}-merge` } },
    approve: async () => ({}),
    createComment: async (repo: string, number: number, body: string) => { asked.comments.push(`${repo}#${number}: ${body}`) },
    close: async (repo: string, number: number) => { asked.closed.push(`${repo}#${number}`) },
  }
  const actions = new Actions(hub, { forRepo: async () => github, asUser: () => undefined } as never)
  actions.merger = {
    integrate: async (repo: string, plan: { pulls: { id: string }[] }) => { asked.integrate.push({ repo, pulls: plan.pulls.map((p) => p.id) }); return results[repo] },
    pinsGo: async () => true,
    repin: async (repo: string, _branch: string, ask: PinAsk) => { asked.repin.push({ repo, ask }); return { pushed: true, pinned: { 'example.test/lib': 'v0.0.0-20261201000000-libintegrated' } } },
  } as unknown as Merger
  actions.mergeWaitMs = 1
  return { hub, actions, asked, set: (r: Record<string, Integrated>) => { results = r } }
}

const clean = (merged: string[], head: string): Integrated => ({ head, merged, settled: [], conflicts: [], pushed: true })

describe('integrating a change set', () => {
  it('merges each repo’s pull requests together, the library first, pins the service at what’s integrated, and opens a pull request in each', async () => {
    const { hub, actions, asked, set } = await setUp()
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': clean(['org/app#6', 'org/app#7'], 'app-integrated') })
    const done = await actions.integrateSet('ana', 'set-1')
    assert.deepEqual(asked.integrate, [{ repo: 'org/lib', pulls: ['org/lib#5'] }, { repo: 'org/app', pulls: ['org/app#6', 'org/app#7'] }], 'the library first, each with its pull requests in the set’s order')
    assert.deepEqual(asked.repin.map((r) => [r.repo, r.ask.pins]), [['org/app', [{ module: 'example.test/lib', rev: 'lib-integrated' }]]])
    assert.deepEqual(asked.pullFor.map((p) => [p.repo, p.head]), [['org/lib', integrationBranch({ id: 'set-1' })], ['org/app', 'binders/integrate/set-1']])
    assert.match(asked.pullFor[1].body, /In it, in order:\n- #6 org\/app#6\n- #7 org\/app#7/)
    const integration = done.integration!
    assert.equal(integration.state, 'clean')
    assert.deepEqual(integration.repos.map((r) => [r.repo, r.pull?.id, r.head]), [['org/lib', 'org/lib#50', 'lib-integrated'], ['org/app', 'org/app#60', 'app-integrated-pinned']])
    assert.deepEqual(integration.repos[1].pinned, { 'example.test/lib': 'v0.0.0-20261201000000-libintegrated' })
    const integrationPull = hub.state.pulls.find((p) => p.id === 'org/app#60')!
    assert.equal(integrationPull.integrates, 'set-1')
    assert.equal(integrationPull.cardId, undefined)
    assert.deepEqual(hub.state.changeSets.find((s) => s.id === 'set-1')!.prIds, ['org/lib#5', 'org/app#6', 'org/app#7'], 'integration pull requests aren’t the set’s own')
    assert.equal(hub.state.cards.length, 3, 'nothing to resolve: no card')
  })

  it('puts what it can’t merge on one card for the set’s agent, keeps it up to date, and closes it once all of it is in', async () => {
    const { hub, actions, set } = await setUp()
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': { head: 'app-integrated', merged: ['org/app#6'], settled: ['routes.go'], conflicts: [{ prId: 'org/app#7', files: ['internal/seed/seed.go'] }], pushed: true } })
    const first = await actions.integrateSet('ana', 'set-1')
    assert.equal(first.integration!.state, 'conflicts')
    const card = hub.state.cards.find((c) => c.id === first.integration!.cardId)!
    assert.equal(card.title, '[app] Integrate change set #1 “V1”')
    assert.equal(card.meantFor, 'agent-1', 'the agent with the set’s work')
    assert.equal(card.stage, 'ready')
    assert.match(card.brief, /check out binders\/integrate\/set-1, and merge each listed branch, in this order/)
    assert.match(card.brief, /org\/app:\n- app#7 \(binders\/card-7\): internal\/seed\/seed\.go/)
    assert.match(card.brief, /Never force-push/)
    assert.match(hub.state.history!.at(-1)!.text, /1 pull request conflicts with what was merged before, on a card to resolve/)
    // The agent resolves it: integrated again, everything's in, and the card is done.
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': clean(['org/app#6', 'org/app#7'], 'app-resolved') })
    const second = await actions.integrateSet('hub', 'set-1')
    assert.equal(second.integration!.state, 'clean')
    assert.equal(second.integration!.cardId, card.id)
    assert.equal(hub.state.cards.find((c) => c.id === card.id)!.stage, 'live')
  })

  it('says why a repo couldn’t be integrated, and refuses a set that has merged', async () => {
    const { actions, set } = await setUp()
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated') })
    const done = await actions.integrateSet('ana', 'set-1')
    assert.equal(done.integration!.state, 'failed')
    assert.match(done.integration!.error!, /org\/app:/)
    const merged = await setUp('merged')
    await assert.rejects(merged.actions.integrateSet('ana', 'set-1'), /has merged/)
  })
})

describe('a change set integrated cleanly, approved', () => {
  const integration: ChangeSet['integration'] = {
    state: 'clean', at, by: 'ana', branch: 'binders/integrate/set-1',
    repos: [
      { repo: 'org/lib', base: 'main', head: 'lib-integrated', pull: { id: 'org/lib#50', number: 50, url: '' }, merged: ['org/lib#5'], settled: [], conflicts: [] },
      { repo: 'org/app', base: 'main', head: 'app-integrated', pull: { id: 'org/app#60', number: 60, url: '' }, merged: ['org/app#6', 'org/app#7'], settled: [], conflicts: [] },
    ],
  }

  it('merges its integration pull requests, the library first, and the set’s pull requests in them merge with them', async () => {
    const { hub, actions, asked } = await setUp('review', integration)
    await actions.approveSet('ana', 'set-1')
    assert.deepEqual(asked.merged, ['org/lib#50', 'org/app#60'])
    for (const id of ['org/lib#5', 'org/app#6', 'org/app#7']) assert.equal(hub.state.pulls.find((p) => p.id === id)!.state, 'merged', id)
    assert.equal(hub.state.pulls.find((p) => p.id === 'org/app#7')!.mergeSha, 'app-merge')
    for (const n of [5, 6, 7]) assert.equal(hub.state.cards.find((c) => c.id === `card-${n}`)!.stage, 'live')
    assert.deepEqual(asked.closed, ['org/lib#5', 'org/app#6', 'org/app#7'])
    assert.match(asked.comments[1], /^org\/app#6: Merged through #60 with change set #1/)
    assert.equal(hub.state.changeSets.find((s) => s.id === 'set-1')!.state, 'merged')
  })

  it('waits when a pull request in it changed after it was integrated, and integrates again first', async () => {
    const { hub, actions, asked } = await setUp('review', integration)
    actions.integrateDelayMs = 60_000
    ;(await (actions as unknown as { github: { forRepo: (r: string) => Promise<{ includes: () => Promise<boolean> }> } }).github.forRepo('org/app')).includes = async () => false
    await actions.approveSet('ana', 'set-1')
    assert.deepEqual(asked.merged, [])
    const waiting = hub.state.changeSets.find((s) => s.id === 'set-1')!.waiting!
    assert.match(waiting[0].why, /lib#50: a pull request in it changed after it was integrated; integrating again/)
    clearTimeout((actions as unknown as { integrationTimers: Map<string, NodeJS.Timeout> }).integrationTimers.get('set-1'))
  })

  it('counts the integration pull requests’ checks, not the set’s own, when it’s approved', async () => {
    const { hub, actions } = await setUp('review', integration)
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/app#60', fields: { checks: [{ name: 'matrix', state: 'failed' }] } })
    await assert.rejects(actions.approveSet('ana', 'set-1'), /Some checks failed: app#60 matrix/)
  })
})

describe('a pull request merged through its set’s integration pull request', () => {
  it('stays merged when it’s closed on GitHub after', async () => {
    const { hub, actions } = await setUp()
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/app#6', fields: { state: 'merged', mergeSha: 'app-merge' } })
    const webhooks = new Webhooks(hub, actions)
    await webhooks.handle('pull_request', { action: 'closed', pull_request: { number: 6, title: 'org/app#6', body: 'binders-card: card-6', state: 'closed', merged: false, html_url: 'https://github.test/org/app/pull/6', head: { ref: 'binders/card-6', sha: 'app-6-head' } }, repository: { full_name: 'org/app' } })
    const pull = hub.state.pulls.find((p) => p.id === 'org/app#6')!
    assert.equal(pull.state, 'merged')
    assert.equal(pull.mergeSha, 'app-merge')
    // One the hub hadn't merged is closed, as before.
    await webhooks.handle('pull_request', { action: 'closed', pull_request: { number: 7, title: 'org/app#7', body: 'binders-card: card-7', state: 'closed', merged: false, html_url: 'https://github.test/org/app/pull/7', head: { ref: 'binders/card-7', sha: 'app-7-head' } }, repository: { full_name: 'org/app' } })
    assert.equal(hub.state.pulls.find((p) => p.id === 'org/app#7')!.state, 'closed')
  })
})

describe('integrating again by itself', () => {
  it('a moment after a pull request of the set moves, or its integration card is done; not when the hub closes that card', async () => {
    const { hub, actions, asked, set } = await setUp()
    actions.integrateDelayMs = 20
    actions.watchIntegrations()
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': { head: 'app-integrated', merged: ['org/app#6'], settled: [], conflicts: [{ prId: 'org/app#7', files: ['seed.go'] }], pushed: true } })
    const first = await actions.integrateSet('ana', 'set-1')
    const runs = () => asked.integrate.filter((i) => i.repo === 'org/lib').length
    assert.equal(runs(), 1)
    const pause = () => new Promise((done) => setTimeout(done, 120))
    // The agent pushes to one of the set's pull requests.
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/app#7', fields: { head: 'app-7-new' } })
    await pause()
    assert.equal(runs(), 2)
    // The agent completes the integration card: everything's in now, and the hub closes the card itself.
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': clean(['org/app#6', 'org/app#7'], 'app-resolved') })
    await hub.record({ kind: 'hub' }, { type: 'card.update', id: first.integration!.cardId!, fields: { stage: 'review' }, activity: { at, by: 'agent-1', kind: 'moved', text: 'Done' } })
    await pause()
    assert.equal(runs(), 3)
    assert.equal(hub.state.cards.find((c) => c.id === first.integration!.cardId)!.stage, 'live')
    await pause()
    assert.equal(runs(), 3, 'the hub closing the card isn’t a reason to run again')
  })
})

describe('the checks on a whole set failing, where each part’s own passed', () => {
  const integration = (cardId?: string): ChangeSet['integration'] => ({
    state: 'clean', at, by: 'ana', branch: 'binders/integrate/set-1', ...(cardId ? { cardId } : {}),
    repos: [
      { repo: 'org/lib', base: 'main', head: 'lib-integrated', pull: { id: 'org/lib#50', number: 50, url: '' }, merged: ['org/lib#5'], settled: [], conflicts: [] },
      { repo: 'org/app', base: 'main', head: 'app-integrated', pull: { id: 'org/app#60', number: 60, url: '' }, merged: ['org/app#6', 'org/app#7'], settled: [], conflicts: [] },
    ],
  })
  const fail = (hub: Hub, head = 'app-integrated') => hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/app#60', fields: { head, checks: [{ name: 'ci', state: 'passed' }, { name: 'build', state: 'failed', url: 'https://ci.test/run/1' }] } })

  it('go to a card for the set’s agent, made for it, once for each commit', async () => {
    const { hub, actions } = await setUp('review', integration())
    await fail(hub)
    await actions.sendBackFailedChecks()
    const set = hub.state.changeSets.find((s) => s.id === 'set-1')!
    const card = hub.state.cards.find((c) => c.id === set.integration!.cardId)!
    assert.equal(card.title, '[app] Integrate change set #1 “V1”')
    assert.equal(card.stage, 'ready')
    assert.equal(card.meantFor, 'agent-1')
    assert.match(card.brief, /its parts merge, but don’t work together yet|its parts merge, but don't work together yet/)
    assert.match(card.brief, /- app#60: build \(https:\/\/ci\.test\/run\/1\)/)
    assert.match(card.brief, /check out binders\/integrate\/set-1/)
    assert.deepEqual(card.checksSentBack, ['org/app#60@app-integrated'])
    const cards = hub.state.cards.length
    await actions.sendBackFailedChecks()
    assert.equal(hub.state.cards.length, cards, 'the same commit isn’t sent twice')
    // Fixed, pushed, failed again at the new commit: the same card, ready again.
    await hub.record({ kind: 'hub' }, { type: 'card.update', id: card.id, fields: { stage: 'review' } })
    await fail(hub, 'app-fixed')
    await actions.sendBackFailedChecks()
    const again = hub.state.cards.find((c) => c.id === card.id)!
    assert.equal(again.stage, 'ready')
    assert.deepEqual(again.checksSentBack, ['org/app#60@app-integrated', 'org/app#60@app-fixed'])
  })

  it('reach the agent at its next step when it’s on the card already, and stop after three goes for a person', async () => {
    const { hub, actions } = await setUp('review', integration())
    await fail(hub)
    await actions.sendBackFailedChecks()
    const id = hub.state.changeSets.find((s) => s.id === 'set-1')!.integration!.cardId!
    await hub.record({ kind: 'hub' }, { type: 'card.update', id, fields: { stage: 'working', agentId: 'agent-1' } })
    await fail(hub, 'app-2')
    await actions.sendBackFailedChecks()
    const working = hub.state.cards.find((c) => c.id === id)!
    assert.equal(working.stage, 'working')
    assert.equal(working.activity.at(-1)!.resume, true)
    await fail(hub, 'app-3')
    await actions.sendBackFailedChecks()
    await fail(hub, 'app-4')
    await actions.sendBackFailedChecks()
    const last = hub.state.cards.find((c) => c.id === id)!.activity.at(-1)!
    assert.equal(last.kind, 'said')
    assert.match(last.text, /failed after 3 goes/)
  })

  it('keep the card open when the set is integrated again and nothing conflicts', async () => {
    const { hub, actions, set } = await setUp('review', integration())
    await fail(hub)
    await actions.sendBackFailedChecks()
    const id = hub.state.changeSets.find((s) => s.id === 'set-1')!.integration!.cardId!
    set({ 'org/lib': clean(['org/lib#5'], 'lib-integrated'), 'org/app': { ...clean(['org/app#6', 'org/app#7'], 'app-integrated'), pushed: false } })
    // GitHub answers for the same commit as before: its build failed.
    ;(await (actions as unknown as { github: { forRepo: (r: string) => Promise<{ checks: (repo: string, head: string) => Promise<unknown> }> } }).github.forRepo('org/app')).checks = async (_repo: string, head: string) => (head === 'app-integrated-pinned' || head === 'app-integrated' ? [{ name: 'ci', state: 'passed' }, { name: 'build', state: 'failed' }] : [{ name: 'ci', state: 'running' }])
    await actions.integrateSet('ana', 'set-1')
    assert.equal(hub.state.cards.find((c) => c.id === id)!.stage, 'ready', 'its checks still fail at the same commit')
  })
})

describe('an approved set integrated before', () => {
  const integration = (state: NonNullable<ChangeSet['integration']>['state']): ChangeSet['integration'] => ({
    state, at, by: 'ana', branch: 'binders/integrate/set-1',
    repos: [
      { repo: 'org/lib', base: 'main', head: 'lib-integrated', pull: { id: 'org/lib#50', number: 50, url: '' }, merged: ['org/lib#5'], settled: [], conflicts: [] },
      { repo: 'org/app', base: 'main', head: 'app-integrated', pull: { id: 'org/app#60', number: 60, url: '' }, merged: ['org/app#6'], settled: [], conflicts: state === 'conflicts' ? [{ prId: 'org/app#7', files: ['seed.go'] }] : [] },
    ],
  })

  it('waits for its integration when it isn’t clean, merging none of its pull requests one at a time', async () => {
    const { hub, actions, asked } = await setUp('merging', integration('conflicts'))
    await actions.runTrain('set-1')
    assert.deepEqual(asked.merged, [], 'nothing merged a pull request at a time')
    const set = hub.state.changeSets.find((s) => s.id === 'set-1')!
    assert.equal(set.state, 'merging')
    assert.match(set.waiting![0].why, /conflict in its integration; they’re on the integration card/)
  })

  it('runs its train when an integration pull request changes, not only one of its own', async () => {
    const { hub, actions, asked } = await setUp('merging', integration('clean'))
    actions.trainDelayMs = 5
    actions.watchTrains()
    await hub.record({ kind: 'hub' }, { type: 'pr.update', id: 'org/lib#50', fields: { checks: [{ name: 'ci', state: 'passed' }] } })
    await new Promise((done) => setTimeout(done, 80))
    assert.deepEqual(asked.merged, ['org/lib#50', 'org/app#60'])
  })
})
