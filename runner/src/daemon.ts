import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname, userInfo } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { detect, diskLines, foundLines, joinAgent, joinMachine, lookOnDisk, type Server } from './brain.ts'
import { toolsHere } from './engines.ts'
import { findable, toolInfo, type AgentTool } from '../../shared/agents.ts'
import { heldIn } from './held.ts'
import { dialableAddresses, pairingLine } from './listen.ts'
import { serviceEnv } from './network.ts'
import { launcherFor, stopTreeArgs, taskName, taskXml } from './windows.ts'

// Agents in the background: `binders add` sets an agent up on this machine and keeps its runner going as a service of
// the user's (a LaunchAgent on a Mac, a systemd --user unit on Linux), which starts at login, starts again after a
// crash, and writes its log to ~/.binders/logs. `binders list` shows them, and logs, start, stop, restart and remove
// do what they say. What each one is (its hub, folder and name) is kept in ~/.binders/agents/<name>.json, its token
// beside it in a file only this user can read, never in the service's own settings. On Windows it's a logon task of the
// user's, which runs a small launcher kept beside them, and a person stopping it leaves a file its runner watches for,
// as Windows has no signal to ask a process with.

const run = promisify(execFile)

export const subcommands = new Set(['add', 'host', 'join', 'list', 'ls', 'logs', 'start', 'stop', 'restart', 'remove', 'rm'])

const base = () => process.env.BINDERS_HOME ?? join(homedir(), '.binders')
const agentsDir = () => join(base(), 'agents')
const logsDir = () => join(base(), 'logs')
const runnerFile = () => join(base(), 'binders-runner.mjs')
const label = (name: string) => `io.binders.runner.${name}`
const plistOf = (name: string) => join(homedir(), 'Library', 'LaunchAgents', `${label(name)}.plist`)
const unitName = (name: string) => `binders-runner-${name}.service`
const unitOf = (name: string) => join(homedir(), '.config', 'systemd', 'user', unitName(name))
const logOf = (name: string) => join(logsDir(), `${name}.log`)
const tokenOf = (name: string) => join(agentsDir(), `${name}.token`)
/** The key the hub opens the relay's channel with, for a machine it dials (binders host --listen). */
const keyOf = (name: string) => join(agentsDir(), `${name}.relay-key`)
const launcherOf = (name: string) => join(agentsDir(), `${name}.cmd`)
export const stopFileOf = (name: string) => join(agentsDir(), `${name}.stop`)
export const pidFileOf = (name: string) => join(agentsDir(), `${name}.pid`)

export interface Saved {
  name: string
  /** The agent's name on the hub, and its id there. */
  agent: string
  agentId?: string
  hub: string
  workspace: string
  addedAt: string
  /** The proxy and certificate settings of the shell that set it up, which a service doesn't otherwise get. */
  network?: Record<string, string>
  /** A brain machine (a bnw_ token): it serves this machine's model servers to the hub, and has no workspace. */
  kind?: 'brain'
  /** The model servers it was told of, besides the usual places it looks. */
  serve?: string[]
  /** It hosts cloud runs too (binders host): each in a container here, up to hostMost at once. */
  host?: boolean
  hostMost?: number
  /** The hub dials it (binders host --listen): the port its relay's channel is served on, and the addresses, if given. */
  listen?: { port: number; on?: string[] }
}

/**
 * Why not to do this as root: a service of root's, made through sudo, leaves files only root can write and never reaches
 * its person's login. Someone who signs in as root on Linux has a service manager of their own, and stays welcome.
 */
export function refusedAsRoot(uid: number | undefined, os: NodeJS.Platform = process.platform, sudoUser = process.env.SUDO_USER) {
  if (uid !== 0 || (os !== 'darwin' && !sudoUser)) return undefined
  return `Run this as yourself, without sudo: an agent's service runs as the account that sets it up.${sudoUser ? ` If sudo left files behind: sudo chown -R "${sudoUser}" ~/.binders` : ''}`
}

type Platform = 'mac' | 'linux' | 'windows' | 'other'
const platform: Platform = process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'linux' : process.platform === 'win32' ? 'windows' : 'other'

const slug = (text: string) => text.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'agent'
const xml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const home = (path: string) => (/^~[/\\]/.test(path) ? join(homedir(), path.slice(2)) : resolve(path))

async function saved(): Promise<Saved[]> {
  const names = await readdir(agentsDir()).catch(() => [] as string[])
  const all = await Promise.all(names.filter((n) => n.endsWith('.json')).map((n) => readFile(join(agentsDir(), n), 'utf8').then((t) => JSON.parse(t) as Saved).catch(() => undefined)))
  return all.filter((s): s is Saved => !!s).sort((a, b) => a.name.localeCompare(b.name))
}

async function one(name: string | undefined): Promise<Saved> {
  const all = await saved()
  if (!name) throw new Error(all.length ? `Which agent? ${all.map((s) => s.name).join(', ')}` : 'No agents on this machine yet: binders add --token … sets one up.')
  const found = all.find((s) => s.name === name) ?? all.find((s) => s.name.startsWith(name) || slug(s.agent) === slug(name))
  if (!found) throw new Error(`No agent “${name}” on this machine. binders list shows them.`)
  return found
}

