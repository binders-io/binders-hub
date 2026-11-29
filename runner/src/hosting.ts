import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { cpus, freemem, totalmem, tmpdir } from 'node:os'
import { join } from 'node:path'

// A host of yours for cloud runs (`binders host`): the daemon this machine runs for the hub also starts machines for
// agents' jobs, each in a container of its own that's gone when its job is. On a Mac with Apple's container tool, each
// is a lightweight virtual machine of its own; elsewhere Docker. The container boots the Binders runner in its one-job
// mode (binders-machine's entrypoint), with the hub's address and the run's token and nothing else from here.

export type Engine = 'container' | 'docker'

/** What a host says of itself to the hub: its engine, and the room it has. */
export interface Hosting {
  engine: Engine
  cpus: number
  memoryGb: number
  /** How many runs it takes at once. */
  most: number
  /**
   * What keeps a run apart from this machine: a microVM of Firecracker's (Kata Containers on KVM), another of Kata's
   * VMs, gVisor's kernel, a lightweight VM per container (Apple's tool), or a container's own namespaces.
   */
  isolation: string
}

/** What the hub asks a host to start. */
export interface HostLaunch {
  id: string
  image: string
  cpus: number
  memoryGb: number
  env: Record<string, string>
  /** The Binder whose cache it mounts (Docker's named volume, kept between runs): toolchains and packages warm. */
  cache?: string
}

export type Run = (line: string, args: string[], ms?: number) => Promise<{ code: number | null; out: string }>

