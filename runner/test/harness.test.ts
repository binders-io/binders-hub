import './tidy.ts'
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Actions } from '../../hub/src/actions.ts'
import { Auth } from '../../hub/src/auth.ts'
import { GitHubConnection } from '../../hub/src/githubConnection.ts'
import { Hub } from '../../hub/src/hub.ts'
import { MemoryKV } from '../../hub/src/kv.ts'
import { MemoryLog } from '../../hub/src/log.ts'
import { Sealer } from '../../hub/src/secrets.ts'
import { buildServer } from '../../hub/src/server.ts'
import { Spaces } from '../../hub/src/spaces.ts'
import { Webhooks } from '../../hub/src/webhooks.ts'
import { BrainSettingsStore } from '../../hub/src/brain/settings.ts'
import { EndpointAgents } from '../../hub/src/agent/endpoint.ts'
import { Runner } from '../src/runner.ts'
import { Background, command, commandMemoryMost, eventLine, fetchMost, todoTool, webFetch, failedBecause, fitted, fitting, globSpec, globTest, hearing, hubModel, inside, machineModel, reminder, repoTools, runsTests, sessionTurns, testedBeforeDone, thinking, work, workRules } from '../src/harness.ts'
import { Desk } from '../src/desk.ts'
import { stepFrom } from '../../shared/openaiStep.ts'
import { hideSecrets, StreamReader } from '../src/stream.ts'
import type { LoopTurn, Step, StepModel, Tool } from '../../shared/agent.ts'
import { pageWords } from '../../shared/markup.ts'

// The runner's own files (its sessions, its held runs) go in a home of the tests' own.
process.env.BINDERS_HOME ??= mkdtempSync(join(tmpdir(), 'binders-home-'))

/** A small repo of its own, in a folder that's removed afterwards. */
async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'binders-work-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test')
  await mkdir(join(dir, 'src'))
  await writeFile(join(dir, 'src', 'header.ts'), 'export const title = "Hello"\nexport const color = "blue"\nexport const size = 12\n')
  await writeFile(join(dir, 'README.md'), '# Site\n\nThe header is blue.\n')
  await writeFile(join(dir, '.gitignore'), 'ignored.txt\n')
  await writeFile(join(dir, 'ignored.txt'), 'not for git\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'first')
  return { dir, git, remove: () => rm(dir, { recursive: true, force: true }) }
}

const tool = (tools: Tool[], name: string) => {
  const found = tools.find((t) => t.spec.name === name)
  if (!found) throw new Error(`no tool ${name}`)
  return (input: unknown) => found.run(input)
}

const call = (id: string, name: string, input: unknown = {}) => ({ id, name, input })
const says = (text: string): Step => ({ text, calls: [], stop: 'end', usage: { in: 10, out: 5 } })
const wants = (...calls: ReturnType<typeof call>[]): Step => ({ text: '', calls, stop: 'tools', usage: { in: 100, out: 20 } })
const scripted = (...steps: Step[]): StepModel => {
  let n = 0
  return { label: 'scripted', step: async () => steps[Math.min(n++, steps.length - 1)] }
}

describe('a web page as words', () => {
  it('keeps its words, its code as it’s laid out and where its links go, and leaves out what it doesn’t show', () => {
    const page = `<!doctype html><html><head><title>Retry &amp; backoff</title><style>pre { color: red }</style>
      <script>const s = '<pre>not code</pre>'; if (a < b) go()</script></head>
      <body><!-- <pre>a comment</pre> --><h1>Retrying</h1><p>Use <code>retry()</code> as in the <a href="/guide/start.html#top">guide</a>
      or <a href="https://example.com/x">https://example.com/x</a>, never <a href="#note">here</a> or <a href="javascript:void(0)">this</a>.<a href="/"><img src="logo.png"></a></p>
      <pre class="python"><span class="k">def</span> <span class="nf">go</span>():
    <span class="k">if</span> a &lt; b:<br>        <span class="k">return</span> 1</pre>
      <ul><li>One</li><li>Two</li></ul></body></html>`
    const words = pageWords(page, 'https://docs.example.com/api/retry.html')
    assert.equal(words, [
      'Retry & backoff\n\nRetrying\nUse retry() as in the guide (https://docs.example.com/guide/start.html#top) or https://example.com/x, never here or this.',
      '```\ndef go():\n    if a < b:\n        return 1\n```',
      'One\nTwo',
    ].join('\n\n'))
  })

  it('reads a page built to make it look again and again in about the time it takes to read it', () => {
    for (const page of ['<pre>'.repeat(50_000), '<a href="x">'.repeat(50_000), '<script>'.repeat(50_000), '<!--'.repeat(50_000), `<a href="${'x'.repeat(100_000)}`, '<'.repeat(200_000)]) {
      const started = performance.now()
      pageWords(page, 'https://example.com/')
      assert.ok(performance.now() - started < 500, `${page.slice(0, 12)}… took ${Math.round(performance.now() - started)} ms`)
    }
  })
})

describe('reading the web', () => {
  const site = async (handle: (path: string) => { status?: number; type?: string; body: string | Buffer; location?: string }) => {
    let asked = 0
    const server = createServer((req, res) => {
      asked++
      const page = handle(req.url ?? '/')
      res.writeHead(page.status ?? 200, { ...(page.type ? { 'content-type': page.type } : {}), ...(page.location ? { location: page.location } : {}) })
      res.end(page.body)
    })
    await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return { base, asked: () => asked, close: () => new Promise<void>((ok) => server.close(() => ok())) }
  }

  it('reads a page as words, follows where it moved, and says what it answered', async () => {
    const web = await site((path) =>
      path === '/old' ? { status: 301, location: '/docs', body: '' }
      : path === '/docs' ? { type: 'text/html; charset=utf-8', body: '<html><body><h1>Docs</h1><p>See <a href="/api">the API</a>.</p></body></html>' }
      : path === '/notes.txt' ? { type: 'text/plain', body: 'line one\n    indented' }
      : path === '/logo.png' ? { type: 'image/png', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0]) }
      : { status: 404, type: 'text/html', body: '<p>No such page</p>' })
    const tool = webFetch()
    assert.equal(tool.readOnly, true)
    assert.equal(await tool.run({ url: `${web.base}/old` }), `${web.base}/docs (from ${web.base}/old)\n\nDocs\nSee the API (${web.base}/api).`)
    assert.equal(await tool.run({ url: `${web.base}/notes.txt` }), `${web.base}/notes.txt\n\nline one\n    indented`)
    assert.match(await tool.run({ url: `${web.base}/logo.png` }), /It’s image\/png, 7 bytes: nothing to read as words\./)
    assert.equal(await tool.run({ url: `${web.base}/missing` }), `${web.base}/missing\nIt answered 404 Not Found.\n\nNo such page`)
    await web.close()
  })

  it('gives a long page a part at a time, from what it read once', async () => {
    const long = Array.from({ length: 3000 }, (_, i) => `Line ${i} of the changelog.`).join('\n')
    const web = await site(() => ({ type: 'text/plain', body: long }))
    const tool = webFetch()
    const first = await tool.run({ url: `${web.base}/changes` })
    const whole = `${web.base}/changes\n\n${long}`
    assert.ok(first.startsWith(whole.slice(0, fetchMost.chars)))
    assert.match(first, new RegExp(`\\(Characters 1 to ${fetchMost.chars.toLocaleString('en')} of ${whole.length.toLocaleString('en')}: read on from ${(fetchMost.chars + 1).toLocaleString('en')}\\.\\)$`))
    const next = await tool.run({ url: `${web.base}/changes#later`, from: fetchMost.chars + 1 })
    assert.ok(next.startsWith(whole.slice(fetchMost.chars, fetchMost.chars * 2)))
    assert.equal(web.asked(), 1, 'reading on doesn’t fetch it again')
    assert.match(await tool.run({ url: `${web.base}/changes`, from: whole.length + 5 }), /there’s nothing from/)
    await web.close()
  })

  it('reads only so much of a page', async () => {
    const web = await site(() => ({ type: 'text/plain', body: 'x'.repeat(fetchMost.bytes + 100_000) }))
    const read = await webFetch().run({ url: `${web.base}/big` })
    assert.match(read, /\(Only its first 5 MB were read\.\)/)
    assert.match(read, new RegExp(`of ${(fetchMost.bytes + `${web.base}/big\n(Only its first 5 MB were read.)\n\n`.length).toLocaleString('en')}:`))
    await web.close()
  })

  it('reads only http and https, without names or passwords, and says why one couldn’t be read', async () => {
    const tool = webFetch()
    await assert.rejects(() => tool.run({ url: 'file:///etc/passwd' }), /Only http and https/)
    await assert.rejects(() => tool.run({ url: 'docs/page' }), /Give a whole address/)
    await assert.rejects(() => tool.run({ url: 'https://me:secret@example.com/' }), /Leave names and passwords out/)
    const web = await site(() => ({ body: '' }))
    const gone = web.base
    await web.close()
    await assert.rejects(() => tool.run({ url: `${gone}/x` }), new RegExp(`Couldn’t read ${gone}/x: .*ECONNREFUSED`))
  })

  it('is only given with run: an agent that can’t run commands doesn’t reach the web either', async () => {
    const root = await mkdtemp(join(tmpdir(), 'binders-fetch-'))
    assert.ok(repoTools(root, 'full').some((tool) => tool.spec.name === 'web_fetch'))
    assert.ok(!repoTools(root, 'edits').some((tool) => tool.spec.name === 'web_fetch'))
    await rm(root, { recursive: true, force: true })
  })
})