// The service --------------------------------------------------------------------------------------------------------

// launchd's domains for this user, in order: the desktop session's (gui/<uid>), and the user's own (user/<uid>), which
// every session has. Over SSH, or in a terminal without a desktop session (the hub's agent terminal among them),
// launchd refuses gui/ with "125: Domain does not support specified action", so the service goes in user/ instead.
const domains = () => [`gui/${process.getuid!()}`, `user/${process.getuid!()}`]

/** Whether launchd refused a domain because this session doesn't have it. */
export const refusedDomain = (error: unknown) => {
  const e = error as { stderr?: string; message?: string } | undefined
  return /\b125\b|domain does not support/i.test(`${e?.stderr ?? ''} ${e?.message ?? String(error)}`)
}

type Launchctl = (args: string[]) => Promise<unknown>
const launchctl: Launchctl = (args) => run('launchctl', args)

/** Loads a service from its plist, into the first of this user's domains this session has. Says which. */
export async function bootstrap(plist: string, call: Launchctl = launchctl, all = domains()) {
  let refused: unknown
  for (const domain of all) {
    try {
      await call(['bootstrap', domain, plist])
      return domain
    } catch (error) {
      if (!refusedDomain(error)) throw error
      refused = error
    }
  }
  throw refused
}

/** The domain an agent's service is loaded in, if it is. */
async function loadedIn(name: string) {
  for (const domain of domains()) if (await run('launchctl', ['print', `${domain}/${label(name)}`]).then(() => true, () => false)) return domain
  return undefined
}

/** Takes an agent's service out of launchd, whichever domain it's in. */
const bootout = (name: string) => Promise.all(domains().map((d) => run('launchctl', ['bootout', `${d}/${label(name)}`]).catch(() => undefined)))

/** What the service runs: this Node, the runner file, and where to find the agent's token. */
function command(s: Saved) {
  if (s.kind === 'brain') return [process.execPath, runnerFile(), 'brain', '--hub', s.hub, '--token-file', tokenOf(s.name), '--name', s.name, ...(s.serve?.length ? ['--serve', s.serve.join(',')] : []), ...(s.host ? ['--host', ...(s.hostMost ? ['--most', String(s.hostMost)] : [])] : []), ...(s.listen ? ['--listen', String(s.listen.port), '--key-file', keyOf(s.name), ...(s.listen.on?.length ? ['--on', s.listen.on.join(',')] : [])] : [])]
  return [process.execPath, runnerFile(), '--hub', s.hub, '--workspace', s.workspace, '--token-file', tokenOf(s.name), '--name', s.name]
}

/** The PATH the agent's tools are found on: this shell's, which has them, and the usual places. */
const path = () => [...new Set([...(process.env.PATH ?? '').split(delimiter), ...(platform === 'windows' ? [] : ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']), join(homedir(), '.local', 'bin')].filter(Boolean))].join(delimiter)

/**
 * Its systemd unit. KillMode=process: stopping it signals the runner alone, which stops what it should. By default
 * systemd also kills everything else it started, and a card's holder is there to outlive the runner.
 */
export function unitFor(s: Saved) {
  const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `"${a.replace(/(["\\$`])/g, '\\$1')}"`)
  // systemd reads % as the start of one of its own values, and a proxy's password can well have one.
  const environment = Object.entries(s.network ?? {}).map(([name, value]) => `Environment="${name}=${value.replace(/(["\\])/g, '\\$1').replace(/%/g, '%%')}"\n`).join('')
  return `[Unit]
Description=Binders runner: ${s.agent}

[Service]
ExecStart=${command(s).map(quote).join(' ')}
WorkingDirectory=${s.workspace}
Environment=PATH=${path()}
${environment}Restart=always
RestartSec=10
KillMode=process
StandardOutput=append:${logOf(s.name)}
StandardError=append:${logOf(s.name)}

[Install]
WantedBy=default.target
`
}

/** A service's settings. With a proxy's address among them, which can carry its password, for this user alone. */
async function writeService(file: string, text: string, s: Saved) {
  await writeFile(file, text)
  if (s.network) await chmod(file, 0o600)
}

async function writeUnit(s: Saved) {
  await mkdir(join(homedir(), '.config', 'systemd', 'user'), { recursive: true })
  await writeService(unitOf(s.name), unitFor(s), s)
  await run('systemctl', ['--user', 'daemon-reload'])
}

/**
 * A systemd user service stops when its person logs out of the machine (an SSH session ending, say), unless the user
 * is allowed to linger. Turned on here when the system lets this user do it; when it doesn't, the line to run instead.
 * Nothing when it was on already.
 */
