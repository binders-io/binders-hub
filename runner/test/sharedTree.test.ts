import './tidy.ts'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Actions } from '../../hub/src/actions.ts'
import { Hub } from '../../hub/src/hub.ts'
import { MemoryLog } from '../../hub/src/log.ts'
import { mcpServer } from '../../hub/src/mcp.ts'
import { defaultRunner, type Agent } from '../../shared/work.ts'
import { TreeCopy, type JoinAnswer } from '../src/sharedTree.ts'
import { Runner } from '../src/runner.ts'

// A part's copy of a shared tree, against a real hub: two clones of one repo, each a part's copy, kept in step through
// the hub's tools as a runner keeps them between its agent's steps.

const at = new Date().toISOString()
const make = (id: string, name: string): Agent => ({ id, name, provider: 'other', owner: 'you', repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner }, runnerSeen: { version: '0.20.0', parallel: 3, at } })
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n'

async function setUp() {
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'T' } }, { type: 'agent.put', agent: make('a1', 'One') }, { type: 'agent.put', agent: make('a2', 'Two') }])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  const parent = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Feature flags' })
  const [front, back] = await actions.splitCard('you', parent.id, [{ title: 'The frontend', agent: 'One' }, { title: 'The backend', agent: 'Two' }], { shared: true })
  await actions.claim('a1', front.id)
  await actions.claim('a2', back.id)

  // The repo both parts work in: a bare origin, and a clone for each part at its first commit.
  const dir = await mkdtemp(join(tmpdir(), 'shared-tree-'))
  const origin = join(dir, 'origin.git')
  const seed = join(dir, 'seed')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', seed])
  await writeFile(join(seed, 'README.md'), 'Hello\n')
  await writeFile(join(seed, 'flags.ts'), lines(12))
  await writeFile(join(seed, 'package.json'), '{"name":"app"}\n')
  git(seed, 'add', '-A')
  git(seed, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'First')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-q', 'origin', 'main')
  const base = git(seed, 'rev-parse', 'HEAD')

  const copy = async (agentId: string, partId: string, name: string) => {
    const where = join(dir, name)
    execFileSync('git', ['clone', '-q', origin, where])
    git(where, 'checkout', '-q', '-b', `binders/${partId}`, base)
    const [near, far] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([mcpServer(hub, actions, agentId).connect(far), client.connect(near)])
    const call = async <T,>(tool: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name: tool, arguments: args }) as { content: { text: string }[]; isError?: boolean }
      if (result.isError) throw new Error(result.content[0].text)
      return JSON.parse(result.content[0].text) as T
    }
    const joined = await call<JoinAnswer>('join_shared_tree', { id: partId, bases: { 'org/app': base } })
    const tree = new TreeCopy(call, partId, where, [{ repo: 'org/app', dir: where, base }], () => {})
    await tree.start(joined)
    return { tree, where, call }
  }
  const a = await copy('a1', front.id, 'one')
  const b = await copy('a2', back.id, 'two')
  return { hub, actions, a, b, origin, base, parent, front, back, close: () => rm(dir, { recursive: true, force: true }) }
}