describe('a place inside the repo', () => {
  it('is any path under it, there yet or not, and nothing that leads out', async () => {
    const { dir, remove } = await repo()
    const outside = await mkdtemp(join(tmpdir(), 'binders-out-'))
    try {
      await symlink(outside, join(dir, 'way-out'))
      assert.ok((await inside(dir, 'src/header.ts')).endsWith(join('src', 'header.ts')))
      assert.ok((await inside(dir, 'src/new/deep/file.ts')).endsWith(join('src', 'new', 'deep', 'file.ts')))
      await assert.rejects(() => inside(dir, '../elsewhere.txt'), /outside the repo/)
      await assert.rejects(() => inside(dir, '/etc/passwd'), /outside the repo/)
      await assert.rejects(() => inside(dir, 'way-out/secret.txt'), /leads outside the repo/)
    } finally {
      await remove()
      await rm(outside, { recursive: true, force: true })
    }
  })
})

describe('the tools for a repo', () => {
  it('runs commands with a $TMPDIR it may write scratch files in, on a machine that sets none', async () => {
    const { dir, remove } = await repo()
    try {
      const { TMPDIR: _none, ...env } = process.env
      const run = tool(repoTools(dir, 'full', env), 'run')
      assert.match(await run({ command: 'echo "tmp=$TMPDIR"' }), new RegExp(`tmp=${tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
    } finally {
      await remove()
    }
  })

  it('reads a file with its line numbers, a part at a time, and says what isn’t there to read', async () => {
    const { dir, remove } = await repo()
    try {
      const read = tool(repoTools(dir, 'edits'), 'read_file')
      assert.equal(await read({ path: 'src/header.ts' }), '1\texport const title = "Hello"\n2\texport const color = "blue"\n3\texport const size = 12\n4\t')
      assert.equal(await read({ path: 'src/header.ts', from: 2, lines: 1 }), '2\texport const color = "blue"\n(4 lines in all. The next starts at 3.)')
      await assert.rejects(() => read({ path: 'src/missing.ts' }), /There is no file src\/missing\.ts/)
      await assert.rejects(() => read({ path: 'src' }), /is a folder/)
      await writeFile(join(dir, 'blob.bin'), Buffer.from([1, 2, 0, 3]))
      await assert.rejects(() => read({ path: 'blob.bin' }), /isn’t text/)
      await assert.rejects(() => read({ path: '../outside.txt' }), /outside the repo/)
    } finally {
      await remove()
    }
  })

  it('lists what git tracks and what’s new, not what it ignores, and finds lines by a pattern', async () => {
    const { dir, remove } = await repo()
    try {
      await writeFile(join(dir, 'src', 'fresh.ts'), 'export const fresh = true\n')
      const tools = repoTools(dir, 'edits')
      assert.deepEqual((await tool(tools, 'list_files')({})).split('\n').sort(), ['.gitignore', 'README.md', 'src/fresh.ts', 'src/header.ts'])
      assert.deepEqual((await tool(tools, 'list_files')({ path: 'src' })).split('\n').sort(), ['src/fresh.ts', 'src/header.ts'])
      assert.equal(await tool(tools, 'search')({ pattern: 'blue' }), 'README.md:3:The header is blue.\nsrc/header.ts:2:export const color = "blue"')
      assert.equal(await tool(tools, 'search')({ pattern: 'col(o|ou)r', path: 'src' }), 'src/header.ts:2:export const color = "blue"')
      assert.equal(await tool(tools, 'search')({ pattern: 'purple' }), 'Nothing matches.')
      await assert.rejects(() => tool(tools, 'search')({ pattern: '' }), /Say what to look for/)

      // By file name, ignoring case, with lines around, or the files alone.
      assert.deepEqual((await tool(tools, 'list_files')({ pattern: '*.ts' })).split('\n').sort(), ['src/fresh.ts', 'src/header.ts'])
      assert.equal(await tool(tools, 'list_files')({ path: 'src', pattern: 'head*' }), 'src/header.ts')
      assert.equal(await tool(tools, 'search')({ pattern: 'BLUE', ignore_case: true, glob: '*.ts' }), 'src/header.ts:2:export const color = "blue"')
      assert.equal(await tool(tools, 'search')({ pattern: 'color', context: 1 }), 'src/header.ts-1-export const title = "Hello"\nsrc/header.ts:2:export const color = "blue"\nsrc/header.ts-3-export const size = 12')
      assert.equal(await tool(tools, 'search')({ pattern: 'blue', files_only: true }), 'README.md\nsrc/header.ts')
    } finally {
      await remove()
    }
  })

  it('lists and searches a folder that isn’t a checkout of its own as it would one: one a repo around it ignores, or in no repo at all', async () => {
    const outer = await mkdtemp(join(tmpdir(), 'binders-outer-'))
    try {
      execFileSync('git', ['init', '-q'], { cwd: outer })
      await writeFile(join(outer, '.gitignore'), 'work/\n')
      for (const dir of [join(outer, 'work', 'task'), await mkdtemp(join(tmpdir(), 'binders-plain-'))]) {
        try {
          await mkdir(join(dir, 'src'), { recursive: true })
          await mkdir(join(dir, 'node_modules', 'left'), { recursive: true })
          await writeFile(join(dir, 'src', 'header.ts'), 'export const title = "Hello"\nexport const color = "blue"\nexport const size = 12\n')
          await writeFile(join(dir, 'src', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0x62, 0x6c, 0x75, 0x65]))
          await writeFile(join(dir, 'README.md'), '# Site\n\nThe header is blue.\n')
          await writeFile(join(dir, 'node_modules', 'left', 'index.js'), 'blue\n')
          const tools = repoTools(dir, 'edits')
          assert.deepEqual((await tool(tools, 'list_files')({})).split('\n').sort(), ['README.md', 'src/header.ts', 'src/logo.png'])
          assert.equal(await tool(tools, 'list_files')({ pattern: '*.ts' }), 'src/header.ts')
          assert.equal(await tool(tools, 'list_files')({ path: 'src', pattern: 'head*' }), 'src/header.ts')
          assert.equal(await tool(tools, 'search')({ pattern: 'blue' }), 'README.md:3:The header is blue.\nsrc/header.ts:2:export const color = "blue"')
          assert.equal(await tool(tools, 'search')({ pattern: 'col(o|ou)r', path: 'src' }), 'src/header.ts:2:export const color = "blue"')
          assert.equal(await tool(tools, 'search')({ pattern: 'purple' }), 'Nothing matches.')
          assert.equal(await tool(tools, 'search')({ pattern: 'BLUE', ignore_case: true, glob: '*.ts' }), 'src/header.ts:2:export const color = "blue"')
          assert.equal(await tool(tools, 'search')({ pattern: 'color', context: 1 }), 'src/header.ts-1-export const title = "Hello"\nsrc/header.ts:2:export const color = "blue"\nsrc/header.ts-3-export const size = 12')
          assert.equal(await tool(tools, 'search')({ pattern: 'blue', files_only: true }), 'README.md\nsrc/header.ts')
          assert.equal(await tool(tools, 'search')({ pattern: 'title|size', path: 'src/header.ts', context: 0 }), 'src/header.ts:1:export const title = "Hello"\nsrc/header.ts:3:export const size = 12')
          await assert.rejects(() => tool(tools, 'search')({ pattern: '(unclosed' }), /./)
        } finally {
          if (!dir.startsWith(outer)) await rm(dir, { recursive: true, force: true })
        }
      }
    } finally {
      await rm(outer, { recursive: true, force: true })
    }
  })

  it('reads a glob as git does: a name anywhere below the folder, a path from the folder down', () => {
    const t = (folder: string, glob: string, file: string) => globTest(folder, glob)(file)
    assert.equal(t('.', '*.py', 'a/b/c.py'), true)
    assert.equal(t('.', '*.py', 'c.pyc'), false)
    assert.equal(t('.', 'src/*.ts', 'src/a.ts'), true)
    assert.equal(t('.', 'src/*.ts', 'src/lib/a.ts'), false)
    assert.equal(t('.', 'src/**/*.ts', 'src/lib/deep/a.ts'), true)
    assert.equal(t('.', 'src/**/*.ts', 'src/a.ts'), true)
    assert.equal(t('src', 'test_?.py', 'src/x/test_1.py'), true)
    assert.equal(t('src', 'test_?.py', 'lib/test_1.py'), false)
    assert.equal(t('.', '*.{ts,tsx}', 'a/b.tsx'), true)
    assert.equal(t('.', '*.{ts,tsx}', 'a/b.js'), false)
    assert.equal(t('.', 'a+b.(c).md', 'a+b.(c).md'), true)
  })

  it('makes a glob a pathspec that finds names anywhere under the folder', () => {
    assert.equal(globSpec('.', '*.py'), '":(glob)**/*.py"')
    assert.equal(globSpec('src', 'lib/**/*.ts'), '":(glob)src/lib/**/*.ts"')
    assert.equal(globSpec('src/', './*.ts'), '":(glob)src/*.ts"')
  })

  it('changes exact text that’s there once, and says why when it can’t', async () => {
    const { dir, remove } = await repo()
    try {
      const edit = tool(repoTools(dir, 'edits'), 'edit_file')
      assert.equal(await edit({ path: 'src/header.ts', old: 'color = "blue"', new: 'color = "$&green"' }), 'Changed src/header.ts.')
      assert.match(await readFile(join(dir, 'src', 'header.ts'), 'utf8'), /color = "\$&green"\n/, 'the new text goes in as written')
      await assert.rejects(() => edit({ path: 'src/header.ts', old: 'color = "red"', new: 'x' }), /isn’t in the file as you gave it/)
      await assert.rejects(() => edit({ path: 'src/header.ts', old: 'export const', new: 'const' }), /is in the file 3 times/)
      assert.equal(await edit({ path: 'src/header.ts', old: 'export const', new: 'const', all: true }), 'Changed src/header.ts in 3 places.')
      assert.ok(!(await readFile(join(dir, 'src', 'header.ts'), 'utf8')).includes('export'))
      await assert.rejects(() => edit({ path: 'src/none.ts', old: 'a', new: 'b' }), /There is no file/)
      await assert.rejects(() => edit({ path: 'src/header.ts', old: '', new: 'b' }), /To make a new file, use write_file/)
    } finally {
      await remove()
    }
  })

  it('writes a new file with the folders on its way, writes over one, and leaves git’s own files alone', async () => {
    const { dir, remove } = await repo()
    try {
      const write = tool(repoTools(dir, 'edits'), 'write_file')
      assert.equal(await write({ path: 'docs/guide/start.md', content: '# Start\n' }), 'Made docs/guide/start.md.')
      assert.equal(await readFile(join(dir, 'docs', 'guide', 'start.md'), 'utf8'), '# Start\n')
      assert.equal(await write({ path: 'README.md', content: '# New\n' }), 'Wrote over README.md.')
      await assert.rejects(() => write({ path: '.git/config', content: 'x' }), /Git’s own files/)
      await assert.rejects(() => write({ path: '../escape.txt', content: 'x' }), /outside the repo/)
    } finally {
      await remove()
    }
  })

  it('runs a command only with full access, says how it ended, and stops one that takes too long', async () => {
    const { dir, remove } = await repo()
    try {
      assert.equal(repoTools(dir, 'edits').some((t) => t.spec.name === 'run'), false)
      const run = tool(repoTools(dir, 'full', { ...process.env, BINDERS_TOKEN: 'bnd_secret-token' }), 'run')
      assert.equal(await run({ command: 'echo hello && ls src' }), 'It ended with 0.\nhello\nheader.ts')
      assert.match(await run({ command: 'echo oops >&2; exit 3' }), /^It ended with 3\.\noops$/)
      assert.match(await run({ command: 'sleep 5', timeout_seconds: 1 }), /^It was stopped after 1 seconds\./)
      assert.equal(await run({ command: 'echo "token:[$BINDERS_TOKEN]"' }), 'It ended with 0.\ntoken:[]', 'what the model runs doesn’t get the agent’s token')
      await assert.rejects(() => run({ command: '   ' }), /Say what to run/)
    } finally {
      await remove()
    }
  })

  it('cuts a long printout to its end', async () => {
    const { dir, remove } = await repo()
    try {
      const ran = await command('for i in $(seq 1 400); do echo "line $i of the output"; done', dir, { ms: 10_000, most: 500 })
      assert.equal(ran.code, 0)
      assert.match(ran.out, /^\(Its first \d+ characters were left out\.\)\n/)
      assert.ok(ran.out.trimEnd().endsWith('line 400 of the output'))
    } finally {
      await remove()
    }
  })
})

describe('the conversation, as it’s sent', () => {
  const toolTurn = (text: string): LoopTurn => ({ role: 'tool', results: [{ id: 'c', name: 'read_file', text }] })

  it('is sent whole while it fits', () => {
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go' }, toolTurn('x'.repeat(1000))]
    assert.equal(fitted(turns, 5000), turns)
  })

  it('is cut in one go well under what’s sent, and the cut kept, so it starts the same from one step to the next', () => {
    const fit = fitting(20_000, 12_000)
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go' }]
    const sent: LoopTurn[][] = []
    for (let i = 0; i < 40; i++) {
      turns.push({ role: 'assistant', text: `step ${i}`, calls: [{ id: `c${i}`, name: 'read_file', input: { path: `f${i}` } }] }, toolTurn(`${i}:${'x'.repeat(1000)}`))
      sent.push(fit([...turns]))
    }
    const size = (all: LoopTurn[]) => JSON.stringify(all).length
    assert.ok(sent.every((one) => size(one) < 26_000), 'never far past what’s sent')
    // Each step sends what the step before sent, and more after it: the start a server cached is the same, except at
    // the few steps where it was cut again, all at once.
    const changes = (all: LoopTurn[][]) => all.slice(1).filter((one, i) => JSON.stringify(one.slice(0, all[i].length)) !== JSON.stringify(all[i])).length
    // fitted, which cuts as little as it can, changes the start at every step past the most.
    const each = Array.from({ length: 40 }, (_, n) => fitted(turns.slice(0, 1 + 2 * (n + 1)), 20_000))
    assert.ok(changes(sent) > 0 && changes(sent) * 3 <= changes(each), `cut again at ${changes(sent)} of 39 steps, where fitted changed ${changes(each)}`)
  })

  it('has what older tools returned cut to its first lines once it has grown past what’s sent, and the last turns left whole', () => {
    const turns: LoopTurn[] = [{ role: 'user', text: 'Go' }, ...Array.from({ length: 12 }, (_x, i) => toolTurn(`${i}:${'x'.repeat(2000)}`))]
    const sent = fitted(turns, 12_000)
    const texts = sent.flatMap((turn) => (turn.role === 'tool' ? [turn.results[0].text] : []))
    assert.match(texts[0], /^0:x{298}\n\(The rest of what this returned was left out/)
    assert.equal(texts.at(-1), `11:${'x'.repeat(2000)}`)
    assert.equal(texts.slice(-8).every((text) => text.length === text.indexOf(':') + 1 + 2000), true)
    assert.equal((turns[1] as Extract<LoopTurn, { role: 'tool' }>).results[0].text.length, 2002, 'the conversation itself isn’t changed')
  })
})

describe('a command’s memory', () => {
  // On the benchmark a model's check built list(permutations(range(176))): it took a Mac from 204 GB free to none in
  // 20 seconds, and the model server on it went down with it.
  const gb = 2 ** 30
  it('is at most a quarter of the machine’s, never less than 8 GB, or what BINDERS_COMMAND_MEMORY_GB says', () => {
    assert.equal(commandMemoryMost({}, 512 * gb), 128 * gb)
    assert.equal(commandMemoryMost({}, 16 * gb), 8 * gb)
    assert.equal(commandMemoryMost({ BINDERS_COMMAND_MEMORY_GB: '2' }, 512 * gb), 2 * gb)
    assert.equal(commandMemoryMost({ BINDERS_COMMAND_MEMORY_GB: '0' }, 512 * gb), 0, 'no limit')
    assert.equal(commandMemoryMost({ BINDERS_COMMAND_MEMORY_GB: 'lots' }, 512 * gb), 128 * gb)
  })

  it('stops a command, and what it started, that holds more, and says so to the model', async () => {
    // Grows by 16 MB every 50 ms, up to 1.5 GB, and waits: stopped long before.
    const grow = `node -e "const held = []; const t = setInterval(() => { held.push(Buffer.alloc(16 * 2 ** 20, 1)); if (held.length > 96) clearInterval(t) }, 50); setTimeout(() => {}, 20000)"`
    const started = Date.now()
    const ran = await command(`echo starting; ${grow}`, process.cwd(), { ms: 30_000, memory: 200 * 2 ** 20 })
    assert.ok(ran.tooBig! > 200 * 2 ** 20 && ran.tooBig! < 1024 * 2 ** 20, `stopped at ${ran.tooBig}`)
    assert.ok(Date.now() - started < 15_000, 'stopped as it grew, not when it ended')
    assert.equal(ran.timedOut, false)
    assert.match(ran.out, /starting/)

    const { dir, remove } = await repo()
    try {
      const run = tool(repoTools(dir, 'full', { ...process.env, BINDERS_COMMAND_MEMORY_GB: '0.2' }), 'run')
      assert.match(await run({ command: grow }), /^It was stopped: it held more than 0\.2 GB of memory \(0\.\d GB\)\. Check with less/)
      assert.equal(await run({ command: 'echo small' }), 'It ended with 0.\nsmall', 'one that holds little runs as before')
    } finally {
      await remove()
    }
  })
})

describe('a command whose memory can’t be read', () => {
  // In a macOS sandbox that won't start ps, the first version of the most crashed the agent at its first command.
  it('runs as before, whether looking fails at once, later or says nothing, and isn’t asked again', async () => {
    for (const memoryOf of [
      () => { throw new Error('spawn EPERM') },
      () => Promise.reject(new Error('ps: no such file')),
      () => Promise.resolve(undefined),
    ]) {
      let asked = 0
      const ran = await command('sleep 1.6; echo finished', process.cwd(), { ms: 10_000, memory: 2 ** 20, memoryOf: () => { asked++; return memoryOf() as Promise<number | undefined> } })
      assert.equal(ran.code, 0)
      assert.equal(ran.out, 'finished\n')
      assert.equal(ran.tooBig, undefined)
      assert.equal(asked, 1, 'it stops looking once it can’t')
    }
  })
})

describe('commands that go on running', () => {
  // A dev server started with & held the run tool until its two minutes were up, and it was reported as stopped: the
  // model took it for a hang. Claude Code runs such a command in the background; so does this agent now.
  // Whether a process whose command line has `pattern` is running: from /proc where there is one (the hub's test
  // container has no ps or pgrep), else pgrep.
  const alive = (pattern: string) => {
    if (existsSync('/proc/self/cmdline')) {
      return readdirSync('/proc').some((name) => {
        if (!/^\d+$/.test(name)) return false
        try { return readFileSync(`/proc/${name}/cmdline`, 'utf8').replace(/\0/g, ' ').includes(pattern) } catch { return false }
      })
    }
    try { execFileSync('pgrep', ['-f', pattern]); return true } catch { return false }
  }

  it('in the foreground, ends a moment after its shell does, stopping what it left printing, and says so', async () => {
    const mark = `sleep 31.${process.pid}`
    const started = Date.now()
    const ran = await command(`${mark} & echo started`, process.cwd(), { ms: 20_000 })
    assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`)
    assert.deepEqual({ code: ran.code, timedOut: ran.timedOut, leftRunning: ran.leftRunning, out: ran.out }, { code: 0, timedOut: false, leftRunning: true, out: 'started\n' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(alive(mark), false, 'what it left is gone')
    // One that sends its output elsewhere holds nothing: it ends at once, as before, and isn't touched.
    const quiet = await command('echo done', process.cwd(), { ms: 20_000 })
    assert.equal(quiet.leftRunning, undefined)
  })

  it('in the background, runs on, is read as it goes, and stops when asked', async () => {
    const { dir, remove } = await repo()
    const background = new Background()
    try {
      const tools = repoTools(dir, 'full', process.env, background)
      const run = tool(tools, 'run')
      const output = tool(tools, 'command_output')
      const stopIt = tool(tools, 'stop_command')
      assert.equal(tools.find((t) => t.spec.name === 'command_output')?.readOnly, true, 'it only looks, so it goes with other looks')
      const server = `node -e "console.log('listening on 4999'); let n = 0; setInterval(() => console.log('tick ' + ++n), 200)"`
      const started = Date.now()
      const first = await run({ command: server, background: true })
      assert.ok(Date.now() - started < 4_000)
      assert.match(first, /^Started it as bg-1\.\nIt’s still running \(\d+ seconds so far\)\.\nlistening on 4999/)
      await new Promise((resolve) => setTimeout(resolve, 700))
      const later = await output({ id: 'bg-1' })
      assert.match(later, /^It’s still running/)
      assert.match(later, /tick \d+/)
      assert.doesNotMatch(later, /listening/, 'only what’s new')
      const stopped = await stopIt({ id: 'bg-1' })
      assert.match(stopped, /^It was stopped\./)
      assert.doesNotMatch(stopped, /listening/, 'what was read already isn’t given again')
      assert.match(await output({ id: 'bg-1' }), /^It (was stopped|ended with [^\n]*)\.\n\(Nothing new\.\)$/)

      // One that ends on its own says how, and wait_seconds waits for it.
      assert.match(await run({ command: 'sleep 4; echo built', background: true }), /^Started it as bg-2\.\nIt’s still running \(\d+ seconds so far\)\.\n\(Nothing new\.\)$/)
      assert.match(await output({ id: 'bg-2', wait_seconds: 10 }), /^It ended with 0\.\nbuilt/)
      // One that ends in its first seconds says so at once.
      assert.match(await run({ command: 'echo quick', background: true }), /^Started it as bg-3\.\nIt ended with 0\.\nquick/)
      await assert.rejects(() => output({ id: 'bg-9' }), /No command is called bg-9\. There are: bg-1, bg-2, bg-3\./)
    } finally {
      background.stopAll()
      await remove()
    }
  })

  it('keeps to four at once, and stops all it has when the run ends', async () => {
    const background = new Background()
    const { dir, remove } = await repo()
    try {
      const run = tool(repoTools(dir, 'full', process.env, background), 'run')
      const mark = `sleep 32.${process.pid}`
      for (let i = 0; i < 4; i++) assert.match(await run({ command: `echo up; ${mark}`, background: true }), /^Started it as bg-/)
      await assert.rejects(() => run({ command: 'sleep 5', background: true }), /4 commands are already running: stop one first with stop_command \(bg-1: echo up; sleep 32/)
      assert.equal(alive(mark), true)
      background.stopAll()
      await new Promise((resolve) => setTimeout(resolve, 500))
      assert.equal(alive(mark), false)
    } finally {
      background.stopAll()
      await remove()
    }
  })
})

describe('a command’s output', () => {
  it('keeps what it printed apart from what it said on the side, for a tool that reads its results', async () => {
    const ran = await command('echo found; echo "a warning" >&2; echo more', process.cwd(), { ms: 10_000 })
    assert.equal(ran.code, 0)
    assert.equal(ran.printed, 'found\nmore\n')
    assert.match(ran.out, /found/)
    assert.match(ran.out, /a warning/)
  })
})

describe('what it prints', () => {
  it('prints a reply’s pieces as they come, which the runner reads as what it’s writing, until the reply is whole', () => {
    const reader = new StreamReader()
    const seen: { kind: string; text: string }[] = []
    reader.onTyping = (now) => seen.push(now)
    const hub = new Set<string>()
    for (const event of [
      { type: 'typing' as const, kind: 'reasoning' as const, text: 'The header ' },
      { type: 'typing' as const, kind: 'reasoning' as const, text: 'is blue.' },
      { type: 'typing' as const, kind: 'text' as const, text: 'Making it ' },
      { type: 'typing' as const, kind: 'text' as const, text: 'green.' },
      { type: 'said' as const, text: 'Making it green.' },
    ]) reader.line(eventLine(event, hub)!)
    assert.deepEqual(seen, [
      { kind: 'reasoning', text: 'The header ' },
      { kind: 'reasoning', text: 'The header is blue.' },
      { kind: 'text', text: 'Making it ' },
      { kind: 'text', text: 'Making it green.' },
      { kind: 'text', text: '' },
    ])
    assert.deepEqual(reader.take(true).said, ['Making it green.'], 'the pieces aren’t said twice: the whole reply is')
  })

  it('is the events the runner reads: what it said, each tool with what it was run on, and what came back', () => {
    const reader = new StreamReader()
    const hub = new Set(['complete_task'])
    for (const event of [
      { type: 'said' as const, text: 'Let me look at the header.' },
      { type: 'call' as const, call: call('c1', 'read_file', { path: 'src/header.ts' }) },
      { type: 'result' as const, result: { id: 'c1', name: 'read_file', text: '1\texport const title = "Hello"' } },
      { type: 'call' as const, call: call('c2', 'run', { command: 'npm test' }) },
      { type: 'result' as const, result: { id: 'c2', name: 'run', text: 'It ended with 1.', failed: true } },
      { type: 'call' as const, call: call('c3', 'complete_task', { id: 'card-1', summary: 'Done' }) },
      { type: 'result' as const, result: { id: 'c3', name: 'complete_task', text: 'ok' } },
    ]) reader.line(eventLine(event, hub)!)
    const reading = reader.take()
    assert.deepEqual(reading.said, ['Let me look at the header.'])
    assert.deepEqual(reading.steps, [{ tool: 'Read', text: 'src/header.ts', result: '1\texport const title = "Hello"' }, { tool: 'Bash', text: 'npm test', result: 'Failed: It ended with 1.' }], 'its calls to the hub’s own tools aren’t steps: the card shows those already')
    assert.equal(eventLine({ type: 'said', text: '   ' }, hub), undefined)
  })

  it('reads an agent’s to-do list as its plan, once each time it changes: Claude Code’s, Codex’s and its own', () => {
    const reader = new StreamReader()
    const todo = (id: string, todos: unknown) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'TodoWrite', input: { todos } }] } })
    reader.line(todo('p1', [{ content: 'Find the bug', status: 'in_progress', activeForm: 'Finding it' }, { content: 'Fix it', status: 'pending' }]))
    reader.line(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1', content: 'ok' }] } }))
    const first = reader.take()
    assert.deepEqual(first.plan, [{ text: 'Find the bug', done: false }, { text: 'Fix it', done: false }])
    assert.equal(first.doing, 'Finding it', 'what it’s doing now, as Claude Code words it')
    assert.deepEqual(first.steps, [], 'not a step')
    assert.equal(reader.take().plan, undefined, 'sent once, until it changes')
    reader.line(todo('p2', [{ content: 'Find the bug', status: 'completed' }, { content: 'Fix it', status: 'in_progress' }]))
    reader.line(todo('p3', 'not a list'))
    const second = reader.take()
    assert.deepEqual(second.plan, [{ text: 'Find the bug', done: true }, { text: 'Fix it', done: false }], 'the last good one')
    assert.equal(second.doing, 'Fix it', 'a step without its -ing words goes by its own')
    reader.line(todo('p4', [{ content: 'Find the bug', status: 'completed' }, { content: 'Fix it', status: 'completed' }]))
    assert.equal(reader.take().doing, undefined, 'nothing under way')

    // Codex's todo_list, as it starts and as it's updated.
    const codex = new StreamReader()
    codex.line(JSON.stringify({ type: 'item.started', item: { id: 'i1', type: 'todo_list', items: [{ text: 'Read the code', completed: false }] } }))
    codex.line(JSON.stringify({ type: 'item.updated', item: { id: 'i1', type: 'todo_list', items: [{ text: 'Read the code', completed: true }, { text: 'Change it', completed: false }] } }))
    const fromCodex = codex.take()
    assert.deepEqual(fromCodex.plan, [{ text: 'Read the code', done: true }, { text: 'Change it', done: false }])
    assert.equal(fromCodex.doing, 'Change it', 'Codex’s first step not done')

    // Its own todo_write, through the stream it prints.
    const own = new StreamReader()
    own.line(eventLine({ type: 'call', call: call('c1', 'todo_write', { todos: [{ content: 'Reproduce it', status: 'completed' }, { content: 'Fix it with key sk-ant-api03-abcdefghijklmnop', status: 'pending' }] }) }, new Set())!)
    assert.deepEqual(own.take().plan, [{ text: 'Reproduce it', done: true }, { text: 'Fix it with key sk-ant-…', done: false }], 'with secrets hidden, as steps are')
  })

  it('keeps its own plan with todo_write, and says how far it is', async () => {
    assert.equal(todoTool.readOnly, true)
    assert.equal(await todoTool.run({ todos: [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }] }), 'The plan has 3 steps, 1 done.')
    await assert.rejects(() => todoTool.run({ todos: [] }), /Give the plan as todos/)
    await assert.rejects(() => todoTool.run({}), /Give the plan as todos/)
  })

  it('shows a background command, and reading and stopping it, as Claude Code’s, by the command’s name', () => {
    const reader = new StreamReader()
    for (const event of [
      { type: 'call' as const, call: call('c1', 'run', { command: 'npm run dev', background: true }) },
      { type: 'result' as const, result: { id: 'c1', name: 'run', text: 'Started it as bg-1.' } },
      { type: 'call' as const, call: call('c2', 'command_output', { id: 'bg-1', wait_seconds: 5 }) },
      { type: 'result' as const, result: { id: 'c2', name: 'command_output', text: 'It’s still running.' } },
      { type: 'call' as const, call: call('c3', 'stop_command', { id: 'bg-1' }) },
      { type: 'result' as const, result: { id: 'c3', name: 'stop_command', text: 'It was stopped.' } },
    ]) reader.line(eventLine(event, new Set())!)
    assert.deepEqual(reader.take().steps, [
      { tool: 'Bash', text: 'npm run dev', result: 'Started it as bg-1.' },
      { tool: 'BashOutput', text: 'bg-1', result: 'It’s still running.' },
      { tool: 'KillShell', text: 'bg-1', result: 'It was stopped.' },
    ])
  })
})

