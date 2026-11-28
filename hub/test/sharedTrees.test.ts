import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'
import { SharedTrees } from '../src/sharedTrees.ts'
import { defaultRunner, nextFor, type Agent, type Card } from '../../shared/work.ts'
import { refusedInSharedTree } from '../../shared/sharedTree.ts'

// A shared tree: the parts of a swarm working in one tree of files. The hub keeps what they've changed and not yet
// committed, sends each part what the others did, sends back a change made from an old version for merging, and puts
// the card in review with the tree's pull requests once every part is done.

const at = new Date().toISOString()
const you = { kind: 'user' as const, login: 'you' }
const make = (id: string, name: string, extra: Partial<Agent> = {}): Agent => ({ id, name, provider: 'other', owner: 'you', repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner }, runnerSeen: { version: '0.20.0', parallel: 3, at }, ...extra })
const one = make('a1', 'One')
const two = make('a2', 'Two')
const old = make('a3', 'Old', { runnerSeen: { version: '0.19.1', parallel: 3, at } })
const codex = make('a4', 'Codex', { runner: { ...defaultRunner, tool: 'codex' } })
const first = 'a'.repeat(40)
const later = 'b'.repeat(40)
const find = (hub: Hub, id: string): Card | undefined => hub.state.cards.find((c) => c.id === id)

async function setUp(claimed = true) {
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, ...[one, two, old, codex].map((agent) => ({ type: 'agent.put' as const, agent }))])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  actions.watchSwarm()
  const kv = new MemoryKV()
  actions.trees = new SharedTrees(hub, kv, actions)
  const parent = await actions.createCard(you, { binderId: 'b1', title: 'Feature flags', brief: 'Flags, end to end.' })
  const [front, back] = await actions.splitCard('you', parent.id, [{ title: 'The frontend', agent: 'One' }, { title: 'The backend', agent: 'Two' }], { shared: true })
  if (claimed) {
    await actions.claim('a1', front.id)
    await actions.claim('a2', back.id)
  }
  const trees = actions.trees
  await trees.join('a1', front.id, { 'Org/App': first })
  return { hub, actions, kv, trees, parent, front, back }
}