describe('a part’s copy of a shared tree', () => {
  it('carries what one part changes to the other, and tells its agent', async () => {
    const { a, b, close } = await setUp()
    await writeFile(join(a.where, 'README.md'), 'Hello, flags\n')
    await writeFile(join(a.where, 'web.ts'), 'export const web = 1\n')
    await a.tree.sync()
    await b.tree.sync()
    assert.equal(await readFile(join(b.where, 'README.md'), 'utf8'), 'Hello, flags\n')
    assert.equal(await readFile(join(b.where, 'web.ts'), 'utf8'), 'export const web = 1\n')
    const told = b.tree.context()
    assert.match(told, /README\.md was changed by One \(part “The frontend”\)/)
    assert.match(told, /web\.ts was changed by One/)
    // Told once.
    assert.equal(b.tree.context(), '')
    // And it doesn't come back to the part that made it as someone else's.
    await a.tree.sync()
    assert.equal(a.tree.context(), '')
    await close()
  })

  it('merges two parts’ changes to different lines of one file', async () => {
    const { a, b, close } = await setUp()
    await writeFile(join(a.where, 'flags.ts'), lines(12).replace('line 2\n', 'line 2, frontend\n'))
    await writeFile(join(b.where, 'flags.ts'), lines(12).replace('line 11\n', 'line 11, backend\n'))
    await a.tree.sync()
    await b.tree.sync()
    const merged = lines(12).replace('line 2\n', 'line 2, frontend\n').replace('line 11\n', 'line 11, backend\n')
    assert.equal(await readFile(join(b.where, 'flags.ts'), 'utf8'), merged)
    assert.match(b.tree.context(), /flags\.ts was changed by One \(part “The frontend”\) while you changed it too: the two are merged/)
    await a.tree.sync()
    assert.equal(await readFile(join(a.where, 'flags.ts'), 'utf8'), merged)
    await close()
  })

  it('keeps theirs where both changed the same lines, and puts this part’s aside', async () => {
    const { a, b, close } = await setUp()
    await writeFile(join(a.where, 'flags.ts'), lines(12).replace('line 5\n', 'line 5 by one\n'))
    await writeFile(join(b.where, 'flags.ts'), lines(12).replace('line 5\n', 'line 5 by two\n'))
    await a.tree.sync()
    await b.tree.sync()
    assert.equal(await readFile(join(b.where, 'flags.ts'), 'utf8'), lines(12).replace('line 5\n', 'line 5 by one\n'))
    const told = b.tree.context()
    assert.match(told, /flags\.ts was changed by One \(part “The frontend”\) in the same lines you changed/)
    const aside = /yours is in (\S+)\. /.exec(told)![1]
    assert.equal(await readFile(join(b.where, aside), 'utf8'), lines(12).replace('line 5\n', 'line 5 by two\n'))
    await close()
  })

  it('undoes a change to a file another part has for the tree', async () => {
    const { a, b, close } = await setUp()
    await writeFile(join(a.where, 'package.json'), '{"name":"app","dependencies":{"one":"1"}}\n')
    await a.tree.sync()
    await b.tree.sync()
    b.tree.context()
    assert.equal(b.tree.ownerOf(join(b.where, 'package.json')), 'The frontend')
    assert.equal(a.tree.ownerOf(join(a.where, 'package.json')), undefined)
    // A change made anyway (npm install, say) goes back to theirs.
    await writeFile(join(b.where, 'package.json'), '{"name":"app","dependencies":{"one":"1","two":"2"}}\n')
    await b.tree.sync()
    assert.equal(await readFile(join(b.where, 'package.json'), 'utf8'), '{"name":"app","dependencies":{"one":"1"}}\n')
    assert.match(b.tree.context(), /Your change to package\.json was undone: part “The frontend” changes it/)
    await close()
  })

  it('carries deletions, and keeps files that aren’t text on their machine', async () => {
    const { a, b, close } = await setUp()
    await rm(join(a.where, 'README.md'))
    await writeFile(join(a.where, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0]))
    await a.tree.sync()
    assert.match(a.tree.context(), /logo\.png isn’t text: shared trees carry text files only/)
    await a.tree.sync()
    assert.equal(a.tree.context(), '', 'said once')
    await b.tree.sync()
    assert.equal(existsSync(join(b.where, 'README.md')), false)
    assert.equal(existsSync(join(b.where, 'logo.png')), false)
    await close()
  })

  it('carries generated files of a few megabytes, a sync at a time, and keeps one past the most on its machine', async () => {
    const { a, b, close } = await setUp()
    // As a regenerated OpenAPI spec and the client made from it: together past what one sync sends.
    const spec = `{\n${'  "path": "/v1/things/{id}",\n'.repeat(80_000)}}\n`
    const client = `package acme\n${'func (c *Client) Thing() {}\n'.repeat(50_000)}`
    assert.ok(spec.length > 2_000_000 && client.length > 1_000_000)
    await writeFile(join(a.where, 'openapi.json'), spec)
    await writeFile(join(a.where, 'client_gen.go'), client)
    await writeFile(join(a.where, 'huge.txt'), 'y'.repeat(8_000_001))
    await a.tree.sync()
    assert.match(a.tree.context(), /huge\.txt is too big to share/)
    assert.doesNotMatch(a.tree.context(), /openapi\.json|client_gen\.go/)
    await b.tree.sync()
    assert.equal(await readFile(join(b.where, 'openapi.json'), 'utf8'), spec)
    assert.equal(await readFile(join(b.where, 'client_gen.go'), 'utf8'), client)
    assert.equal(existsSync(join(b.where, 'huge.txt')), false)
    await close()
  })

  it('carries on from what it kept, after its runner starts again', async () => {
    const { a, b, close } = await setUp()
    await writeFile(join(a.where, 'web.ts'), 'one\n')
    await a.tree.sync()
    await b.tree.sync()
    // B's runner restarts: a new copy over the same folder, with a change made meanwhile.
    await writeFile(join(b.where, 'api.ts'), 'two\n')
    const joined = await b.call<JoinAnswer>('join_shared_tree', { id: b.tree.partId, bases: {} })
    const again = new TreeCopy(b.call, b.tree.partId, b.where, b.tree.repos, () => {})
    await again.start(joined)
    await again.sync()
    await a.tree.sync()
    assert.equal(await readFile(join(a.where, 'api.ts'), 'utf8'), 'two\n')
    assert.equal(await readFile(join(b.where, 'web.ts'), 'utf8'), 'one\n')
    // Nothing of A's was sent back as B's.
    assert.doesNotMatch(a.tree.context(), /web\.ts/)
    await close()
  })

  it('is shipped whole from the last part’s copy: one commit on the card’s branch, with every part’s work', async () => {
    const { a, b, origin, parent, close } = await setUp()
    await writeFile(join(a.where, 'web.ts'), 'web\n')
    await a.tree.sync()
    await writeFile(join(b.where, 'api.ts'), 'api\n')
    await b.tree.sync()
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: b.where, log: () => {} })
    const plan = { ship: true, parent: { id: parent.id, title: 'Feature flags' }, parts: [{ id: 'p1', title: 'The frontend', by: 'One', summary: 'The hook.' }, { id: 'p2', title: 'The backend', by: 'Two', summary: 'The guard.' }] }
    const shipped = await (runner as unknown as { shipTree: (t: TreeCopy, p: typeof plan, env: Record<string, string>) => Promise<{ pulls: string[]; pushed: string[]; failed?: string }> }).shipTree(b.tree, plan, { GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.com' })
    // Not on GitHub: pushed, with no pull request to open.
    assert.deepEqual(shipped, { pulls: [], pushed: ['org/app'] })
    const files = git(origin, 'ls-tree', '-r', '--name-only', `binders/${parent.id}`).split('\n')
    assert(files.includes('web.ts') && files.includes('api.ts'), files.join(', '))
    assert(!files.some((f) => f.startsWith('.binders')))
    const message = git(origin, 'log', '-1', '--format=%B', `binders/${parent.id}`)
    assert.match(message, /^Feature flags\n\nWorked in one shared tree, in 2 parts:\n- The frontend \(One\): The hook\.\n- The backend \(Two\): The guard\.\n\nbinders-card: /)
    await close()
  })
})