describe('testing what it changed before it finishes', () => {
  it('knows a command that runs tests from one that doesn’t', () => {
    for (const ran of ['python -m pytest -q tests/test_tables.py', 'pytest -x', 'py.test', 'python -m unittest discover', 'npm test', 'pnpm run test -- header', 'go test ./...', 'cargo test', 'make check', './gradlew :app:test', 'node --test test/header.test.ts', 'npx vitest run src/header.test.tsx', 'python tests/run.py', 'bundle exec rspec'])
      assert.equal(runsTests(ran), true, ran)
    for (const ran of ['python - <<EOF\nimport markdown\nprint(markdown.markdown("| a |"))\nEOF', 'git diff', 'ls src', 'grep -rn latest src', 'python -c "import header"', 'cat contest.txt'])
      assert.equal(runsTests(ran), false, ran)
  })

  it('tells it once to run the tests for a change it made and didn’t test, as it goes to finish or to complete its card', async () => {
    const { dir, remove } = await repo()
    try {
      const completed: unknown[] = []
      const completeTask: Tool = { spec: { name: 'complete_task', description: 'Finishes the card.', input: { type: 'object', properties: {} } }, run: async (input) => { completed.push(input); return 'Done.' } }
      const tools = (made: Tool[]) => (name: string) => made.find((tool) => tool.spec.name === name)!.run

      // Nothing changed: nothing to say.
      const quiet = testedBeforeDone(repoTools(dir, 'full'))
      assert.equal(await quiet.keepGoing(), undefined)

      // Changed, then finished with no test run since: told, once.
      const once = testedBeforeDone(repoTools(dir, 'full'))
      await tools(once.tools)('edit_file')({ path: 'src/header.ts', old: 'blue', new: 'green' })
      await tools(once.tools)('run')({ command: 'git diff --stat' })
      assert.match(String(await once.keepGoing()), /haven’t run its tests since/)
      assert.equal(await once.keepGoing(), undefined)

      // Changed, then tested: nothing to say.
      const tested = testedBeforeDone(repoTools(dir, 'full'))
      await tools(tested.tools)('write_file')({ path: 'src/footer.ts', content: 'export const footer = 1\n' })
      await tools(tested.tools)('run')({ command: 'node --test src 2>&1; true' })
      assert.equal(await tested.keepGoing(), undefined)

      // A card agent finishing with complete_task is told in that call's answer, and completes when it calls again.
      const card = testedBeforeDone([...repoTools(dir, 'full'), completeTask])
      await tools(card.tools)('edit_file')({ path: 'src/header.ts', old: 'green', new: 'teal' })
      await assert.rejects(() => tools(card.tools)('complete_task')({ id: 'card-1' }), /run the tests that cover what you changed.*call complete_task again/s)
      assert.equal(await tools(card.tools)('complete_task')({ id: 'card-1' }), 'Done.')
      assert.deepEqual(completed, [{ id: 'card-1' }])

      // One that can't run commands isn't told to.
      const editsOnly = testedBeforeDone(repoTools(dir, 'edits'))
      await tools(editsOnly.tools)('edit_file')({ path: 'src/header.ts', old: 'teal', new: 'navy' })
      assert.equal(await editsOnly.keepGoing(), undefined)
    } finally {
      await remove()
    }
  })

  it('goes on in a run when told so, and finishes once it has tested', async () => {
    const { dir, remove } = await repo()
    try {
      const seen: LoopTurn[][] = []
      const answers = [wants(call('c1', 'edit_file', { path: 'src/header.ts', old: 'blue', new: 'green' })), says('Made it green.'), wants(call('c2', 'run', { command: 'node --test src 2>&1; true' })), says('Made it green; its tests pass.')]
      const model: StepModel = { label: 'scripted', step: async (input) => { seen.push(structuredClone(input.turns)); return answers.shift()! } }
      assert.equal(await work({ dir, hubUrl: '', token: '', access: 'full', prompt: 'Make the header green.', print: () => {}, model, hub: { instructions: '', tools: [] } }), 0)
      assert.equal(seen.length, 4)
      assert.match(String((seen[2].at(-1) as { text?: string }).text), /haven’t run its tests since/)
    } finally {
      await remove()
    }
  })
})