export async function keepRunningAfterLogout(call: (command: string, args: string[]) => Promise<{ stdout: string }> = (command, args) => run(command, args), user = userInfo().username) {
  const on = await call('loginctl', ['show-user', user, '--property=Linger']).then((r) => /Linger=yes/.test(r.stdout), () => false)
  if (on) return undefined
  const turned = await call('loginctl', ['enable-linger', user]).then(() => true, () => false)
  return turned
    ? `It keeps running after you log out: lingering is now on for ${user}.`
    : `It stops when you log out of this machine, until you log in again. To keep it running, run once: sudo loginctl enable-linger ${user}`
}

/**
 * What to say when a folder an agent is set up in isn't a git repo and holds none: its cards are worked straight in that
 * folder, with no branch or worktree of their own. A folder inside a repo, or one with repos directly in it, is fine.
 */
export async function folderWarning(folder: string) {
  const top = (dir: string) => run('git', ['-C', dir, 'rev-parse', '--show-toplevel']).then((r) => r.stdout.trim(), () => '')
  if (await top(folder)) return undefined
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(folder, entry.name)
    const found = await top(dir)
    if (found && (await realpath(found).catch(() => found)) === (await realpath(dir).catch(() => dir))) return undefined
  }
  return `${folder} isn’t a git repo and has no repo in it, so the agent will work straight in that folder, with no branch of its own for each card. Point --workspace at a repo, or a folder of repos, to give each card its own branch.`
}

/** The GitHub repo a folder is a clone of (owner/name, from its origin), if it is one: as the runner reads it for its cards. */
async function repoOf(dir: string) {
  const origin = await run('git', ['-C', dir, 'remote', 'get-url', 'origin']).then((r) => r.stdout.trim(), () => '')
  return /^(?:https?:\/\/[^/]+\/|[\w.-]+@[^:]+:|ssh:\/\/[\w.-]+@[^/]+\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(origin)?.[1]
}

/**
 * The GitHub repos a folder holds: the repo it is, or is inside, or those directly inside it (up to 64), each as
 * owner/name from its origin. A repo with no GitHub origin isn't one. A dozen, as it was, registered an agent for the
 * first twelve of a larger workspace alone, and the hub gave it no token for the rest.
 */
export async function reposHere(folder: string) {
  const top = (dir: string) => run('git', ['-C', dir, 'rev-parse', '--show-toplevel']).then((r) => r.stdout.trim(), () => '')
  if (await top(folder)) return [await repoOf(folder)].filter((r): r is string => !!r)
  const repos: string[] = []
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const dir = join(folder, entry.name)
    const found = await top(dir)
    if (!found || (await realpath(found).catch(() => found)) !== (await realpath(dir).catch(() => dir))) continue
    const repo = await repoOf(dir)
    if (repo && !repos.some((r) => r.toLowerCase() === repo.toLowerCase())) repos.push(repo)
    if (repos.length >= 64) break
  }
  return repos
}