describe('a shared tree shipped from the hub’s plan', () => {
  it('is one commit per part, in the order they finished, on the base commit, as this machine’s git user', async () => {
    const { actions, a, b, origin, base, parent, front, back, close } = await setUp()
    await writeFile(join(a.where, 'web.ts'), 'web\n')
    await a.tree.sync()
    await writeFile(join(b.where, 'api.ts'), 'api\n')
    await b.tree.sync()
    await actions.complete('a2', back.id, 'The guard.')
    await new Promise((done) => setTimeout(done, 5))
    await actions.complete('a1', front.id, 'The hook.')
    const finish = { ship: true, parent: { id: parent.id, title: 'Feature flags' }, parts: [], plan: await actions.trees.plan(parent.id) }
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: b.where, log: () => {} })
    const env = { GIT_AUTHOR_NAME: 'Ana', GIT_AUTHOR_EMAIL: 'ana@example.com', GIT_COMMITTER_NAME: 'Ana', GIT_COMMITTER_EMAIL: 'ana@example.com' }
    const shipped = await (runner as unknown as { shipTree: (t: TreeCopy, p: typeof finish, env: Record<string, string>) => Promise<{ pulls: string[]; pushed: string[]; failed?: string }> }).shipTree(b.tree, finish, env)
    assert.deepEqual(shipped, { pulls: [], pushed: ['org/app'] })
    const log = git(origin, 'log', '--format=%s|%an', `${base}..binders/${parent.id}`).split('\n')
    assert.deepEqual(log, ['The frontend|Ana', 'The backend|Ana'])
    assert.deepEqual(git(origin, 'show', '--name-only', '--format=', `binders/${parent.id}~1`).split('\n'), ['api.ts'])
    assert.deepEqual(git(origin, 'show', '--name-only', '--format=', `binders/${parent.id}`).split('\n'), ['web.ts'])
    await close()
  })

  it('opens its pull request with the hub’s token for each repo it ships, when the run had none (a folder of repos)', async () => {
    const { actions, a, b, origin, parent, front, back, close } = await setUp()
    await writeFile(join(b.where, 'api.ts'), 'api\n')
    await b.tree.sync()
    await actions.complete('a1', front.id, 'Nothing.')
    await actions.complete('a2', back.id, 'The guard.')
    // Its origin is on GitHub; its pushes go to the bare repo here.
    git(b.where, 'remote', 'set-url', 'origin', 'https://github.example/acme/app.git')
    git(b.where, 'config', 'remote.origin.pushurl', origin)
    const finish = { ship: true, parent: { id: parent.id, title: 'Feature flags' }, parts: [], plan: await actions.trees.plan(parent.id) }
    // The runner works in a folder of repos: its run had no GitHub token.
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: join(b.where, '..'), log: () => {} })
    const asked: [string, Record<string, unknown>][] = []
    ;(runner as unknown as { call: (tool: string, args: Record<string, unknown>) => Promise<unknown> }).call = async (tool, args) => {
      asked.push([tool, args])
      if (tool === 'repo_token') return { repo: 'acme/app', token: 'ghs_for_app', expires_at: new Date(Date.now() + 3600_000).toISOString(), github: 'https://github.example', as: 'owner' }
      throw new Error(`not stood in: ${tool}`)
    }
    const sent: { url: string; method: string; auth: string; body?: string }[] = []
    const realFetch = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
      sent.push({ url: String(url), method: init.method ?? 'GET', auth: String((init.headers as Record<string, string>).authorization), body: init.body as string | undefined })
      return init.method === 'POST' ? Response.json({ html_url: 'https://github.example/acme/app/pull/9' }, { status: 201 }) : Response.json([])
    }) as typeof fetch
    try {
      const env = { GIT_AUTHOR_NAME: 'Ana', GIT_AUTHOR_EMAIL: 'ana@example.com', GIT_COMMITTER_NAME: 'Ana', GIT_COMMITTER_EMAIL: 'ana@example.com' }
      const shipped = await (runner as unknown as { shipTree: (t: TreeCopy, p: typeof finish, env: Record<string, string>, part: { id: string; title: string }) => Promise<{ pulls: string[]; pushed: string[]; failed?: string }> }).shipTree(b.tree, finish, env, { id: back.id, title: 'The backend' })
      assert.deepEqual(shipped, { pulls: ['https://github.example/acme/app/pull/9'], pushed: [] })
    } finally {
      globalThis.fetch = realFetch
    }
    assert.deepEqual(asked, [['repo_token', { id: back.id, repo: 'acme/app' }]])
    assert.deepEqual(sent.map((s) => [s.method, s.url, s.auth]), [
      ['GET', `https://github.example/api/v3/repos/acme/app/pulls?state=open&head=${encodeURIComponent(`acme:binders/${parent.id}`)}`, 'Bearer ghs_for_app'],
      ['POST', 'https://github.example/api/v3/repos/acme/app/pulls', 'Bearer ghs_for_app'],
    ])
    assert.equal(git(origin, 'log', '-1', '--format=%s|%an', `binders/${parent.id}`), 'The backend|Ana')
    void a
    await close()
  })
})