describe('its sessions and what people say while it works', () => {
  it('keeps the conversation under the session it names, and carries it on when asked to', async () => {
    const { dir, remove } = await repo()
    try {
      const printed: string[] = []
      const seen: LoopTurn[][] = []
      const answers = [wants(call('c1', 'read_file', { path: 'src/header.ts' })), says('Which green?'), says('Made it forest green.')]
      const model: StepModel = { label: 'scripted', step: async (input) => { seen.push(structuredClone(input.turns)); return answers.shift()! } }
      const hub = { instructions: '', tools: [] }
      assert.equal(await work({ dir, hubUrl: '', token: '', access: 'edits', prompt: 'Make the header green.', print: (line) => printed.push(line), model, hub }), 0)
      const session = (JSON.parse(printed[0]) as { session_id?: string }).session_id!
      assert.match(session, /^[\w-]{36}$/)
      assert.equal((await sessionTurns(session))?.length, 4, 'the ask, its read, what it read and its question')

      printed.length = 0
      assert.equal(await work({ dir, hubUrl: '', token: '', access: 'edits', prompt: 'A person answered: forest green.', print: (line) => printed.push(line), model, hub, resume: session }), 0)
      assert.equal((JSON.parse(printed[0]) as { session_id?: string }).session_id, session, 'the same session')
      assert.deepEqual(seen.at(-1)!.flatMap((t) => (t.role === 'user' ? [t.text] : [])), ['Make the header green.', 'A person answered: forest green.'])
      assert.equal((await sessionTurns(session))?.length, 6)

      // One this machine doesn't have: a new session, from the prompt alone.
      printed.length = 0
      answers.push(says('Done.'))
      await work({ dir, hubUrl: '', token: '', access: 'edits', prompt: 'Start again.', print: (line) => printed.push(line), model, hub, resume: 'not-here' })
      assert.notEqual((JSON.parse(printed[0]) as { session_id?: string }).session_id, 'not-here')
      assert.deepEqual(seen.at(-1), [{ role: 'user', text: 'Start again.' }])
    } finally {
      await remove()
    }
  })

  it('hears what people wrote on its card from its runner’s desk', async () => {
    const home = await mkdtemp(join(tmpdir(), 'desk-'))
    const box = [{ by: '@ana', text: 'Use green.' }]
    const desk = new Desk(join(home, 'desk'), async (run, verb) => ({ result: verb === 'inbox' && run.card === 'c1' ? box.splice(0) : [] }))
    await desk.listen()
    try {
      desk.add('secret', { card: 'c1', dir: home })
      const hear = hearing({ BINDERS_DESK: desk.path, BINDERS_RUN: 'secret' })!
      assert.match((await hear())!, /@ana: Use green\./)
      assert.equal(await hear(), undefined, 'each thing once')
      assert.equal(hearing({}), undefined, 'and nothing to hear with no runner')
      assert.equal(await hearing({ BINDERS_DESK: join(home, 'gone'), BINDERS_RUN: 'secret' })!(), undefined, 'a runner that’s gone is nothing heard')
    } finally {
      desk.close()
      await rm(home, { recursive: true, force: true })
    }
  })
})