/** Its LaunchAgent. */
export function plistFor(s: Saved) {
  const args = command(s).map((a) => `    <string>${xml(a)}</string>`).join('\n')
  const environment = Object.entries(s.network ?? {}).map(([name, value]) => `    <key>${xml(name)}</key><string>${xml(value)}</string>\n`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${label(s.name)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>WorkingDirectory</key><string>${xml(s.workspace)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xml(path())}</string>
    <key>HOME</key><string>${xml(homedir())}</string>
${environment}  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xml(logOf(s.name))}</string>
  <key>StandardErrorPath</key><string>${xml(logOf(s.name))}</string>
</dict>
</plist>
`
}

/** Whether a process is there, on any platform. */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const runningPid = async (s: Saved) => {
  const pid = await readFile(pidFileOf(s.name), 'utf8').then(Number, () => 0)
  return pid && alive(pid) ? pid : undefined
}

/** Asks a Windows runner to stop, by the file it watches for, and gives it time to put its cards back before ending it. */
async function stopOnWindows(s: Saved) {
  await writeFile(stopFileOf(s.name), '')
  const pid = await runningPid(s)
  const until = Date.now() + 30_000
  while (pid && alive(pid) && Date.now() < until) await new Promise((done) => setTimeout(done, 250))
  if (pid && alive(pid)) await run('taskkill', stopTreeArgs(pid)).catch(() => undefined)
  await run('schtasks', ['/End', '/TN', taskName(s.name)]).catch(() => undefined)
}

async function startOnWindows(s: Saved) {
  await rm(stopFileOf(s.name), { force: true })
  await run('schtasks', ['/Run', '/TN', taskName(s.name)])
}

async function installOnWindows(s: Saved) {
  await stopOnWindows(s)
  const env = { PATH: path(), ...(process.env.BINDERS_HOME ? { BINDERS_HOME: process.env.BINDERS_HOME } : {}), ...(s.network ?? {}) }
  await writeFile(launcherOf(s.name), launcherFor({ command: command(s), workspace: s.workspace, env, log: logOf(s.name), stopFile: stopFileOf(s.name) }))
  const task = join(agentsDir(), `${s.name}.task.xml`)
  const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${process.env.USERNAME}` : String(process.env.USERNAME)
  await writeFile(task, `\ufeff${taskXml({ description: `Binders runner: ${s.agent}`, user, launcher: launcherOf(s.name) })}`, 'utf16le')
  try {
    await run('schtasks', ['/Create', '/F', '/TN', taskName(s.name), '/XML', task])
  } catch (error) {
    const said = String((error as { stderr?: string }).stderr ?? (error as Error).message).trim()
    throw new Error(`Windows wouldn’t add its logon task (${said}). Your organization may not allow it. You can run it in a terminal instead: set BINDERS_TOKEN, then node ${runnerFile()} --hub ${s.hub}`)
  } finally {
    await rm(task, { force: true })
  }
  await startOnWindows(s)
}

async function install(s: Saved) {
  await mkdir(logsDir(), { recursive: true })
  if (platform === 'windows') return installOnWindows(s)
  if (platform === 'mac') {
    await mkdir(join(homedir(), 'Library', 'LaunchAgents'), { recursive: true })
    await writeService(plistOf(s.name), plistFor(s), s)
    await bootout(s.name)
    await bootstrap(plistOf(s.name))
    return
  }
  if (platform === 'linux') {
    await writeUnit(s)
    await run('systemctl', ['--user', 'enable', '--now', unitName(s.name)])
    return
  }
  throw new Error('Running agents in the background works on macOS and Linux. Here, start one in a terminal: BINDERS_TOKEN=… node ~/.binders/binders-runner.mjs --hub …')
}

/** Whether its service is running, and as which process. */
async function status(s: Saved): Promise<{ running: boolean; pid?: number; loaded: boolean }> {
  if (platform === 'mac') {
    const domain = await loadedIn(s.name)
    const out = domain ? await run('launchctl', ['print', `${domain}/${label(s.name)}`]).then((r) => r.stdout, () => '') : ''
    if (!out) return { running: false, loaded: false }
    const pid = Number(/\bpid = (\d+)/.exec(out)?.[1]) || undefined
    return { running: /\bstate = running\b/.test(out), pid, loaded: true }
  }
  if (platform === 'linux') {
    const out = await run('systemctl', ['--user', 'show', unitName(s.name), '-p', 'ActiveState', '-p', 'MainPID', '-p', 'LoadState']).then((r) => r.stdout, () => '')
    const pid = Number(/MainPID=(\d+)/.exec(out)?.[1]) || undefined
    return { running: /ActiveState=active/.test(out), pid, loaded: !/LoadState=not-found/.test(out) }
  }
  if (platform === 'windows') {
    const loaded = await run('schtasks', ['/Query', '/TN', taskName(s.name)]).then(() => true, () => false)
    const pid = loaded ? await runningPid(s) : undefined
    return { running: !!pid, pid, loaded }
  }
  return { running: false, loaded: false }
}

async function start(s: Saved) {
  if (platform === 'windows') return startOnWindows(s)
  if (platform === 'mac') {
    const domain = await loadedIn(s.name)
    if (!domain) return install(s)
    await run('launchctl', ['kickstart', `${domain}/${label(s.name)}`])
  } else if (platform === 'linux') await run('systemctl', ['--user', 'start', unitName(s.name)])
}

async function stop(s: Saved) {
  if (platform === 'windows') return stopOnWindows(s)
  // Taken out of launchd altogether: kept alive, a stopped one would only be started again.
  if (platform === 'mac') await bootout(s.name)
  else if (platform === 'linux') {
    // A unit set up before KillMode=process would take the cards a stop now leaves running.
    await writeUnit(s).catch(() => undefined)
    await run('systemctl', ['--user', 'stop', unitName(s.name)]).catch(() => undefined)
  }
}

async function restart(s: Saved) {
  if (platform === 'windows') {
    await stopOnWindows(s)
    return startOnWindows(s)
  }
  if (platform === 'mac') {
    const domain = await loadedIn(s.name)
    if (!domain) return install(s)
    // Asked to go, so it can leave what it should and say so (kickstart -k doesn't ask): launchd keeps it alive.
    await run('launchctl', ['kill', 'SIGTERM', `${domain}/${label(s.name)}`]).catch(() => undefined)
    await run('launchctl', ['kickstart', `${domain}/${label(s.name)}`]).catch(() => undefined)
  } else if (platform === 'linux') {
    // A unit set up before KillMode=process would take its cards with it.
    await writeUnit(s)
    await run('systemctl', ['--user', 'restart', unitName(s.name)])
  }
}

/** Asks its runner to end what it's running for good: its cards go back on the board, as with Ctrl-C. */
async function endRunner(s: Saved) {
  const { running, pid } = await status(s)
  if (!running || !pid) return
  if (platform === 'windows') return stopOnWindows(s)
  process.kill(pid, 'SIGINT')
  const until = Date.now() + 10_000
  while (Date.now() < until && alive(pid)) await new Promise((done) => setTimeout(done, 100))
}

/** Whatever is still in a holder, with no runner to come back to it, stopped and its cards given back. */
async function endHeld(s: Saved, handBack: HandBack) {
  if (!s.agentId) return
  const left = await heldIn(join(base(), 'held', s.agentId.replace(/[^\w-]/g, '').slice(0, 12)))
  const cards = left.filter((held) => held.meta.kind === 'card').map((held) => held.meta.key)
  for (const held of left) {
    await held.stopAndWait()
    if (held.meta.github) await rm(held.meta.github, { recursive: true, force: true })
    if (held.meta.config) await rm(held.meta.config, { force: true })
    await held.remove()
  }
  if (!cards.length) return
  const token = await readFile(tokenOf(s.name), 'utf8').then((text) => text.trim(), () => '')
  if (token) await handBack(s.hub, token, cards, 'Its runner was removed from this machine.').catch(() => undefined)
}

async function remove(s: Saved, handBack: HandBack) {
  await endRunner(s)
  await stop(s)
  await endHeld(s, handBack)
  if (platform === 'mac') await rm(plistOf(s.name), { force: true })
  if (platform === 'linux') {
    await run('systemctl', ['--user', 'disable', unitName(s.name)]).catch(() => undefined)
    await rm(unitOf(s.name), { force: true })
    await run('systemctl', ['--user', 'daemon-reload']).catch(() => undefined)
  }
  if (platform === 'windows') {
    await run('schtasks', ['/Delete', '/F', '/TN', taskName(s.name)]).catch(() => undefined)
    for (const file of [launcherOf(s.name), stopFileOf(s.name), pidFileOf(s.name)]) await rm(file, { force: true })
  }
  await rm(join(agentsDir(), `${s.name}.json`), { force: true })
  await rm(tokenOf(s.name), { force: true })
  await rm(keyOf(s.name), { force: true })
}

/** The end of a log, and what's added to it if asked: Windows has no tail. */
async function tailLog(file: string, lines: number, follow: boolean) {
  const text = await readFile(file, 'utf8').catch(() => '')
  process.stdout.write(text.split('\n').slice(-lines - 1).join('\n'))
  let at = Buffer.byteLength(text)
  while (follow) {
    await new Promise((done) => setTimeout(done, 1000))
    const now = await readFile(file).catch(() => Buffer.alloc(0))
    if (now.length > at) process.stdout.write(now.subarray(at))
    at = now.length
  }
}

/** What setting an agent up touches on this machine: its service, and what it looks at. A test puts stand-ins here. */
export interface Ports {
  /** Puts the service in place and starts it. */
  install: (s: Saved) => Promise<void>
  /** Keeps a Linux user's services running after they log out: what it says of that, if anything. */
  keepRunning: () => Promise<string | undefined>
  /** What's on this machine: the agent tools installed, and the GitHub repos a folder holds. */
  look: (folder: string) => Promise<{ tools: AgentTool[]; repos: string[] }>
  /** The model servers here, for a machine that lends its models. */
  detect: (serve: string[]) => Promise<Server[]>
  /** The models downloaded here and where they were looked for: what binders add says of them. */
  disk: () => ReturnType<typeof lookOnDisk>
  host: () => string
}

const here: Ports = {
  install,
  keepRunning: () => (platform === 'linux' ? keepRunningAfterLogout().catch(() => undefined) : Promise.resolve(undefined)),
  look: async (folder) => ({ tools: toolsHere(), repos: await reposHere(folder).catch(() => []) }),
  detect: (serve) => detect(serve),
  disk: () => lookOnDisk(),
  host: () => hostname(),
}

/**
 * Saves an agent (or a machine that serves models) as it is on this machine and starts its service: what `binders add`
 * and `binders join` both do with a token. The same agent again is the same service, with the new token.
 */
async function setUp(input: { hub: string; token: string; workspace: string; me: { name: string; id?: string }; named?: string; brain?: boolean; serve?: string[]; host?: { most?: number }; listen?: { port: number; on?: string[] } }, put: Ports['install']) {
  const { hub, token, workspace, me, brain, serve = [], host, listen } = input
  const existing = (await saved()).find((s) => (me.id && s.agentId === me.id) || (s.agent === me.name && s.hub === hub))
  let name = existing?.name ?? (input.named !== undefined ? slug(input.named) : slug(me.name))
  if (!existing) for (let n = 2; (await saved()).some((s) => s.name === name); n++) name = `${slug(me.name)}-${n}`
  const network = serviceEnv()
  const carried = Object.keys(network)
  const s: Saved = { name, agent: me.name, ...(me.id ? { agentId: me.id } : {}), hub, workspace, addedAt: existing?.addedAt ?? new Date().toISOString(), ...(carried.length ? { network } : {}), ...(brain ? { kind: 'brain' as const, ...(serve.length ? { serve } : {}), ...(host ? { host: true, ...(host.most ? { hostMost: host.most } : {}) } : {}), ...(listen ? { listen } : {}) } : {}) }
  await mkdir(agentsDir(), { recursive: true, mode: 0o700 })
  // The relay's key, for the hub to open its channel with: kept as it is when it's added again, so its line still holds.
  if (listen && !(await stat(keyOf(name)).then(() => true, () => false))) await writeFile(keyOf(name), randomBytes(32).toString('base64url'), { mode: 0o600 })
  await writeFile(tokenOf(name), token, { mode: 0o600 })
  await chmod(tokenOf(name), 0o600)
  await writeFile(join(agentsDir(), `${name}.json`), JSON.stringify(s, null, 2))
  await put(s)
  return { s, existing, carried }
}

// The commands --------------------------------------------------------------------------------------------------------

function flags(args: string[]) {
  const out: Record<string, string | boolean> = {}
  const rest: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (!a.startsWith('--')) { rest.push(a); continue }
    const [key, inline] = a.slice(2).split('=', 2)
    if (inline !== undefined) out[key] = inline
    else if (args[i + 1] !== undefined && !args[i + 1].startsWith('--') && !['all', 'follow', 'f'].includes(key)) out[key] = args[++i]
    else out[key] = true
  }
  return { flags: out, rest }
}