/** A command to its end, with what it said: for asking an engine what it has. */
export const runCommand: Run = (line, args, ms = 15_000) => new Promise((done) => {
  const child = spawn(line, args, { stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  const timer = setTimeout(() => child.kill('SIGKILL'), ms)
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
  child.stderr.on('data', (chunk: Buffer) => { out += chunk.toString('utf8') })
  child.on('error', (error) => { clearTimeout(timer); done({ code: null, out: error.message }) })
  child.on('close', (code) => { clearTimeout(timer); done({ code, out }) })
})

/** The engine here that's up: Apple's container tool on a Mac (its system service running), else Docker's daemon. */
export async function engineHere(run: Run = runCommand, platform = process.platform): Promise<Engine | undefined> {
  if (platform === 'darwin' && (await run('container', ['system', 'status'])).code === 0) return 'container'
  if ((await run('docker', ['info', '--format', '{{.ServerVersion}}'])).code === 0) return 'docker'
  return undefined
}

/** Docker's runtimes, strongest first: Kata Containers on Firecracker, Kata's other VMs, then gVisor. */
const runtimes = ['kata-fc', 'kata-clh', 'kata-qemu', 'kata', 'runsc']

/** The strongest runtime Docker has here, when it has one of those: each run a microVM (or a sandboxed kernel) of its own. */
export async function runtimeHere(engine: Engine, run: Run = runCommand): Promise<string | undefined> {
  if (engine !== 'docker') return undefined
  const info = await run('docker', ['info', '--format', '{{json .Runtimes}}'])
  if (info.code !== 0) return undefined
  try {
    const names = Object.keys(JSON.parse(info.out) as Record<string, unknown>)
    return runtimes.find((name) => names.includes(name))
  } catch {
    return undefined
  }
}

/** A runtime in words, for the hub to show. */
export const isolationOf = (engine: Engine, runtime?: string) => (runtime === 'kata-fc' ? 'firecracker' : runtime?.startsWith('kata') ? 'kata' : runtime === 'runsc' ? 'gvisor' : engine === 'container' ? 'vm' : 'container')

/**
 * The room Docker has: on a Mac or Windows its own virtual machine's cores and memory (Docker Desktop's, eight
 * gigabytes by default), not the computer's. Undefined when it doesn't say.
 */
export async function dockerRoom(run: Run = runCommand): Promise<{ cpus: number; memoryGb: number } | undefined> {
  const info = await run('docker', ['info', '--format', '{{.NCPU}} {{.MemTotal}}'])
  const [cores, bytes] = info.out.trim().split(/\s+/).map(Number)
  return info.code === 0 && cores! > 0 && bytes! > 0 ? { cpus: cores!, memoryGb: Math.max(1, Math.floor(bytes! / 1024 ** 3)) } : undefined
}

/** The room a host offers: its cores and memory, less what this machine keeps for itself, and how many runs that fits. */
export function roomHere(engine: Engine, most?: number, runtime?: string, room?: { cpus: number; memoryGb: number }): Hosting {
  const cores = room?.cpus ?? cpus().length
  const memoryGb = room?.memoryGb ?? Math.round(totalmem() / 1024 ** 3)
  // Half of each for runs unless told: a Mac serving models keeps the rest for them.
  const fits = Math.max(1, Math.floor(Math.min(cores / 2 / 2, memoryGb / 2 / 4)))
  return { engine, cpus: cores, memoryGb, most: Math.max(1, Math.min(most ?? fits, 16)), isolation: isolationOf(engine, runtime) }
}

/** The free memory now, for a host deciding whether one more fits. */
export const freeGb = () => freemem() / 1024 ** 3

/** A Binder's cache volume on a host: one per Binder, so its runs share toolchains and packages and no other's. */
export const cacheVolume = (binder: string) => `binders-cache-${binder.toLowerCase().replace(/[^a-z0-9_.-]/g, '-').slice(0, 60)}`

/** The name a run's container goes by: one per run, so a second start of the same run is refused by the engine. */
export const containerName = (id: string) => `binders-${id.replace(/[^\w.-]/g, '-')}`

/** The engine's arguments to start a run's container, with its variables from a file rather than the command line. */
export function runArgs(engine: Engine, launch: HostLaunch, envFile: string, runtime?: string, hostGateway = false): string[] {
  const memory = engine === 'docker' ? `${launch.memoryGb}g` : `${launch.memoryGb}G`
  // A Binder's cache, on Docker: a named volume at the machine's cache folder, which mise, npm, Go, pip and the rest use.
  const cache = engine === 'docker' && launch.cache ? ['--volume', `${cacheVolume(launch.cache)}:/home/agent/.cache`] : []
  // Linux Docker names this machine to its containers only when asked: for a hub reached through the relay here.
  const gateway = engine === 'docker' && hostGateway ? ['--add-host', 'host.docker.internal:host-gateway'] : []
  return ['run', '--rm', '--name', containerName(launch.id), '--cpus', String(launch.cpus), '--memory', memory, '--env-file', envFile, ...cache, ...gateway, ...(engine === 'docker' ? ['--label', `binders.run=${launch.id}`, ...(runtime ? ['--runtime', runtime] : [])] : []), launch.image]
}

/** The runs this host has going: each container's engine process, followed to its end. */
export class HostRuns {
  private engine: Engine
  private runtime?: string
  private running = new Map<string, ChildProcess>()
  private log: (line: string) => void
  private changed: () => void
  private spawnImpl: typeof spawn
  private run: Run
  private hub?: { url: string; gateway?: boolean }

  /**
   * `hub`, for a machine the hub reaches (binders host --listen): the address its runs' containers reach the hub at,
   * the relay's proxy here, in place of the one the hub gives, and whether Docker is to name this machine to them.
   */
  constructor(options: { engine: Engine; runtime?: string; log: (line: string) => void; changed: () => void; spawn?: typeof spawn; run?: Run; hub?: { url: string; gateway?: boolean } }) {
    this.engine = options.engine
    this.runtime = options.runtime
    this.log = options.log
    this.changed = options.changed
    this.spawnImpl = options.spawn ?? spawn
    this.run = options.run ?? runCommand
    this.hub = options.hub
  }

  /** The runs going now, by id. */
  ids() {
    return [...this.running.keys()]
  }

  /**
   * Containers left by a daemon before this one (it stopped while they ran): stopped, as nothing here follows them now,
   * and the hub ends their runs when it hears they're gone.
   */
  async sweep() {
    const listed = this.engine === 'docker'
      ? await this.run('docker', ['ps', '-a', '--filter', 'label=binders.run', '--format', '{{.Names}}'])
      : await this.run('container', ['list', '--all', '--quiet'])
    if (listed.code !== 0) return
    for (const name of listed.out.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('binders-run-'))) {
      await this.run(this.engine, this.engine === 'docker' ? ['rm', '-f', name] : ['delete', '--force', name])
      this.log(`Stopped ${name}, left from before.`)
    }
  }

  /** A run's container, started: its variables in a file only this user reads, gone once the engine has read them. */
  async start(launch: HostLaunch): Promise<void> {
    if (this.running.has(launch.id)) return
    if (!/^[\w.-]+$/.test(launch.id)) throw new Error('A run’s id is letters, digits, dots, dashes or underscores.')
    if (!/^[\w./:@-]+$/.test(launch.image)) throw new Error('That isn’t an image’s name.')
    const dir = await mkdtemp(join(tmpdir(), 'binders-run-'))
    const envFile = join(dir, 'env')
    const env = this.hub ? { ...launch.env, BINDERS_URL: this.hub.url } : launch.env
    await writeFile(envFile, Object.entries(env).filter(([name]) => /^[A-Z][A-Z0-9_]*$/.test(name)).map(([name, value]) => `${name}=${value.replace(/[\r\n]/g, '')}`).join('\n') + '\n', { mode: 0o600 })
    const child = this.spawnImpl(this.engine, runArgs(this.engine, launch, envFile, this.runtime, this.hub?.gateway), { stdio: ['ignore', 'pipe', 'pipe'] })
    this.running.set(launch.id, child)
    const label = `[${launch.id}]`
    child.stdout?.on('data', (chunk: Buffer) => process.stdout.write(`${label} ${chunk.toString('utf8')}`))
    child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(`${label} ${chunk.toString('utf8')}`))
    // The file goes once the container has started (or failed to): it's read at the start.
    setTimeout(() => void rm(dir, { recursive: true, force: true }).catch(() => undefined), 60_000).unref?.()
    child.on('close', (code) => {
      void rm(dir, { recursive: true, force: true }).catch(() => undefined)
      if (this.running.get(launch.id) === child) this.running.delete(launch.id)
      this.log(`Run ${launch.id} ended${code === null ? '' : ` (${code})`}.`)
      this.changed()
    })
    child.on('error', (error) => this.log(`Run ${launch.id} didn’t start: ${error.message}`))
    this.log(`Started run ${launch.id} (${launch.cpus} cores, ${launch.memoryGb} GB, ${launch.image}).`)
    this.changed()
  }

  /** A run's container, stopped: asked to end, then made to. */
  async stop(id: string) {
    const name = containerName(id)
    await this.run(this.engine, ['stop', name], 30_000)
    await this.run(this.engine, this.engine === 'docker' ? ['rm', '-f', name] : ['delete', '--force', name])
    const child = this.running.get(id)
    if (child && child.exitCode === null) child.kill('SIGTERM')
  }

  /** Every run, stopped: the daemon is going. */
  async stopAll() {
    await Promise.all(this.ids().map((id) => this.stop(id).catch(() => undefined)))
  }
}
