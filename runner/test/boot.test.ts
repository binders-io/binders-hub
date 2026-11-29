import './tidy.ts'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { AddressInfo } from 'node:net'
process.env.BINDERS_HOME ??= mkdtempSync(join(tmpdir(), 'binders-home-'))
process.env.BINDERS_WORKTREES_DIR ??= mkdtempSync(join(tmpdir(), 'binders-test-worktrees-'))
import { Actions } from '../../hub/src/actions.ts'
import { Auth } from '../../hub/src/auth.ts'
import { Backends, CloudRuns } from '../../hub/src/cloud/runs.ts'
import { LocalBackend } from '../../hub/src/cloud/local.ts'
import { GitHubConnection } from '../../hub/src/githubConnection.ts'
import { Hub } from '../../hub/src/hub.ts'
import { MemoryKV } from '../../hub/src/kv.ts'
import { MemoryLog } from '../../hub/src/log.ts'
import { Sealer } from '../../hub/src/secrets.ts'
import { buildServer } from '../../hub/src/server.ts'
import { Spaces } from '../../hub/src/spaces.ts'
import { Webhooks } from '../../hub/src/webhooks.ts'
import { until } from '../../hub/test/helpers.ts'

// A cloud run end to end on the hub's own machine: the hub starts `binders-runner boot` for a card, the machine asks
// for its run, clones the repo, takes the card as any runner does (a stand-in agent finishing it), and ends.

const standIn = `
import { Client } from '${pathToFileURL(join(import.meta.dirname, '../node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js')).href}'
import { StreamableHTTPClientTransport } from '${pathToFileURL(join(import.meta.dirname, '../node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js')).href}'
import { existsSync, writeFileSync } from 'node:fs'
const client = new Client({ name: 'stand-in', version: '1' })
await client.connect(new StreamableHTTPClientTransport(new URL(process.env.BINDERS_URL + '/mcp'), { requestInit: { headers: { authorization: 'Bearer ' + process.env.BINDERS_TOKEN } } }))
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-1' }))
if (process.argv[3] === 'ask' && process.env.BINDERS_RESUME !== '1') {
  // The first run: some work, then a question for a person, and the card left unfinished.
  writeFileSync('notes.txt', 'half done\\n')
  await client.callTool({ name: 'ask', arguments: { id: process.env.BINDERS_CARD, question: 'Which port?' } })
} else {
  writeFileSync(process.argv[2], JSON.stringify({ cwd: process.cwd(), readme: existsSync('README.md'), notes: existsSync('notes.txt') }))
  await client.callTool({ name: 'complete_task', arguments: { id: process.env.BINDERS_CARD, summary: 'Done on a cloud run.' } })
}
console.log(JSON.stringify({ type: 'result', result: 'All done.' }))
await client.close()
`