describe('Claude Code for a part of a shared tree', () => {
  it('gets a hook before each tool call as well as after', () => {
    const runner = new Runner({ hubUrl: 'http://localhost:1', token: 'x', workspace: tmpdir(), log: () => {} })
    const built = runner.commandFor({ ...defaultRunner }, 'card-1', tmpdir(), undefined, 'Go', [], { hooks: '/bin/binders', shared: true })
    const settings = JSON.parse(built.args[built.args.indexOf('--settings') + 1])
    assert.deepEqual(Object.keys(settings.hooks).sort(), ['PostToolUse', 'PreToolUse', 'Stop'])
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, `'/bin/binders' hook pre-tool`)
    const plain = runner.commandFor({ ...defaultRunner }, 'card-1', tmpdir(), undefined, 'Go', [], { hooks: '/bin/binders' })
    assert.equal(JSON.parse(plain.args[plain.args.indexOf('--settings') + 1]).hooks.PreToolUse, undefined)
  })
})

describe('the hook before a tool call', () => {
  it('sends alone a file a firewall turns away, so the rest get through, and won’t let the part finish while it waits', async () => {
    const { a, b, front, base, close } = await setUp()
    // A firewall in front of the hub turns away any sync carrying this file's text, or, when the hub is away, all of them.
    let blocking = true
    let away = false
    const firewall = async <T,>(tool: string, args: Record<string, unknown>) => {
      if (tool === 'sync_shared_tree' && (away || (blocking && JSON.stringify(args).includes('DROP TABLE')))) throw new Error(away ? 'fetch failed' : '<!DOCTYPE html><title>Attention Required! | Cloudflare</title> 403 Forbidden')
      return a.call<T>(tool, args)
    }
    const tree = new TreeCopy(firewall, front.id, a.where, [{ repo: 'org/app', dir: a.where, base }], () => {})
    await tree.start(await a.call<JoinAnswer>('join_shared_tree', { id: front.id, bases: {} }))
    await writeFile(join(a.where, 'README.md'), 'Hello, flags\n')
    await writeFile(join(a.where, 'sql.test.ts'), "export const attack = \"'; DROP TABLE users; --\"\n")
    await tree.sync()
    await b.tree.sync()
    assert.equal(await readFile(join(b.where, 'README.md'), 'utf8'), 'Hello, flags\n', 'the rest got through')
    assert.equal(existsSync(join(b.where, 'sql.test.ts')), false)
    assert.match(tree.context(), /sql\.test\.ts couldn’t reach the hub’s tree: the request was turned away before it reached the hub \(403\), by a page such as a firewall's \(Cloudflare\)\. It stays on this machine/)
    assert.match((await tree.unfinished())!, /^Not yet: sql\.test\.ts \(the request was turned away[^]*finishing now would ship the tree without it/)
    assert.equal(tree.context(), '', 'told once for each version of the file')
    // Let through, it goes at the next sync, and the part may finish.
    blocking = false
    assert.equal(await tree.unfinished(), undefined)
    await b.tree.sync()
    assert.equal(existsSync(join(b.where, 'sql.test.ts')), true)
    // The hub away: no file is blamed, and the part waits for it.
    away = true
    await writeFile(join(a.where, 'web.ts'), 'export const web = 1\n')
    assert.match((await tree.unfinished())!, /^Not yet: this part’s last changes haven’t reached the hub’s tree \(fetch failed\)/)
    away = false
    assert.equal(await tree.unfinished(), undefined)
    await close()
  })

  it('tells Claude Code why the call mustn’t run', async () => {
    const { spawn } = await import('node:child_process')
    const { Desk } = await import('../src/desk.ts')
    const home = await mkdtemp(join(tmpdir(), 'bd-'))
    const desk = new Desk(join(home, 'desk'), async (_run, verb, args) => ({ result: verb === 'hook' && args.which === 'pre-tool' ? { deny: 'Not in a shared tree.' } : {} }), 0)
    await desk.listen()
    desk.add('run-1', { card: 'card-1', dir: home })
    const child = spawn(process.execPath, [join(import.meta.dirname, '../src/main.ts'), 'agent', 'hook', 'pre-tool'], { env: { ...process.env, BINDERS_DESK: join(home, 'desk'), BINDERS_RUN: 'run-1' } })
    let out = ''
    child.stdout.on('data', (data) => { out += data })
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git reset --hard' } }))
    await new Promise((done) => child.on('close', done))
    assert.deepEqual(JSON.parse(out), { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not in a shared tree.' } })
    desk.close()
    await rm(home, { recursive: true, force: true })
  })
})

describe('two runners working the parts of a shared tree', { skip: process.platform === 'win32' ? 'a stand-in for Claude Code is a script' : false }, () => {
  // A stand-in for Claude Code: it runs the hooks it's given as Claude Code would around two tool calls (writing its
  // part's file, then a git reset), notes what came of them, and finishes its card with the binders command.
  const standIn = (notes: string) => `#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync, execFileSync } = require('node:child_process')
const args = process.argv.slice(2)
if (!args.includes('-p')) process.exit(0)
const prompt = args[args.indexOf('-p') + 1]
const settings = JSON.parse(args[args.indexOf('--settings') + 1])
const hook = (event, payload) => {
  const command = settings.hooks[event] && settings.hooks[event][0].hooks[0].command
  if (!command) return null
  const ran = spawnSync('/bin/sh', ['-c', command], { input: JSON.stringify(payload), encoding: 'utf8' })
  return ran.stdout.trim() ? JSON.parse(ran.stdout) : null
}
const front = /taken Binders card \\S+: “The frontend”/.test(prompt)
const file = path.join(process.cwd(), front ? 'web.ts' : 'api.ts')
const write = { tool_name: 'Write', tool_input: { file_path: file, content: 'x' } }
const before = hook('PreToolUse', write)
fs.writeFileSync(file, front ? 'export const web = 1\\n' : 'export const api = 1\\n')
hook('PostToolUse', write)
const reset = hook('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'git reset --hard' } })
fs.appendFileSync(${JSON.stringify(notes)}, JSON.stringify({ front, shared: /one shared tree/.test(prompt), before, reset, sees: fs.readdirSync(process.cwd()) }) + '\\n')
execFileSync('binders', ['done', front ? 'The web half.' : 'The API half.'])
console.log(JSON.stringify({ type: 'result', result: 'Done.' }))
`

  it('lays each part over the same commit, carries each part’s work to the other, and ships the tree from the last one', async () => {
    const { Auth } = await import('../../hub/src/auth.ts')
    const { GitHubConnection } = await import('../../hub/src/githubConnection.ts')
    const { MemoryKV } = await import('../../hub/src/kv.ts')
    const { Sealer } = await import('../../hub/src/secrets.ts')
    const { buildServer } = await import('../../hub/src/server.ts')
    const { Spaces } = await import('../../hub/src/spaces.ts')
    const { Webhooks } = await import('../../hub/src/webhooks.ts')
    const dir = await mkdtemp(join(tmpdir(), 'shared-runs-'))
    process.env.BINDERS_HOME = join(dir, 'home')
    process.env.BINDERS_WORKTREES_DIR = join(dir, 'worktrees')
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }])
    const kv = new MemoryKV()
    const sealer = new Sealer('x')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const actions = new Actions(hub, github)
    const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space: { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions) } }]), { auth }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as import('node:net').AddressInfo).port}`

    // The repo, and a clone of it on each runner's machine.
    const origin = join(dir, 'org', 'app.git')
    const seed = join(dir, 'seed')
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
    execFileSync('git', ['init', '-q', '-b', 'main', seed])
    await writeFile(join(seed, 'README.md'), 'Hello\n')
    git(seed, 'add', '-A')
    git(seed, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'First')
    git(seed, 'push', '-q', origin, 'main')
    const machine = (name: string) => {
      const where = join(dir, name)
      execFileSync('git', ['clone', '-q', origin, where])
      git(where, 'config', 'user.name', 'T')
      git(where, 'config', 'user.email', 't@example.com')
      return where
    }
    const notes = join(dir, 'notes.jsonl')
    const bin = join(dir, 'bin')
    execFileSync('mkdir', ['-p', bin])
    await writeFile(join(bin, 'claude'), standIn(notes), { mode: 0o755 })
    const path = process.env.PATH
    process.env.PATH = `${bin}:${path}`
    try {
      const runnerSettings = { tool: 'claude' as const, access: 'full' as const, timeoutMinutes: 1, worktrees: true, cli: true }
      const one = await actions.putAgent('you', { name: 'One', runner: runnerSettings })
      const two = await actions.putAgent('you', { name: 'Two', runner: runnerSettings })
      const parent = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Feature flags' })
      const [front, back] = await actions.splitCard('you', parent.id, [{ title: 'The frontend', agent: 'One' }, { title: 'The backend', agent: 'Two' }], { shared: true })
      const runnerFor = async (agentId: string, workspace: string) => new Runner({ hubUrl: url, token: await auth.issueAgentToken(agentId, 'test'), workspace, log: () => {}, waitSeconds: 1 })
      await (await runnerFor(one.id, machine('one'))).start(true)
      const card = (id: string) => hub.state.cards.find((c) => c.id === id)!
      assert.equal(card(front.id).stage, 'live', JSON.stringify(card(front.id).activity.slice(-3)))
      // The first part done: the card waits for the other.
      assert.equal(card(parent.id).stage, 'ready')
      await (await runnerFor(two.id, machine('two'))).start(true)
      assert.equal(card(back.id).stage, 'live', JSON.stringify(card(back.id).activity.slice(-3)))
      const [first, second] = (await readFile(notes, 'utf8')).trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(first.front, true)
      assert.equal(second.front, false)
      assert.equal(first.shared, true)
      assert.equal(first.reset.hookSpecificOutput.permissionDecision, 'deny')
      assert.match(first.reset.hookSpecificOutput.permissionDecisionReason, /git reset isn’t for a shared tree/)
      // The second part's copy has the first's work in it from the start.
      assert(second.sees.includes('web.ts'), second.sees.join(', '))
      // Not on GitHub: the tree is pushed whole on the card's branch, and the card says its pull request is a person's to open.
      const files = git(origin, 'ls-tree', '-r', '--name-only', `binders/${parent.id}`).split('\n')
      assert.deepEqual(files.sort(), ['README.md', 'api.ts', 'web.ts'])
      assert(card(parent.id).activity.some((a) => a.kind === 'comment' && a.text.includes(`binders/${parent.id} is pushed to org/app`)), JSON.stringify(card(parent.id).activity.slice(-2)))
    } finally {
      process.env.PATH = path
      await app.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