const ago = (ms: number) => {
  const s = Math.round(ms / 1000)
  return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`
}

/** Who a token is, as the hub says: the agent's name and id. */
type WhoAmI = (hub: string, token: string) => Promise<{ name: string; id?: string }>
type HandBack = (hub: string, token: string, cards: string[], why: string) => Promise<unknown>

export async function daemonCommand(argv: string[], whoami: WhoAmI, handBack: HandBack = async () => undefined, given: Partial<Ports> = {}): Promise<number> {
  const ports: Ports = { ...here, ...given }
  const [sub, ...args] = argv
  const root = ['add', 'join', 'start', 'restart'].includes(sub) ? refusedAsRoot(process.getuid?.()) : undefined
  if (root) throw new Error(root)
  const { flags: f, rest } = flags(args)
  const all = f.all === true
  // binders host: binders add for a machine of yours that hosts cloud runs as well as lending its models.
  const hostRuns = sub === 'host' || f.host === true ? { most: Number(f.most) || undefined } : undefined
  // binders host --listen PORT [--on ADDR,ADDR]: the hub dials this machine, which can't reach the hub.
  const listenPort = f.listen === undefined ? undefined : Number(f.listen)
  if (listenPort !== undefined && !(Number.isInteger(listenPort) && listenPort > 0 && listenPort < 65536)) throw new Error('binders host --listen needs the port the hub dials it at, such as --listen 4410.')
  const listen = listenPort ? { port: listenPort, ...(typeof f.on === 'string' ? { on: f.on.split(',').map((a) => a.trim()).filter(Boolean) } : {}) } : undefined
  if (listen && !hostRuns) throw new Error('--listen is for binders host: a machine of yours the hub dials.')
  switch (sub === 'host' ? 'add' : sub) {
    case 'add': {
      let token = String(f.token ?? process.env.BINDERS_TOKEN ?? '')
      if (!/^bn[dwj]_/.test(token)) throw new Error('binders add needs the agent’s token: --token bnd_… (from its Start the runner on the Agents page), or the line from Settings → Inference providers → Your machines.')
      const hub = String(f.hub ?? process.env.BINDERS_URL ?? '').replace(/\/$/, '')
      if (!/^https?:\/\//.test(hub)) throw new Error('binders add needs the hub: --hub https://…')
      // A brain machine: no workspace, and the servers it was told of besides the usual places.
      const brain = token.startsWith('bnw_') || token.startsWith('bnj_')
      if (hostRuns && !brain) throw new Error('binders host needs the line from Settings → Inference providers → Your machines (bnj_…): it hosts cloud runs for the hub as one of your machines.')
      // It links with Node's own WebSocket, from Node 22.
      if (brain && typeof WebSocket === 'undefined') throw new Error(`Serving models to the hub needs Node 22 or newer; this is ${process.version}. brew upgrade node, or https://nodejs.org`)
      // The line from Settings → Inference providers: this machine joins, under its own name, with a token of its own.
      if (listen && !token.startsWith('bnj_')) throw new Error('binders host --listen needs the line from Settings → Cloud runners → A machine of yours (bnj_…).')
      // The hub dials it: it can't join yet, and does so through the relay once the hub reaches it, keeping the line meanwhile.
      const joined = token.startsWith('bnj_') && !listen ? await joinMachine(hub, token) : undefined
      if (joined) token = joined.token
      const serve = typeof f.serve === 'string' ? f.serve.split(',').map((u) => u.trim()).filter(Boolean) : []
      const workspace = brain ? homedir() : home(String(f.workspace ?? process.cwd()))
      if (!(await stat(workspace).then((x) => x.isDirectory(), () => false))) throw new Error(`${workspace} isn’t a folder.`)
      const me = joined ? { name: joined.name, ...(joined.id ? { id: joined.id } : {}) } : listen ? { name: ports.host() } : await whoami(hub, token)
      const { s, existing, carried } = await setUp({ hub, token, workspace, me, named: typeof f.name === 'string' ? f.name : undefined, brain, serve, ...(hostRuns ? { host: hostRuns } : {}), ...(listen ? { listen } : {}) }, ports.install)
      const name = s.name
      const logout = await ports.keepRunning()
      const wrongFolder = brain ? undefined : await folderWarning(workspace).catch(() => undefined)
      if (brain) {
        console.log(`✓ ${me.name} ${existing ? 'is serving this machine’s models to the hub again' : 'is serving this machine’s models to the hub'}, in the background.`)
        for (const line of foundLines(await ports.detect(serve))) console.log(line)
        for (const line of diskLines(await ports.disk())) console.log(line)
        console.log('  Your hub uses the best of them for each job you haven’t set yourself: see Settings → Inference providers.')
        if (hostRuns) console.log('  It hosts cloud runs too: each agent’s job in a container of its own here (Docker, or Apple’s container tool on a Mac), gone when the job is.')
        if (listen) {
          const line = pairingLine({ name: me.name, port: listen.port, addresses: dialableAddresses(listen.on), key: (await readFile(keyOf(s.name), 'utf8')).trim() })
          console.log(`\n  The hub dials it, on port ${listen.port}. Paste this line in Settings → Cloud runners → A machine of yours, where the hub asks for it:\n`)
          console.log(line)
          console.log('\n  Only the hub may hold it: it opens this machine’s way in.')
        }
      }
      else console.log(`✓ ${me.name} ${existing ? 'restarted' : 'is running'} in the background, in ${workspace}.`)
      console.log(`  binders list · binders logs ${name} -f · binders restart ${name} · binders remove ${name}`)
      if (wrongFolder) console.log(`  Warning: ${wrongFolder}`)
      if (logout) console.log(`  ${logout}`)
      if (carried.length) console.log(`  It keeps this shell's ${carried.join(', ')}. To change them, run binders add again.`)
      if (platform === 'windows') console.log('  It starts each time you log in to Windows, not before.')
      if (!brain && platform === 'mac' && workspace.startsWith(join(homedir(), 'Documents'))) console.log('  macOS may ask once whether node may use your Documents folder: allow it, or the agent can’t read its code.')
      return 0
    }
    case 'join': {
      // The line from the Agents page: this machine looks at itself, the hub chooses its tool and makes its agent, and
      // it's set up here as binders add does; for a hub admin's line, its models are lent to the hub's brain as well.
      const line = String(rest[0] ?? f.token ?? '')
      if (!/^bnj_/.test(line)) throw new Error('binders join needs the line from the Agents page: binders join bnj_… (Add a machine makes one).')
      const hub = String(f.hub ?? process.env.BINDERS_URL ?? '').replace(/\/$/, '')
      if (!/^https?:\/\//.test(hub)) throw new Error('binders join needs the hub: --hub https://…')
      const workspace = home(String(f.workspace ?? process.cwd()))
      if (!(await stat(workspace).then((x) => x.isDirectory(), () => false))) throw new Error(`${workspace} isn’t a folder.`)
      const found = await ports.look(workspace)
      const names = (ids: AgentTool[]) => ids.map((id) => toolInfo(id).name).join(', ')
      if (!found.tools.length) {
        console.log('No agent tool found on this machine.')
        console.log(`  Binders looked for ${findable.map((t) => `${t.name} (${t.command})`).join(', ')}.`)
        console.log('  Install one of them, then run the same line again: that’s all it takes.')
        return 1
      }
      console.log('Looking at this machine')
      console.log(`  Agent tools: ${names(found.tools)}`)
      console.log(found.repos.length ? `  GitHub repos in ${workspace.replace(homedir(), '~')}: ${found.repos.join(', ')}` : `  No GitHub repos in ${workspace.replace(homedir(), '~')}.`)
      const joined = await joinAgent(hub, line, { host: ports.host(), tools: found.tools, folder: workspace, repos: found.repos })
      const tool = toolInfo(joined.agent.tool as AgentTool).name
      console.log(found.tools.length === 1 ? `Binders chose ${tool}, as it’s installed here.` : `Binders chose ${tool}, the one it prefers of those installed here.`)
      const { s, existing, carried } = await setUp({ hub, token: joined.agent.token, workspace, me: { name: joined.agent.name, id: joined.agent.id }, named: typeof f.name === 'string' ? f.name : undefined }, ports.install)
      console.log(`✓ ${joined.agent.name}${joined.binder ? `, in ${joined.binder.name},` : ''} is running in the background${existing ? ' again' : ''}.`)
      console.log(`  binders list shows it · binders logs ${s.name} -f follows it · binders stop ${s.name} stops it`)
      if (joined.machine) {
        const serve = typeof f.serve === 'string' ? f.serve.split(',').map((u) => u.trim()).filter(Boolean) : []
        if (typeof WebSocket === 'undefined') console.log(`  This machine’s models aren’t lent to the hub: that needs Node 22 or newer, and this is ${process.version}.`)
        else {
          await setUp({ hub, token: joined.machine.token, workspace: homedir(), me: { name: joined.machine.name, ...(joined.machine.id ? { id: joined.machine.id } : {}) }, brain: true, serve }, ports.install)
          // Voices aren't models the hub chooses among; the rest are.
          const count = (await ports.detect(serve)).filter((x) => x.kind !== 'say').reduce((sum, x) => sum + x.models.length, 0)
          console.log(count ? `  Also lending this machine’s models to the hub: ${count} found.` : '  Also lending this machine’s models to the hub: none found yet. Any you start are offered within five minutes.')
        }
      } else if (joined.machineWhy) console.log(`  This machine’s models aren’t lent to the hub: ${joined.machineWhy}`)
      const wrongFolder = found.repos.length ? undefined : await folderWarning(workspace).catch(() => undefined)
      const logout = await ports.keepRunning()
      if (wrongFolder) console.log(`  Warning: ${wrongFolder}`)
      if (logout) console.log(`  ${logout}`)
      if (carried.length) console.log(`  It keeps this shell's ${carried.join(', ')}. To change them, run the line again.`)
      if (platform === 'windows') console.log('  It starts each time you log in to Windows, not before.')
      if (platform === 'mac' && workspace.startsWith(join(homedir(), 'Documents'))) console.log('  macOS may ask once whether node may use your Documents folder: allow it, or the agent can’t read its code.')
      return 0
    }
    case 'list':
    case 'ls': {
      const list = await saved()
      if (!list.length) {
        console.log('No agents on this machine yet. binders add --token … --workspace … sets one up.')
        return 0
      }
      const rows = await Promise.all(list.map(async (s) => {
        const st = await status(s)
        const since = st.pid ? await run('ps', ['-o', 'etime=', '-p', String(st.pid)]).then((r) => r.stdout.trim(), () => '') : ''
        const log = await stat(logOf(s.name)).then((x) => ago(Date.now() - x.mtimeMs), () => '')
        return [s.name, st.running ? 'running' : st.loaded ? 'stopped' : 'off', st.pid ? String(st.pid) : '-', since || '-', log ? `${log} ago` : '-', s.kind === 'brain' ? '(serves models)' : s.workspace.replace(homedir(), '~'), s.agent]
      }))
      const head = ['NAME', 'STATE', 'PID', 'UP', 'LAST LOG', 'WORKSPACE', 'AGENT']
      const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)))
      for (const r of [head, ...rows]) console.log(r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd())
      return 0
    }
    case 'logs': {
      const s = await one(rest[0])
      const follow = f.follow === true || f.f === true || args.includes('-f')
      if (platform === 'windows') await tailLog(logOf(s.name), Number(f.lines ?? 80), follow)
      else await new Promise<void>((done) => spawn('tail', ['-n', String(f.lines ?? 80), ...(follow ? ['-f'] : []), logOf(s.name)], { stdio: 'inherit' }).on('exit', () => done()))
      return 0
    }
    case 'start':
    case 'stop':
    case 'restart':
    case 'remove':
    case 'rm': {
      const targets = all ? await saved() : [await one(rest[0])]
      for (const s of targets) {
        if (sub === 'start') await start(s)
        else if (sub === 'stop') await stop(s)
        else if (sub === 'restart') await restart(s)
        else await remove(s, handBack)
        console.log(`✓ ${s.name}: ${{ start: 'started', stop: 'stopped (binders start brings it back)', restart: 'restarted', remove: 'removed', rm: 'removed' }[sub]}`)
      }
      return 0
    }
  }
  return 1
}

