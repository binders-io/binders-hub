import { spawn } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Runner } from './runner.ts'
import { cloneInto, keepToken, splitToken } from './sandbox.ts'
import { reasonOf } from './network.ts'

// binders-runner boot: a cloud run's machine (docs/DESIGN.md, Cloud runs). The hub started this machine for one job and
// gave it two things: its address and the run's token (BINDERS_URL, BINDERS_TOKEN). It asks the hub what the run is
// for and what to clone, clones it, takes its job as any runner takes work, tells the hub it's done, and ends: the
// machine goes with it.
//
//   BINDERS_URL=https://hub.example.com BINDERS_TOKEN=bnr_… binders-runner boot [--workspace /work]

interface RunSpec {
  run: { id: string; job: string; title?: string; until: string }
  agent: { id: string; name: string }
  binder: string
  clones: { url: string; dir: string }[]
  /** The agent's model, which its tool reaches through the hub: by the protocol it speaks. */
  model?: { protocol: 'anthropic' | 'openai'; name?: string }
  /** What the machine runs in its workspace before the job: toolchains and packages. */
  setup?: string
}

/** The longest a run's setup takes before it's taken for one that won't end. */
const setupMs = 30 * 60_000

/** The agent's setup command, run in the workspace with its output said as it goes; a failure ends the run, saying why. */
function setUp(command: string, cwd: string): Promise<void> {
  console.log(`Setting up: ${command.split('\n')[0]!.slice(0, 200)}`)
  return new Promise((done, fail) => {
    const child = spawn('sh', ['-lc', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    let tail = ''
    const keep = (chunk: Buffer) => {
      process.stdout.write(chunk)
      tail = (tail + chunk.toString('utf8')).slice(-1500)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    const timer = setTimeout(() => child.kill('SIGKILL'), setupMs)
    child.on('error', (error) => { clearTimeout(timer); fail(new Error(`Its setup didn’t start: ${error.message}`)) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) return done()
      fail(new Error(`Its setup failed (${code === null ? 'it ran out of time' : `exit ${code}`}): ${tail.trim().split('\n').slice(-6).join(' / ').slice(0, 600)}`))
    })
  })
}

/** How often its clones' GitHub tokens are asked for again: they last an hour. */
const renewEvery = 40 * 60_000

export async function bootCommand(args: string[]): Promise<number> {
  const at = args.indexOf('--workspace')
  const workspace = resolve(at >= 0 && args[at + 1] ? args[at + 1]! : process.env.BINDERS_WORKSPACE ?? join(homedir(), 'work'))
  const hub = process.env.BINDERS_URL?.replace(/\/+$/, '')
  const token = process.env.BINDERS_TOKEN
  if (!hub || !token?.startsWith('bnr_')) {
    console.error('binders-runner boot is for a cloud run’s machine: the hub sets BINDERS_URL and BINDERS_TOKEN (a run’s bnr_ token).')
    return 1
  }
  // Nothing of the run's token is left for what the job runs: the runner holds it, and hands its tools their own.
  delete process.env.BINDERS_TOKEN
  const ask = (path: string, init: RequestInit = {}) => fetch(`${hub}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers } })
  const gitDir = join(workspace, '..', `.binders-git-${process.pid}`)
  let failed = true
  let why: string | undefined
  let renewing: NodeJS.Timeout | undefined
  try {
    const answer = await ask('/api/cloud/run')
    if (!answer.ok) throw new Error(`The hub didn’t give this machine its run: ${((await answer.json().catch(() => ({}))) as { error?: string }).error ?? answer.status}`)
    const spec = (await answer.json()) as RunSpec
    console.log(`Cloud run ${spec.run.id} for ${spec.agent.name}: ${spec.run.title ?? spec.run.job}, until ${spec.run.until}.`)
    await rm(workspace, { recursive: true, force: true })
    await mkdir(workspace, { recursive: true })
    await cloneInto(spec.clones, workspace, gitDir)
    // The agent's setup, before its job: its toolchains and packages, warm on a host that keeps the Binder's cache.
    if (spec.setup) await setUp(spec.setup, workspace)
    // Its clones' tokens again, before the hour is up: the runner's own fetches read them from where cloneInto keeps them.
    renewing = setInterval(() => {
      void ask('/api/cloud/run/git').then(async (renewed) => {
        if (!renewed.ok) return
        for (const clone of ((await renewed.json()) as { clones: RunSpec['clones'] }).clones) await keepToken(gitDir, clone.dir, splitToken(clone.url).token)
      }).catch(() => undefined)
    }, renewEvery)
    renewing.unref()
    // Its tool asks the agent's model through the hub, with the run's token as its key (hub/src/routes/cloudModel.ts).
    if (spec.model) process.env.BINDERS_MODEL_KEY = token
    const cloudModel = spec.model ? { protocol: spec.model.protocol, name: spec.model.name, anthropic: `${hub}/api/cloud/model/anthropic`, openai: `${hub}/api/cloud/model/openai/v1` } : undefined
    const runner = new Runner({ hubUrl: hub, token, workspace, workspaceGiven: true, machine: `cloud run ${spec.run.id}`, cloud: true, ...(cloudModel ? { cloudModel } : {}) })
    await runner.start('job')
    if (runner.noJob) why = 'its job wasn’t there to take any more'
    else if (runner.jobFailed) why = runner.jobFailed
    failed = runner.noJob || !!runner.jobFailed
  } catch (error) {
    why = reasonOf(error)
    console.error(why)
  } finally {
    clearInterval(renewing)
    await rm(gitDir, { recursive: true, force: true }).catch(() => undefined)
  }
  await ask('/api/cloud/run/end', { method: 'POST', body: JSON.stringify({ failed, ...(why ? { why: why.slice(0, 300) } : {}) }) }).catch((error: unknown) => console.error(`Couldn’t tell the hub this run ended: ${reasonOf(error)}`))
  return failed ? 1 : 0
}
