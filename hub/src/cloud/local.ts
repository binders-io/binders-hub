import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RunBackend, RunLaunch } from './runs.ts'

// Cloud runs on the hub's own machine: each run a Binders runner in its one-job mode, as a process here, in a folder
// of its own that goes when it ends. For trying cloud runs out, and for a hub on a machine that has room to spare: the
// agent's code runs here, beside the hub, with nothing between them, so it's off unless the hub says so
// (BINDERS_CLOUD_LOCAL=1).

/** What a run's runner gets in its environment from the hub's own: where things are and how to reach out, no more. */
const passed = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'BINDERS_HOME', 'BINDERS_WORKTREES_DIR']

export class LocalBackend implements RunBackend {
  readonly id = 'local'
  readonly kind = 'local' as const
  readonly pricing = 'local' as const
  readonly label = 'This hub’s own machine'
  private root: string
  private runner: string
  private children = new Map<string, ChildProcess>()

  constructor(options: { root: string; runner?: string }) {
    this.root = options.root
    this.runner = options.runner ?? fileURLToPath(new URL('../../../runner/dist/binders-runner.mjs', import.meta.url))
  }

  ready() {
    return true
  }

  async start(launch: RunLaunch) {
    const dir = join(this.root, launch.id)
    await mkdir(dir, { recursive: true })
    const env: NodeJS.ProcessEnv = Object.fromEntries(passed.flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])))
    const child = spawn(process.execPath, [this.runner, 'boot', '--workspace', dir], { env: { ...env, ...launch.env, BINDERS_RUNNER_WORKER: '1' }, stdio: ['ignore', 'pipe', 'pipe'] })
    const label = `[${launch.agent.name} · ${launch.id}]`
    child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`${label} ${chunk.toString('utf8')}`))
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`${label} ${chunk.toString('utf8')}`))
    this.children.set(launch.id, child)
    child.on('close', () => {
      this.children.delete(launch.id)
      void rm(dir, { recursive: true, force: true }).catch(() => undefined)
    })
    return { ref: launch.id }
  }

  async stop(ref: string) {
    const child = this.children.get(ref)
    if (!child || child.exitCode !== null) return
    await new Promise<void>((done) => {
      const kill = setTimeout(() => child.kill('SIGKILL'), 5_000)
      kill.unref?.()
      child.once('close', () => { clearTimeout(kill); done() })
      child.kill('SIGTERM')
    })
  }

  async alive(ref: string) {
    return this.children.has(ref)
  }
}