describe('a run', () => {
  const hub = (done: string[]): { instructions: string; tools: Tool[] } => ({ instructions: 'How to work: finish with complete_task.', tools: [{ spec: { name: 'complete_task', description: 'Finishes a card.', input: { type: 'object', properties: {} } }, run: async (input) => { done.push(JSON.stringify(input)); return 'Completed.' } }] })

  it('works in the repo with its tools until the model is done, and ends well', async () => {
    const { dir, remove } = await repo()
    try {
      const done: string[] = []
      const printed: string[] = []
      const asked: { system: string; ask: string; tools: string[] }[] = []
      const steps = [wants(call('c1', 'read_file', { path: 'src/header.ts' })), wants(call('c2', 'edit_file', { path: 'src/header.ts', old: '"blue"', new: '"green"' })), wants(call('c3', 'run', { command: 'node --test src 2>&1 | tail -1; git add -A && git commit -q -m "The header is green" && git log --oneline | head -1' })), wants(call('c4', 'complete_task', { id: 'card-1', summary: 'The header is green.' })), says('The header is green now, and committed.')]
      let n = 0
      const model: StepModel = { label: 'scripted', step: async (input) => { asked.push({ system: input.system, ask: (input.turns[0] as Extract<LoopTurn, { role: 'user' }>).text, tools: input.tools.map((t) => t.name) }); return steps[Math.min(n++, steps.length - 1)] } }
      const code = await work({ dir, hubUrl: 'http://unused', token: 'bnd_x', access: 'full', prompt: 'Make the header green.', print: (line) => printed.push(line), model, hub: hub(done) })
      assert.equal(code, 0)
      assert.match(await readFile(join(dir, 'src', 'header.ts'), 'utf8'), /color = "green"/)
      assert.match(execFileSync('git', ['log', '--oneline'], { cwd: dir }).toString(), /The header is green/)
      assert.deepEqual(done, ['{"id":"card-1","summary":"The header is green."}'])
      assert.equal(asked[0].ask, 'Make the header green.')
      assert.ok(asked[0].system.startsWith('How to work: finish with complete_task.\n\n'))
      assert.ok(asked[0].system.includes(workRules(true)))
      assert.deepEqual(asked[0].tools, ['read_file', 'list_files', 'search', 'edit_file', 'write_file', 'run', 'command_output', 'stop_command', 'web_fetch', 'todo_write', 'complete_task'])

      const reader = new StreamReader()
      for (const line of printed) reader.line(line)
      assert.deepEqual(reader.take(true).steps.map((s) => s.tool), ['Read', 'Edit', 'Bash'])
      const reading = reader.summary
      assert.match(reading.sessionId ?? '', /^[\w-]{36}$/, 'its session is named, for the runner to carry it on with an answer or what a person wrote')
      assert.equal(reading.reply, 'The header is green now, and committed.')
      assert.ok(!reading.failed)
      assert.equal(reading.tokens, 4 * 120 + 15)
      assert.equal(JSON.parse(printed[0]).permissionMode, 'bypassPermissions')
    } finally {
      await remove()
    }
  })

  it('has no way to run a command with less than full access, and says so to the model', async () => {
    const { dir, remove } = await repo()
    try {
      const systems: string[] = []
      const model: StepModel = { label: 'scripted', step: async (input) => { systems.push(input.system); return input.turns.length === 1 ? wants(call('c1', 'run', { command: 'rm -rf .' })) : says('I can’t run that here.') } }
      const printed: string[] = []
      assert.equal(await work({ dir, hubUrl: 'http://unused', token: 'bnd_x', access: 'edits', prompt: 'Clean up.', print: (line) => printed.push(line), model, hub: hub([]) }), 0)
      assert.match(systems[0], /You can’t run commands here\./)
      assert.match(printed.join('\n'), /There is no tool called run/)
      assert.equal(JSON.parse(printed[0]).permissionMode, 'acceptEdits')
      assert.ok((await readFile(join(dir, 'README.md'), 'utf8')).length > 0, 'nothing was run')
    } finally {
      await remove()
    }
  })

  it('ends badly, saying why, when it runs out of room or its model can’t be asked', async () => {
    const { dir, remove } = await repo()
    try {
      const printed: string[] = []
      const looping = scripted(wants(call('c1', 'list_files')))
      assert.equal(await work({ dir, hubUrl: 'http://unused', token: 'bnd_x', access: 'edits', prompt: 'Go.', print: (line) => printed.push(line), model: looping, hub: hub([]), limits: { steps: 2 } }), 1)
      const last = JSON.parse(printed.at(-1)!) as { is_error: boolean; result: string }
      assert.equal(last.is_error, true)
      assert.match(last.result, /It ran out of room before it finished\./)

      const failing: StepModel = { label: 'down', step: async () => { throw new Error('gpt-deploy at acme.openai.azure.com answered 401.') } }
      const lines: string[] = []
      assert.equal(await work({ dir, hubUrl: 'http://unused', token: 'bnd_x', access: 'edits', prompt: 'Go.', print: (line) => lines.push(line), model: failing, hub: hub([]) }), 1)
      const reader = new StreamReader()
      for (const line of lines) reader.line(line)
      assert.equal(reader.summary.failed, true)
      assert.equal(reader.summary.error, 'gpt-deploy at acme.openai.azure.com answered 401.')
    } finally {
      await remove()
    }
  })
})

