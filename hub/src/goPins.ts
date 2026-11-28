import { execFile } from 'node:child_process'
import { access, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// Go modules that depend on each other across a change's repos (a service on a library of the same team), pinned by
// the hub. A part can't pin a sibling repo's module itself: the commit it should name only exists once the hub ships
// the tree. So the hub ships a tree's repos upstream first and, in each repo whose go.mod requires another's module,
// pins that module at the commit it just shipped there (go get, then go mod tidy). On the merge train it pins it again,
// at the commit that repo's default branch reached when the library merged, so what lands has everything merged
// before it. A go.mod both sides changed is made again the same way, not left for an agent.

/** A go.mod, as far as pinning needs it: its module's path, and each module it requires at its version. */
export interface GoMod {
  module?: string
  requires: Map<string, string>
}

/** Reads a go.mod's module path and requirements (one-line and block forms, comments and quotes allowed). */
export function parseGoMod(text: string): GoMod {
  const requires = new Map<string, string>()
  let module: string | undefined
  let inRequire = false
  const unquote = (s: string) => s.replace(/^["`](.*)["`]$/, '$1')
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\/\/.*$/, '').trim()
    if (!line) continue
    if (inRequire) {
      if (line === ')') { inRequire = false; continue }
      const [path, version] = line.split(/\s+/)
      if (path && version) requires.set(unquote(path), version)
      continue
    }
    const words = line.split(/\s+/)
    if (words[0] === 'module' && words[1]) module = unquote(words[1])
    else if (words[0] === 'require' && words[1] === '(') inRequire = true
    else if (words[0] === 'require' && words[1] && words[2]) requires.set(unquote(words[1]), words[2])
  }
  return { ...(module ? { module } : {}), requires }
}

/** The modules of `modules` (module path → its repo) a go.mod requires, other than its own. */
export function siblingsOf(goMod: GoMod | undefined, modules: Map<string, string>): string[] {
  if (!goMod) return []
  return [...goMod.requires.keys()].filter((path) => path !== goMod.module && modules.has(path))
}

/**
 * Repos in the order to ship or merge them: each after the repos whose modules it requires, otherwise as given. Repos
 * that require each other (which Go refuses anyway) keep their order.
 */
export function upstreamFirst<T extends { repo: string; goMod?: GoMod }>(repos: T[]): T[] {
  const modules = new Map<string, string>()
  for (const r of repos) if (r.goMod?.module) modules.set(r.goMod.module, r.repo)
  const after = new Map(repos.map((r) => [r.repo, new Set(siblingsOf(r.goMod, modules).map((m) => modules.get(m)!).filter((repo) => repo !== r.repo))]))
  const out: T[] = []
  const placed = new Set<string>()
  while (out.length < repos.length) {
    const next = repos.find((r) => !placed.has(r.repo) && [...after.get(r.repo)!].every((up) => placed.has(up))) ?? repos.find((r) => !placed.has(r.repo))!
    placed.add(next.repo)
    out.push(next)
  }
  return out
}

/** The commit a pseudo-version names (its last 12 hex digits), undefined for a tagged version. */
export function pseudoCommit(version: string): string | undefined {
  return /-(?:0\.)?\d{14}-([0-9a-f]{12})(?:\+incompatible)?$/.exec(version)?.[1]
}

/** Compares two module versions as Go does (semantic versions; a pseudo-version is a pre-release): <0, 0 or >0. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(v)
    return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4]?.split('.') } : undefined
  }
  const x = parse(a)
  const y = parse(b)
  if (!x || !y) return a === b ? 0 : a < b ? -1 : 1
  for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i] - y.core[i]
  if (!x.pre || !y.pre) return x.pre ? -1 : y.pre ? 1 : 0
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const p = x.pre[i]
    const q = y.pre[i]
    if (p === undefined) return -1
    if (q === undefined) return 1
    if (p === q) continue
    const pn = /^\d+$/.test(p)
    const qn = /^\d+$/.test(q)
    if (pn && qn) return Number(p) - Number(q)
    if (pn !== qn) return pn ? -1 : 1
    return p < q ? -1 : 1
  }
  return 0
}

/** Whether a module vendors what it requires: its vendor/modules.txt is there. */
export async function vendors(moduleDir: string) {
  return access(join(moduleDir, 'vendor', 'modules.txt')).then(() => true, () => false)
}

/** What to do to a module's go.mod: requirements to keep at least at a version, and modules to pin at a commit. */
export interface PinAsk {
  pins: { module: string; rev: string }[]
  keep?: Map<string, string>
}

export interface GoPinsOptions {
  /** Where Go keeps the modules it downloads and its build cache. */
  dir: string
  /** Module path patterns Go fetches straight from GitHub with the hub's token (GOPRIVATE): the binders' owners. */
  private: () => string[]
  /** How long one go command may take (ms). */
  timeoutMs?: number
}

/**
 * Go, run by the hub in a working copy of a repo: one command at a time, as the server it runs on is small. Off when
 * the hub has no Go.
 */
export class GoPins {
  private options: GoPinsOptions
  /** One go command at a time across the hub, whichever Binder asks. */
  private static turn: Promise<unknown> = Promise.resolve()
  private present?: Promise<boolean>

  constructor(options: GoPinsOptions) {
    this.options = options
  }

  /** Whether there's a Go to run. */
  available() {
    this.present ??= run('go', ['version'], { timeout: 30_000 }).then(() => true, () => false)
    return this.present
  }

  /**
   * In a module's directory (its go.mod there): the requirements kept at least at their versions, the modules pinned
   * at their commits, then tidied. `env` reaches GitHub (the token in a header). Says each pinned module's version.
   */
  pin(moduleDir: string, ask: PinAsk, env: Record<string, string>): Promise<Record<string, string>> {
    const next = GoPins.turn.catch(() => undefined).then(() => this.pinNow(moduleDir, ask, env))
    GoPins.turn = next.catch(() => undefined)
    return next
  }

  private async pinNow(moduleDir: string, ask: PinAsk, auth: Record<string, string>) {
    const home = join(this.options.dir, 'home')
    await mkdir(home, { recursive: true })
    const priv = this.options.private().join(',')
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/local/go/bin:/usr/bin:/bin',
      HOME: home,
      GOPATH: join(this.options.dir, 'path'),
      GOMODCACHE: join(this.options.dir, 'mod'),
      GOCACHE: join(this.options.dir, 'build'),
      GOFLAGS: '-mod=mod',
      // A go.mod that asks for a newer Go gets it, from the Go module proxy.
      GOTOOLCHAIN: 'auto',
      GOMAXPROCS: '2',
      GOMEMLIMIT: '768MiB',
      GIT_TERMINAL_PROMPT: '0',
      ...(priv ? { GOPRIVATE: priv } : {}),
      ...auth,
    }
    const go = async (args: string[]) => {
      try {
        await run('go', args, { cwd: moduleDir, env, timeout: this.options.timeoutMs ?? 10 * 60_000, maxBuffer: 16 * 1024 * 1024 })
      } catch (error) {
        const said = `${(error as { stderr?: string }).stderr ?? ''}`.trim().split('\n').filter(Boolean).slice(-4).join(' ')
        throw new Error(`go ${args[0]} ${args[1] ?? ''}`.trim() + ` failed: ${said || (error as Error).message}`)
      }
    }
    for (const [path, version] of ask.keep ?? []) await go(['mod', 'edit', `-require=${path}@${version}`])
    if (ask.pins.length) await go(['get', ...ask.pins.map((p) => `${p.module}@${p.rev}`)])
    await go(['mod', 'tidy'])
    // A module that vendors what it requires (vendor/modules.txt) builds from vendor/: it's made again too, or Go
    // refuses the build ("inconsistent vendoring").
    if (await vendors(moduleDir)) await go(['mod', 'vendor'])
    const after = parseGoMod(await readFile(join(moduleDir, 'go.mod'), 'utf8'))
    return Object.fromEntries(ask.pins.map((p) => [p.module, after.requires.get(p.module) ?? '']))
  }
}