export const usage = `binders: Binders agents on this machine. Cards kept running through restarts carry on through stop and restart; remove ends them.

  binders add --token bnd_… [--workspace DIR] [--hub URL] [--name NAME]
                         set an agent up and keep it running in the background (at login, after a crash), with
                         the proxy and certificate settings of this shell
  binders join bnj_… [--workspace DIR] [--serve URL,URL]
                         one line for a machine with code on it, from Add a machine on the Agents page: it looks at
                         what's here, the hub chooses the agent tool and makes its agent, and it's kept running in
                         the background. A hub admin's line also lends this machine's models to the hub
  binders add --token bnj_… [--serve URL,URL]
                         give the hub's brain this machine's models (Ollama, LM Studio, vLLM or NIM, MLX, whisper,
                         Kokoro and, on a Mac, its voices), in the background; the line is in Settings → Inference providers →
                         Your machines. --serve adds servers it doesn't find on its own
  binders host --token bnj_… [--most N] [--listen PORT [--on ADDR,ADDR]]
                         one of your machines as a host for cloud runs: each agent's job in a container of its own
                         here (Docker, or Apple's container tool on a Mac), gone when the job is; up to N at once.
                         --listen: the hub dials it (a hub it can't reach), on PORT; it gives a line to paste in the
                         hub, and everything it asks of the hub goes through the hub's channel to it
  binders list           every agent here: running or not, its process, how long up, its last log, its folder
  binders logs NAME [-f] what it's been doing (-f: follow)
  binders restart NAME   stop and start it (--all: every one)
  binders stop NAME      stop it until binders start (--all)
  binders start NAME     start it again (--all)
  binders remove NAME    stop it and forget it here (the agent stays on the hub)

  binders [--hub URL] [--workspace DIR]   run one in this terminal instead (BINDERS_TOKEN=…)`