describe('the agent’s model, by way of the hub', () => {
  const answering = (answers: { status: number; body: unknown }[]) => {
    const seen: { url: string; auth?: string; body: { system: string; turns: unknown[]; tools: unknown[]; effort?: string } }[] = []
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: (init?.headers as Record<string, string>)?.authorization, body: JSON.parse(String(init?.body)) })
      const next = answers[Math.min(seen.length - 1, answers.length - 1)]
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { seen, send }
  }
  const input = { system: 'Work.', turns: [{ role: 'user' as const, text: 'Go' }], tools: [] }

  it('asks the hub with the agent’s token, and gives back the step', async () => {
    const { seen, send } = answering([{ status: 200, body: says('Done.') }])
    assert.deepEqual(await hubModel('http://hub.test/', 'bnd_token', send).step(input), says('Done.'))
    assert.deepEqual({ url: seen[0].url, auth: seen[0].auth, system: seen[0].body.system }, { url: 'http://hub.test/api/agent/step', auth: 'Bearer bnd_token', system: 'Work.' })
    assert.equal('effort' in seen[0].body, false, 'no effort when no job says')
  })

  it('asks the hub for as hard a think as its job says, on every step', async () => {
    const { seen, send } = answering([{ status: 200, body: says('One.') }, { status: 200, body: says('Two.') }])
    const model = thinking(hubModel('http://hub.test', 'bnd_token', send), 'low')
    await model.step(input)
    await model.step({ ...input, effort: 'high' })
    assert.deepEqual(seen.map((s) => s.body.effort), ['low', 'high'], 'a step that says otherwise keeps its own')
    assert.equal(thinking(hubModel('http://hub.test', 'bnd_token', send), undefined).label, 'the agent’s model, by way of the hub')
  })

  it('says what the hub said when the model couldn’t be asked, and doesn’t ask again for what won’t change', async () => {
    const { seen, send } = answering([{ status: 502, body: { error: 'gpt-deploy at acme.openai.azure.com refused the hub’s key.' } }])
    await assert.rejects(() => hubModel('http://hub.test', 'bnd_token', send).step(input), /refused the hub’s key/)
    assert.equal(seen.length, 1)
    const gone = answering([{ status: 401, body: { error: 'This hub doesn’t know that token.' } }])
    await assert.rejects(() => hubModel('http://hub.test', 'bnd_token', gone.send).step(input), /doesn’t know that token/)
    assert.equal(gone.seen.length, 1)
  })
})