describe('a shared tree', () => {
  it('marks the card, and gives its parts only to agents whose runners keep one', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, ...[one, old, codex].map((agent) => ({ type: 'agent.put' as const, agent }))])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const parent = await actions.createCard(you, { binderId: 'b1', title: 'Feature flags' })
    const [part] = await actions.splitCard('you', parent.id, [{ title: 'A' }, { title: 'B' }], { shared: true })
    assert.equal(find(hub, parent.id)?.sharedTree, true)
    assert(find(hub, parent.id)?.activity.some((a) => a.text === 'Split into 2 parts, working in one shared tree'))
    assert.equal(nextFor(hub.state, old), undefined)
    assert.equal(nextFor(hub.state, codex), undefined)
    assert.equal(nextFor(hub.state, one)?.parent, parent.id)
    await assert.rejects(actions.claim('a3', part.id), /shared tree, which needs Claude Code on runner 0\.20\.0/)
  })

  it('refuses one for a part meant for an agent on another tool', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: codex }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const parent = await actions.createCard(you, { binderId: 'b1', title: 'Feature flags' })
    await assert.rejects(actions.splitCard('you', parent.id, [{ title: 'A', agent: 'Codex' }, { title: 'B' }], { shared: true }), /needs Claude Code, and Codex runs Codex/)
    // Without one, the swarm splits as ever.
    await actions.splitCard('you', parent.id, [{ title: 'A', agent: 'Codex' }, { title: 'B' }])
  })

  it('starts every part from the first commit said for a repo, and carries each change to the others', async () => {
    const { trees, front, back } = await setUp()
    const joined = await trees.join('a2', back.id, { 'org/app': later })
    assert.deepEqual(joined.bases, { 'org/app': first })
    const sent = await trees.sync('a1', front.id, 0, [{ repo: 'Org/App', path: 'src/flags.ts', base_v: 0, content: 'export const on = true\n' }])
    assert.deepEqual(sent.accepted, [{ repo: 'org/app', path: 'src/flags.ts', v: 1 }])
    // Its own change doesn't come back to it.
    assert.deepEqual(sent.changes, [])
    const got = await trees.sync('a2', back.id, 0, [])
    assert.equal(got.changes.length, 1)
    assert.equal((got.changes[0] as { content?: string }).content, 'export const on = true\n')
    assert.equal(got.changes[0].by, 'One')
    assert.equal(got.changes[0].part, 'The frontend')
    assert.equal(got.presence[0].path, 'src/flags.ts')
    // Nothing new since.
    assert.deepEqual((await trees.sync('a2', back.id, got.seq, [])).changes, [])
    // A deleted file travels as one.
    await trees.sync('a1', front.id, sent.seq, [{ repo: 'org/app', path: 'src/flags.ts', base_v: 1, deleted: true }])
    const gone = await trees.sync('a2', back.id, got.seq, [])
    assert.equal((gone.changes[0] as { deleted?: boolean }).deleted, true)
    assert.equal(gone.changes[0].v, 2)
  })

  it('sends a change made from an old version back, with the tree’s, to merge', async () => {
    const { trees, front, back } = await setUp()
    await trees.join('a2', back.id, {})
    await trees.sync('a1', front.id, 0, [{ repo: 'org/app', path: 'README.md', base_v: 0, content: 'theirs\n' }])
    const clash = await trees.sync('a2', back.id, 0, [{ repo: 'org/app', path: 'README.md', base_v: 0, content: 'mine\n' }])
    assert.deepEqual(clash.accepted, [])
    assert.equal(clash.rejected[0].conflict, true)
    assert.equal(clash.rejected[0].content, 'theirs\n')
    assert.equal(clash.rejected[0].v, 1)
    // Merged onto that version, it's taken.
    const merged = await trees.sync('a2', back.id, clash.seq, [{ repo: 'org/app', path: 'README.md', base_v: 1, content: 'theirs\nmine\n' }])
    assert.deepEqual(merged.accepted, [{ repo: 'org/app', path: 'README.md', v: 2 }])
  })

  it('keeps git’s files, agents’ settings and paths out of the repo on their machines', async () => {
    const { trees, front } = await setUp()
    const sent = await trees.sync('a1', front.id, 0, [
      { repo: 'org/app', path: '.claude/settings.json', base_v: 0, content: '{}' },
      { repo: 'org/app', path: '.git/config', base_v: 0, content: '' },
      { repo: 'org/app', path: '../outside', base_v: 0, content: '' },
      { repo: 'org/other', path: 'a.ts', base_v: 0, content: '' },
    ])
    assert.deepEqual(sent.accepted, [])
    assert.deepEqual(sent.rejected.map((r) => r.why), ['That file stays on its machine.', 'That file stays on its machine.', 'That file stays on its machine.', 'Its repo isn’t in this tree: join it first.'])
  })

  it('lets the first part to change a lockfile or manifest have it for the tree', async () => {
    const { trees, front, back } = await setUp()
    await trees.join('a2', back.id, {})
    await trees.sync('a1', front.id, 0, [{ repo: 'org/app', path: 'web/package.json', base_v: 0, content: '{"dependencies":{}}' }])
    const refused = await trees.sync('a2', back.id, 0, [{ repo: 'org/app', path: 'web/package.json', base_v: 1, content: '{"dependencies":{"x":"1"}}' }])
    assert.equal(refused.rejected[0].owner, 'The frontend')
    assert.equal(refused.rejected[0].content, '{"dependencies":{}}')
    assert.deepEqual(refused.owners, [{ repo: 'org/app', path: 'web/package.json', part: 'The frontend', mine: false }])
  })

  it('leases what one agent should use at a time', async () => {
    const { trees, front, back } = await setUp()
    assert.match(await trees.lease('a1', front.id, 'port:3000'), /yours/)
    await assert.rejects(trees.lease('a2', back.id, 'port:3000'), /One has port:3000, for part “The frontend”/)
    await trees.lease('a1', front.id, 'port:3000', true)
    assert.match(await trees.lease('a2', back.id, 'port:3000'), /yours/)
  })

  it('takes nothing from a part an agent doesn’t hold', async () => {
    const { trees, back } = await setUp()
    await assert.rejects(trees.sync('a1', back.id, 0, []), /isn’t yours/)
  })

  it('ships whole: a part’s pull request is refused, and the card waits in review on the tree’s, not live', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp()
    await trees.join('a2', back.id, {})
    await trees.sync('a1', front.id, 0, [{ repo: 'org/app', path: 'a.ts', base_v: 0, content: 'a' }])
    await assert.rejects(actions.complete('a1', front.id, 'Done.', 'org/app#1'), /ships with the others/)
    await actions.complete('a1', front.id, 'The flag hook and the panel.')
    assert.deepEqual(await trees.finish('a1', front.id), { ship: false, waiting_for: ['The backend'] })
    await actions.complete('a2', back.id, 'The service and its guard.')
    await new Promise((done) => setTimeout(done, 20))
    // Every part is live, and the card isn't: its work is its pull requests.
    assert.equal(find(hub, parent.id)?.stage, 'ready')
    const plan = await trees.finish('a2', back.id) as { ship: boolean; parts: { title: string; by: string; summary: string }[] }
    assert.equal(plan.ship, true)
    assert.deepEqual(plan.parts.map((p) => [p.title, p.by, p.summary]), [['The frontend', 'One', 'The flag hook and the panel.'], ['The backend', 'Two', 'The service and its guard.']])
    // Another part's runner doesn't ship it too.
    assert.deepEqual(await trees.finish('a1', front.id), { ship: false, shipping: 'Two' })
    await assert.rejects(trees.shipped('a1', front.id, { pulls: ['org/app#7'] }), /Another part’s runner/)
    const shipped = await trees.shipped('a2', back.id, { pulls: ['https://github.com/org/app/pull/7'] })
    assert.equal(shipped.ok, true)
    const card = find(hub, parent.id)!
    assert.equal(card.stage, 'review')
    assert.equal(card.agentId, 'a2')
    assert.equal(card.prId, 'org/app#7')
    assert.equal(hub.state.pulls.find((p) => p.id === 'org/app#7')?.cardId, parent.id)
    assert(card.activity.some((a) => a.text === 'Shipped the shared tree of 2 parts: org/app#7'))
  })

  it('says on the card when the tree couldn’t be shipped, and lets it be shipped again', async () => {
    const { hub, actions, trees, parent, front, back } = await setUp()
    await actions.complete('a1', front.id, 'Done.')
    await actions.complete('a2', back.id, 'Done.')
    assert.equal((await trees.finish('a2', back.id) as { ship: boolean }).ship, true)
    await trees.shipped('a2', back.id, { failed: 'git push said: denied.' })
    assert(find(hub, parent.id)?.activity.some((a) => a.kind === 'comment' && a.text.includes('git push said: denied.')))
    assert.equal((await trees.finish('a1', front.id) as { ship: boolean }).ship, true)
  })

  it('reads on from the store after the hub starts again', async () => {
    const { hub, actions, kv, trees, front, back } = await setUp()
    await trees.sync('a1', front.id, 0, [{ repo: 'org/app', path: 'a.ts', base_v: 0, content: 'kept' }])
    const again = new SharedTrees(hub, kv, actions)
    const joined = await again.join('a2', back.id, {})
    assert.deepEqual(joined.bases, { 'org/app': first })
    assert.equal((joined.files[0] as { content?: string }).content, 'kept')
  })

  it('is synced through the hub’s tools', async () => {
    const { hub, actions, front } = await setUp()
    const [near, far] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([mcpServer(hub, actions, 'a1').connect(far), client.connect(near)])
    const result = await client.callTool({ name: 'sync_shared_tree', arguments: { id: front.id, since: 0, changes: [{ repo: 'org/app', path: 'b.ts', base_v: 0, content: 'b' }] } }) as { content: { text: string }[] }
    assert.deepEqual(JSON.parse(result.content[0].text).accepted, [{ repo: 'org/app', path: 'b.ts', v: 1 }])
    const task = await client.callTool({ name: 'get_task', arguments: { id: front.id } }) as { content: { text: string }[] }
    const tree = JSON.parse(task.content[0].text).shared_tree
    assert.equal(tree.title, 'Feature flags')
    assert.deepEqual(tree.parts.map((p: { title: string }) => p.title), ['The frontend', 'The backend'])
  })
})

describe('what a shared tree refuses to run', () => {
  it('refuses git that would undo or send the tree, and leaves reading it alone', () => {
    for (const command of ['git reset --hard', 'cd web && git checkout -- .', 'git -C app stash', 'git commit -am wip', 'git push origin HEAD', 'npm test; git clean -fd', 'gh pr create --fill']) {
      assert(refusedInSharedTree(command), command)
    }
    for (const command of ['git status', 'git diff HEAD', 'git log --oneline -5', 'git -C app show HEAD:a.ts', 'git rm old.ts', 'npm run checkout']) {
      assert.equal(refusedInSharedTree(command), undefined, command)
    }
  })
})