describe('binders-runner boot', () => {
  it('takes the one job its run is for, in a clone of the repo, and ends the run', { timeout: 90_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'binders-boot-'))
    // The repo the machine clones: a bare repo with one commit, reached as GitHub would be.
    const source = join(dir, 'source')
    execFileSync('git', ['init', '-q', '-b', 'main', source])
    await writeFile(join(source, 'README.md'), '# App\n')
    execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-am', 'first', '--allow-empty'])
    execFileSync('git', ['-C', source, 'add', 'README.md'])
    execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'readme'])
    const bare = join(dir, 'app.git')
    execFileSync('git', ['clone', '-q', '--bare', source, bare])

    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }])
    const kv = new MemoryKV()
    const sealer = new Sealer('x')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    github.gitAccess = async () => ({ url: pathToFileURL(bare).href, token: 'unused' })
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const actions = new Actions(hub, github)
    const backends = new Backends()
    backends.add(new LocalBackend({ root: join(dir, 'runs'), runner: join(import.meta.dirname, '../src/main.ts') }))
    let url = ''
    const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions) } as never as Parameters<typeof Spaces.of>[1][number]['space']
    const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space }]), { auth, backends }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const cloud = new CloudRuns({ hub, kv: new MemoryKV(), auth, space: 'test', backends, hubUrl: url, release: (agentId, cardId, why) => actions.releaseUnheard(agentId, cardId, why), everyMs: 500 })
    ;(space as { cloud?: CloudRuns }).cloud = cloud
    const script = join(dir, 'stand-in.mjs')
    const seen = join(dir, 'seen.json')
    await writeFile(script, standIn)
    try {
      const marker = join(dir, 'setup-ran')
      const agent = await actions.putAgent('you', { name: 'Cloudy', repos: ['acme/app'], runner: { tool: 'custom', access: 'full', timeoutMinutes: 1, worktrees: false, command: `node ${script} ${seen}` }, cloud: { on: true, backend: 'local', most: 1, setup: `test -f README.md && echo ran > '${marker}'` } } as never)
      const card = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Add a health check', meantFor: agent.id })
      await cloud.start()
      await until(() => hub.state.cards.find((c) => c.id === card.id)?.stage === 'live', 60_000)
      const seenThere = JSON.parse(await readFile(seen, 'utf8')) as { cwd: string; readme: boolean }
      assert.equal(seenThere.readme, true, 'it worked in a clone of the repo')
      assert.equal((await readFile(marker, 'utf8')).trim(), 'ran', 'its setup ran in the clone, before the job')
      assert.match(seenThere.cwd, /run-[0-9a-f]{8}-card-/, 'in a worktree of the run’s own')
      // The machine said it was done: the run is over, and its token with it.
      await until(() => cloud.list().length === 0, 20_000)
      assert.deepEqual(hub.presence()[agent.id]?.runs ?? [], [])
    } finally {
      await cloud.stop()
      await app.close()
    }
  })

  it('keeps an unfinished card’s work on its branch, and the next run, on a fresh machine, carries on from it', { timeout: 120_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'binders-boot-'))
    const source = join(dir, 'source')
    execFileSync('git', ['init', '-q', '-b', 'main', source])
    await writeFile(join(source, 'README.md'), '# App\n')
    execFileSync('git', ['-C', source, 'add', 'README.md'])
    execFileSync('git', ['-C', source, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'readme'])
    const bare = join(dir, 'app.git')
    execFileSync('git', ['clone', '-q', '--bare', source, bare])
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Server' } }])
    const kv = new MemoryKV()
    const sealer = new Sealer('x')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    github.gitAccess = async () => ({ url: pathToFileURL(bare).href, token: 'unused' })
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const actions = new Actions(hub, github)
    const backends = new Backends()
    backends.add(new LocalBackend({ root: join(dir, 'runs'), runner: join(import.meta.dirname, '../src/main.ts') }))
    const space = { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions) } as never as Parameters<typeof Spaces.of>[1][number]['space']
    const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space }]), { auth, backends }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const cloud = new CloudRuns({ hub, kv: new MemoryKV(), auth, space: 'test', backends, hubUrl: url, release: (agentId, cardId, why) => actions.releaseUnheard(agentId, cardId, why), everyMs: 500 })
    ;(space as { cloud?: CloudRuns }).cloud = cloud
    const script = join(dir, 'stand-in.mjs')
    const seen = join(dir, 'seen.json')
    await writeFile(script, standIn)
    // Each run's worktrees in a folder of its own: as two machines would, with nothing of the first left for the second.
    try {
      const agent = await actions.putAgent('you', { name: 'Asker', repos: ['acme/app'], runner: { tool: 'custom', access: 'full', timeoutMinutes: 1, worktrees: true, command: `node ${script} ${seen} ask` }, cloud: { on: true, backend: 'local', most: 1 } } as never)
      const card = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Pick a port', meantFor: agent.id })
      await cloud.start()
      await until(() => hub.state.cards.find((c) => c.id === card.id)?.needsYou === 'Which port?', 60_000)
      await until(() => cloud.list().length === 0, 30_000)
      // The first run's work went to the card's branch, though its machine is gone.
      const kept = execFileSync('git', ['--git-dir', bare, 'show', `binders/${card.id}:notes.txt`]).toString()
      assert.equal(kept, 'half done\n')
      rmSync(process.env.BINDERS_WORKTREES_DIR!, { recursive: true, force: true })
      mkdirSync(process.env.BINDERS_WORKTREES_DIR!, { recursive: true })
      await actions.comment('you', card.id, 'Use 8080.')
      await until(() => hub.state.cards.find((c) => c.id === card.id)?.stage === 'live', 60_000)
      const there = JSON.parse(await readFile(seen, 'utf8')) as { notes: boolean }
      assert.equal(there.notes, true, 'the second run started from the first one’s work')
    } finally {
      await cloud.stop()
      await app.close()
    }
  })
})