describe('the agent’s model, by way of the hub, its answer held open', () => {
  const input = { system: 'Work.', turns: [{ role: 'user' as const, text: 'Go' }], tools: [] }
  /** A hub that sends these bodies as they are, each with a 200, as a held answer comes. */
  const holding = (bodies: string[]) => {
    const seen: Record<string, string>[] = []
    const send = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string>)
      return new Response(bodies[Math.min(seen.length - 1, bodies.length - 1)], { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { seen, send }
  }

  it('asks for it held, and reads the step past the blank lines before it', async () => {
    const { seen, send } = holding([`\n\n\n${JSON.stringify(says('Done.'))}`])
    assert.deepEqual(await hubModel('http://hub.test', 'bnd_token', send).step(input), says('Done.'))
    assert.equal(seen[0]['x-binders-step'], 'held')
  })

  it('stops on what went wrong at its end, tries a busy one again, and asks again for one cut off before its end', async () => {
    const wrong = holding(['\n{"error":"gpt-deploy refused the hub’s key.","status":502}'])
    await assert.rejects(() => hubModel('http://hub.test', 'bnd_token', wrong.send).step(input), /refused the hub’s key/)
    assert.equal(wrong.seen.length, 1)

    const cut = holding(['\n\n{"text":"Do', `\n${JSON.stringify(says('Done.'))}`])
    assert.deepEqual(await hubModel('http://hub.test', 'bnd_token', cut.send).step(input), says('Done.'))
    assert.equal(cut.seen.length, 2)
  })
})

describe('the agent’s model, on its own machine', () => {
  const server = (answers: { status: number; body: unknown }[]) => {
    const seen: { url: string; auth?: string; apiKey?: string; body: { model: string; messages: { role: string; content?: string; reasoning_content?: string }[]; tools?: unknown[]; max_tokens?: number; max_completion_tokens?: number } }[] = []
    const send = (async (url: string | URL | Request, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>
      seen.push({ url: String(url), auth: headers.authorization, apiKey: headers['api-key'], body: JSON.parse(String(init?.body)) })
      const next = answers[Math.min(seen.length - 1, answers.length - 1)]
      return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch
    return { seen, send }
  }
  const calls = { choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/header.ts"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 40, completion_tokens: 8 } }
  const input = { system: 'Work.', turns: [{ role: 'user' as const, text: 'Go' }], tools: [{ name: 'read_file', description: 'Reads.', input: { type: 'object', properties: {} } }] }

  it('is asked from here at the address given, over http too, with no key when the machine has none', async () => {
    const { seen, send } = server([{ status: 200, body: calls }])
    const model = machineModel('http://127.0.0.1:8000', 'DeepSeek-Deploy', undefined, send)
    assert.deepEqual(await model.step(input), { text: '', calls: [{ id: 'c1', name: 'read_file', input: { path: 'src/header.ts' } }], stop: 'tools', usage: { in: 40, out: 8 } })
    assert.equal(seen[0].url, 'http://127.0.0.1:8000/chat/completions')
    assert.equal(seen[0].auth, undefined)
    assert.equal(seen[0].body.model, 'DeepSeek-Deploy')
    assert.deepEqual(seen[0].body.messages.map((m) => [m.role, m.content]), [['system', 'Work.'], ['user', 'Go']])
    assert.equal(model.label, 'DeepSeek-Deploy at 127.0.0.1:8000, from this machine')
  })

  it('asks for a long reply, in the field the server takes, and remembers which', async () => {
    const { seen, send } = server([{ status: 400, body: { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead." } } }, { status: 200, body: calls }, { status: 200, body: calls }])
    const model = machineModel('http://127.0.0.1:8000/v1', 'm', undefined, send)
    await model.step(input)
    await model.step(input)
    assert.deepEqual(seen.map((s) => [s.body.max_tokens, s.body.max_completion_tokens]), [[32000, undefined], [undefined, 32000], [undefined, 32000]])
  })

  it('sends a thinking model’s reasoning back with what it said, unless the server refuses it', async () => {
    const thought = { choices: [{ message: { content: null, reasoning_content: 'The header is in src/header.ts.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/header.ts"}' } }] }, finish_reason: 'tool_calls' }] }
    const { seen, send } = server([{ status: 200, body: thought }, { status: 400, body: { error: { message: 'reasoning_content is not allowed in messages' } } }, { status: 200, body: calls }, { status: 200, body: calls }])
    const model = machineModel('http://127.0.0.1:8000/v1', 'm', undefined, send)
    const first = await model.step(input)
    assert.deepEqual(first.raw, { reasoning: 'The header is in src/header.ts.' })
    const turns: LoopTurn[] = [...input.turns, { role: 'assistant', text: first.text, calls: first.calls, raw: first.raw }, { role: 'tool', results: [{ id: 'c1', name: 'read_file', text: 'export const header = 1' }] }]
    const next = { ...input, turns }
    await model.step(next)
    await model.step(next)
    assert.equal(seen[1].body.messages[2].reasoning_content, 'The header is in src/header.ts.')
    assert.equal(seen[2].body.messages[2].reasoning_content, undefined, 'asked again without it')
    assert.equal(seen[3].body.messages[2].reasoning_content, undefined, 'and kept to that')
  })

  it('describes its tools in words to a server that won’t take them in the request, and reads its calls from what it says', async () => {
    const written = { choices: [{ message: { content: 'Reading it.\n<tool_call>\n{"name": "read_file", "arguments": {"path": "src/header.ts"}}\n</tool_call>' }, finish_reason: 'stop' }], usage: { prompt_tokens: 40, completion_tokens: 20 } }
    // vLLM's words, started without its tool parser.
    const { seen, send } = server([{ status: 400, body: { object: 'error', message: '"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set', type: 'BadRequestError', code: 400 } }, { status: 200, body: written }, { status: 200, body: written }])
    const model = machineModel('http://127.0.0.1:8000/v1', 'm', undefined, send)
    const first = await model.step(input)
    assert.deepEqual([first.text, first.stop, first.calls.map((c) => [c.name, c.input])], ['Reading it.', 'tools', [['read_file', { path: 'src/header.ts' }]]])
    assert.ok(seen[0].body.tools, 'asked with its tools first')
    assert.equal(seen[1].body.tools, undefined)
    assert.match(seen[1].body.messages[0].content ?? '', /<tool_call>[\s\S]*- read_file: Reads\./)
    // The next step: its call in what it said, what the tool returned as one message with what a person wrote after it.
    const turns: LoopTurn[] = [...input.turns, { role: 'assistant', text: first.text, calls: first.calls }, { role: 'tool', results: [{ id: first.calls[0].id, name: 'read_file', text: 'export const header = 1' }] }, { role: 'user', text: 'Use green.' }]
    await model.step({ ...input, turns })
    assert.equal(seen[2].body.tools, undefined, 'and kept to that')
    assert.deepEqual(seen[2].body.messages.slice(1).map((m) => m.role), ['user', 'assistant', 'user'])
    assert.match(seen[2].body.messages[2].content ?? '', /^Reading it\.\n\n<tool_call>\n\{"name":"read_file","arguments":\{"path":"src\/header.ts"\}\}\n<\/tool_call>$/)
    assert.equal(seen[2].body.messages[3].content, 'What read_file returned:\nexport const header = 1\n\nUse green.')
  })

  it('reads a streamed reply as it comes, piece by piece, into one step', async () => {
    const events = [
      { model: 'm', choices: [{ delta: { reasoning_content: 'Read the ' } }] },
      { choices: [{ delta: { reasoning_content: 'header.' } }] },
      { choices: [{ delta: { content: 'Looking.' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'read_file', arguments: '{"pa' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"src/header.ts"}' } }] } }] },
      { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      { choices: [], usage: { prompt_tokens: 40, completion_tokens: 12 } },
    ]
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
    const seen: { body: Record<string, unknown> }[] = []
    const send = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push({ body: JSON.parse(String(init?.body)) })
      // Cut anywhere, as a network does.
      const bytes = new TextEncoder().encode(body)
      const stream = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i += 7) c.enqueue(bytes.slice(i, i + 7)); c.close() } })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }) as typeof fetch
    const pieces: string[] = []
    const step = await machineModel('http://127.0.0.1:8000/v1', 'm', undefined, send).step({ ...input, onDelta: (d) => pieces.push(`${d.kind}:${d.text}`) })
    assert.deepEqual(step, { text: 'Looking.', calls: [{ id: 'c1', name: 'read_file', input: { path: 'src/header.ts' } }], stop: 'tools', usage: { in: 40, out: 12 }, raw: { reasoning: 'Read the header.' } })
    assert.deepEqual(pieces, ['reasoning:Read the ', 'reasoning:header.', 'text:Looking.'])
    assert.equal(seen[0].body.stream, true)
    assert.deepEqual(seen[0].body.stream_options, { include_usage: true })
  })

  it('reads a real server’s streamed reply through its own requests (no five-minute wait limit), and says why one failed', async () => {
    const sse = [
      { choices: [{ delta: { reasoning_content: 'Read it.' } }] },
      { choices: [{ delta: { content: 'Looking.' } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 3 } },
    ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
    const server = createServer((request, response) => {
      request.resume()
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        // Sent in two parts with a pause between, as a model writes.
        response.write(sse.slice(0, 40))
        setTimeout(() => response.end(sse.slice(40)), 50)
      })
    })
    await new Promise<void>((go) => server.listen(0, '127.0.0.1', go))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`
      const pieces: string[] = []
      const step = await machineModel(url, 'm').step({ ...input, onDelta: (d) => pieces.push(`${d.kind}:${d.text}`) })
      assert.deepEqual({ text: step.text, stop: step.stop, usage: step.usage }, { text: 'Looking.', stop: 'end', usage: { in: 9, out: 3 } })
      assert.deepEqual(pieces, ['reasoning:Read it.', 'text:Looking.'])
    } finally {
      await new Promise<void>((go) => server.close(() => go()))
    }
    // Nothing there: the error says why (and one from fetch names its cause, where its own message is only "fetch failed").
    const closed = createServer()
    await new Promise<void>((go) => closed.listen(0, '127.0.0.1', go))
    const port = (closed.address() as AddressInfo).port
    await new Promise<void>((go) => closed.close(() => go()))
    await assert.rejects(() => machineModel(`http://127.0.0.1:${port}/v1`, 'm', undefined, undefined, []).step(input), /couldn’t be reached from this machine: connect ECONNREFUSED/)
    assert.equal(failedBecause(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })), 'fetch failed (UND_ERR_HEADERS_TIMEOUT)')
  })

  it('asks for the whole reply at once from a server that won’t stream', async () => {
    const { seen, send } = server([{ status: 400, body: { error: { message: "stream_options is not supported" } } }, { status: 200, body: calls }])
    await machineModel('http://127.0.0.1:8000/v1', 'm', undefined, send).step(input)
    assert.deepEqual(seen.map((s) => (s.body as { stream?: boolean }).stream), [true, false])
  })

  it('reads reasoning a server left in what the model said', () => {
    const step = stepFrom({ choices: [{ message: { content: '<think>Look at the tests first.</think>Done.' }, finish_reason: 'stop' }] })
    assert.equal(step.text, 'Done.')
    assert.deepEqual(step.raw, { reasoning: 'Look at the tests first.' })
  })

  it('sends the machine’s own key both ways a server may want it', async () => {
    const { seen, send } = server([{ status: 200, body: calls }])
    await machineModel('http://localhost:1234/v1', 'local-model', 'machine-key', send).step(input)
    assert.equal(seen[0].url, 'http://localhost:1234/v1/chat/completions')
    assert.deepEqual([seen[0].auth, seen[0].apiKey], ['Bearer machine-key', 'machine-key'])
  })

  it('tries the address with /v1 when the server has nothing at it as given, and stays there', async () => {
    const { seen, send } = server([{ status: 404, body: { error: 'Resource not found' } }, { status: 200, body: calls }, { status: 200, body: calls }])
    const model = machineModel('http://127.0.0.1:8000/', 'DeepSeek-Deploy', undefined, send)
    await model.step(input)
    await model.step(input)
    assert.deepEqual(seen.map((s) => s.url), ['http://127.0.0.1:8000/chat/completions', 'http://127.0.0.1:8000/v1/chat/completions', 'http://127.0.0.1:8000/v1/chat/completions'])
  })

  it('asks a busy server again, and says in words what a server that won’t do it said', async () => {
    const busy = server([{ status: 429, body: {} }, { status: 503, body: {} }, { status: 200, body: calls }])
    assert.equal((await machineModel('http://127.0.0.1:8000/v1', 'm', undefined, busy.send, [1, 1, 1]).step(input)).stop, 'tools')
    assert.equal(busy.seen.length, 3)

    const noKey = server([{ status: 401, body: { error: { message: 'Access denied due to invalid subscription key.' } } }])
    await assert.rejects(() => machineModel('http://127.0.0.1:8000/v1', 'm', undefined, noKey.send).step(input), /refused the request \(401\): it wants a key, which goes in BINDERS_MODEL_KEY on this machine\. It said: .*invalid subscription key/)
    assert.equal(noKey.seen.length, 1, 'not asked again for what won’t change')

    const noModel = server([{ status: 404, body: { error: { message: 'The API deployment for this resource does not exist.' } } }])
    await assert.rejects(() => machineModel('http://127.0.0.1:8000/v1', 'gone', undefined, noModel.send).step(input), /has no model or deployment called gone, or no chat API at that address\. It said: .*does not exist/)

    const down = (async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:8000') }) as unknown as typeof fetch
    await assert.rejects(() => machineModel('http://127.0.0.1:8000', 'm', undefined, down, []).step(input), /couldn’t be reached from this machine: connect ECONNREFUSED 127\.0\.0\.1:8000\. Is its server running here\?/)
  })
})

// The whole of it: a real hub, a real runner, and a stand-in for the model's server. The runner takes a card and starts
// its own file in its work mode; that asks the hub for each step; the hub asks the model's server with the key it keeps.

/** A stand-in for a server that speaks OpenAI's chat API: it answers each request with what `play` says. */
async function modelServer(play: (body: { messages: { role: string; content?: string | null }[]; tools?: { function: { name: string } }[] }) => { text?: string; calls?: { name: string; input: unknown }[] }) {
  const seen: { auth?: string; body: { messages: { role: string; content?: string | null }[]; tools?: { function: { name: string } }[] } }[] = []
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk) => { raw += chunk })
    request.on('end', () => {
      const body = JSON.parse(raw || '{}') as (typeof seen)[number]['body']
      seen.push({ auth: request.headers.authorization, body })
      const said = play(body)
      const calls = (said.calls ?? []).map((c, i) => ({ id: `call-${seen.length}-${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.input) } }))
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: said.text ?? null, ...(calls.length ? { tool_calls: calls } : {}) }, finish_reason: calls.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } }))
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/openai/v1`, seen, close: () => new Promise<void>((done) => server.close(() => done())) }
}

describe('Binders’ own agent on a machine, with a real hub and a real runner', { skip: process.platform === 'win32' ? 'the stand-in repo is made with a shell' : false }, () => {
  /** A hub, a repo, a stand-in model server and a card; the runner takes the card and the agent works it. */
  async function workACard(where: 'hub' | 'machine') {
    const { dir, remove } = await repo()
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'b1', name: 'Site' } }])
    const kv = new MemoryKV()
    const sealer = new Sealer('x')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
    const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const actions = new Actions(hub, github)
    const settings = await new BrainSettingsStore(new MemoryKV(), sealer, {}).load()
    // Not started: nothing here is a model with no machine. It's the hub's side of an agent's model all the same. With
    // the model on the machine, the hub has no part in it, and isn't given the means.
    const endpoints = where === 'hub' ? new EndpointAgents({ hub, actions, kv: new MemoryKV(), sealer, brain: settings, reach: { thisMachineToo: true } }) : undefined
    const app = await buildServer(Spaces.of(kv, [{ info: { id: 'test', name: 'Test', members: [] }, space: { id: 'test', hub, actions, github, webhooks: new Webhooks(hub, actions), ...(endpoints ? { endpoints } : {}) } }]), { auth, brain: settings }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`

    let cardId = ''
    // What a model would do with the card, a step at a time: read it, look at the file, change it, check, finish.
    const script = (n: number) => [
      { calls: [{ name: 'get_task', input: { id: cardId } }] },
      { text: 'The colour is set in src/header.ts.', calls: [{ name: 'read_file', input: { path: 'src/header.ts' } }] },
      { calls: [{ name: 'edit_file', input: { path: 'src/header.ts', old: '"blue"', new: '"green"' } }] },
      { calls: [{ name: 'run', input: { command: 'grep -c green src/header.ts && node --test src 2>&1 | tail -1; git commit -qam "The header is green"' } }] },
      { calls: [{ name: 'complete_task', input: { id: cardId, summary: 'The header is green.' } }] },
      { text: 'The header is green now.' },
    ][n] ?? { text: 'Done.' }
    const server = await modelServer((body) => (body.tools?.length === 1 && body.tools[0].function.name === 'ready' ? { calls: [{ name: 'ready', input: {} }] } : script(body.messages.filter((m) => m.role === 'assistant').length)))
    const close = async () => {
      await server.close()
      await app.close()
      await remove()
    }
    try {
      const runner = { tool: 'binders' as const, access: 'full' as const, timeoutMinutes: 2, worktrees: false }
      const me = where === 'hub'
        ? await actions.putAgent('you', { name: 'Own agent', runner, endpoint: { kind: 'openai', baseUrl: server.url, model: 'gpt-deploy', takes: { cards: true, chats: true, debriefs: true, challenges: true } } })
        : await actions.putAgent('you', { name: 'Own agent', runner: { ...runner, modelUrl: server.url, model: 'gpt-deploy' } })
      await endpoints?.setKey(me.id, 'the-hubs-key')
      const token = await auth.issueAgentToken(me.id, 'test')
      const made = await actions.createCard({ kind: 'user', login: 'you' }, { binderId: 'b1', title: 'Make the header green', meantFor: me.id })
      cardId = made.id

      await new Runner({ hubUrl: url, token, workspace: dir, log: () => {}, waitSeconds: 5 }).start(true)

      const after = hub.state.cards.find((c) => c.id === made.id)!
      assert.equal(after.stage, 'live', after.activity.map((a) => `${a.kind}: ${'text' in a ? a.text : ''}`).join(' | '))
      // A card is worked in a worktree of its own, on a branch of its own: the change is committed there.
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir }).toString()
      const commit = git('log', '--all', '--format=%H', '--grep=The header is green').trim().split('\n')[0]
      assert.ok(commit, `its commit is in the repo: ${git('log', '--all', '--oneline')}`)
      assert.match(git('show', `${commit}:src/header.ts`), /color = "green"/)
      assert.match(await readFile(join(dir, 'src', 'header.ts'), 'utf8'), /color = "blue"/, 'the folder the runner was started in is left as it was')
      assert.ok(after.activity.some((a) => a.kind === 'completed' && /The header is green\./.test(a.text ?? '')))
      // What it did in the repo shows on the card as it would for any agent; its calls to the hub's own tools don't.
      assert.deepEqual(after.activity.filter((a) => a.kind === 'step').map((a) => [a.tool, a.text]), [['Read', 'src/header.ts'], ['Edit', 'src/header.ts'], ['Bash', 'grep -c green src/header.ts && node --test src 2>&1 | tail -1; git commit -qam "The header is green"']])
      assert.ok(after.activity.some((a) => a.kind === 'said' && a.text.includes('The colour is set in src/header.ts.')))
      const last = server.seen.at(-1)!.body
      assert.ok(last.messages.some((m) => m.role === 'tool' && /^1$/m.test(m.content ?? '')), 'it was given what its command printed')
      assert.ok(last.tools!.some((t) => t.function.name === 'run') && last.tools!.some((t) => t.function.name === 'complete_task'))
      assert.ok(!JSON.stringify(server.seen).includes(token), 'the agent’s token never reaches the model')
      return { server, close }
    } catch (err) {
      await close()
      throw err
    }
  }

  it('takes a card, changes the repo with a model the hub reaches for it, and finishes the card', async () => {
    const { server, close } = await workACard('hub')
    try {
      // The model's server was only ever asked by the hub, with the key the hub keeps: never with the agent's token.
      assert.ok(server.seen.length >= 6)
      assert.ok(server.seen.every((s) => s.auth === 'Bearer the-hubs-key'))
    } finally {
      await close()
    }
  })

  it('does the same with a model on its own machine, which the runner asks itself: no key, and nothing by way of the hub', async () => {
    const { server, close } = await workACard('machine')
    try {
      // Six steps and no more: the hub never asked whether it calls tools, as the hub has no part in it.
      assert.equal(server.seen.length, 6)
      assert.ok(server.seen.every((s) => s.auth === undefined), 'no key is sent when the machine has none')
    } finally {
      await close()
    }
  })
})

describe('a run of Binders’ own agent that answers without a tool', () => {
  const getTask = (card: { stage: string; needs_you?: unknown }): Tool => ({ spec: { name: 'get_task', description: '', input: {} }, run: async () => JSON.stringify(card) })
  it('is reminded once while its card is still working, and not when it’s done or waiting on a person', async () => {
    const working = reminder([getTask({ stage: 'working' })], 'card-1')!
    assert.match(await working('Let me look.') ?? '', /isn’t finished/)
    assert.equal(await working('Let me look again.'), undefined, 'once')
    assert.equal(await reminder([getTask({ stage: 'review' })], 'card-1')!('Done.'), undefined)
    assert.equal(await reminder([getTask({ stage: 'working', needs_you: { question: 'Which?' } })], 'card-1')!('Asked.'), undefined)
    assert.equal(reminder([getTask({ stage: 'working' })], undefined), undefined, 'no card, no reminder')
  })
})

describe('what goes on a card', () => {
  it('has the secrets an agent wrote hidden, and still says what was done', () => {
    const app = 'ghs_5552670_eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9'
    assert.equal(hideSecrets(`git ls-remote https://x-access-token:${app}@github.com/acme/web.git`), 'git ls-remote https://…@github.com/acme/web.git')
    assert.equal(hideSecrets(`TLS="x-access-token:${app}"`), 'TLS="x-access-token:ghs_…"')
    assert.equal(hideSecrets('curl -H "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345"'), 'curl -H "Authorization: Bearer …"')
    assert.equal(hideSecrets('export GITHUB_TOKEN=github_pat_11ABCDEFG0123456789_abcdef'), 'export GITHUB_TOKEN=github_pat_…')
    assert.equal(hideSecrets('curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com'), 'curl -H "Authorization: Bearer $GITHUB_TOKEN" https://api.github.com')
    const reader = new StreamReader()
    reader.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `The token is ${app}.` }] } }))
    assert.deepEqual(reader.take(true).said.map((s) => s.includes(app)), [false])
  })
})
