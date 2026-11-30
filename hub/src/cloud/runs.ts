import { randomBytes, randomUUID } from 'node:crypto'
import type { Auth } from '../auth.ts'
import type { Hub } from '../hub.ts'
import type { KV } from '../kv.ts'
import { log } from '../logger.ts'
import { mayMakeWork } from '../mcp.ts'
import type { RelayChannel, Relays } from './relay.ts'
import type { Pricing } from './cost.ts'
import { jobKey, nextJob, type Found } from '../work/jobs.ts'
import type { Entry } from '../../../shared/state.ts'
import { cloudLongest, cloudMost, cloudSizes, defaultRunner, type Agent, type CloudSize, type RunView } from '../../../shared/work.ts'

// Cloud runs (docs/DESIGN.md): an agent's work on machines that exist only while they work. For each agent set to work
// in the cloud, the hub picks its next job as a runner would be given it (nextJob), starts a machine for that job alone
// on one of its backends, with a token that reaches that job and nothing else (auth.issueRunToken, RunScope in
// mcp.ts), and ends the run when the machine does, or when its time is up. The machine boots the Binders runner in its
// one-job mode (`binders-runner boot`), which asks the hub for what to clone and takes the job as any runner does.

/** What a backend is asked to start: one machine, for one job, booting the runner with these and nothing else secret. */
export interface RunLaunch {
  id: string
  agent: { id: string; name: string }
  binder: string
  /** BINDERS_RELAY_KEY, for a machine the hub reaches: it serves the relay's channel with it (shared/relay.ts). */
  env: { BINDERS_URL: string; BINDERS_TOKEN: string; BINDERS_RUN: string; BINDERS_RELAY_KEY?: string }
  size: CloudSize
  /** It's stopped after this long, whatever it's doing. */
  minutes: number
  /** The machine image the runner is in, for a backend that starts one (binders-machine). */
  image: string
}

/** Somewhere machines are started: this hub's own machine, a host of yours, or a cloud's microVMs. */
export interface RunBackend {
  /** Unique on the hub: `local`, `host:<machine>`, `azure:<name>`… */
  id: string
  kind: 'local' | 'host' | 'azure' | 'aws' | 'cloudflare' | 'fake'
  /** What people call it: "Studio (your machine)", "Azure, East US 2". */
  label: string
  /** Whether it takes a run now: a host that's linked, a cloud whose settings are whole. */
  ready(): boolean
  start(launch: RunLaunch): Promise<{ ref: string }>
  stop(ref: string): Promise<void>
  /** Whether its machine is still there: false once it has ended, undefined when the backend can't tell right now. */
  alive(ref: string): Promise<boolean | undefined>
  /** Whether a Binder's agents may run on it: a host of yours runs only the Binders it's lent to. Every Binder, unsaid. */
  allows?(binder: string): boolean
  /**
   * Who reaches whom: its machines reach the hub at its address (`machine`, unsaid), or the hub reaches them, and what
   * they ask of the hub comes back through the relay (`hub`), for a hub they can't reach.
   */
  reach?: 'machine' | 'hub'
  /** Where its machines reach the hub, when that isn't the hub's own address: its private one, for a network of its own. */
  hubUrl?: string
  /** The way to a run's machine for the relay's channel, when the hub reaches it. */
  channel?(ref: string, key: string): Promise<RelayChannel>
  /** What a run of a size gets here, for its cost: the size's own (cloudSizes), unless the cloud gives its own. */
  resources?(size: CloudSize): { cpus: number; memoryGb: number }
  /** Which list prices its runs are at (cost.ts). */
  pricing?: Pricing
  /** Its machines are removed (stop) when their run ends, however it ended: a container group left would be kept. */
  cleanup?: boolean
}

/** A run as it's kept once it's over: for what ran, how long, how it ended, and what it cost. */
export interface RunRecord {
  id: string
  binder: string
  agent: string
  agentName?: string
  job: string
  title?: string
  backend: string
  kind: RunBackend['kind']
  pricing?: Pricing
  size: CloudSize
  cpus: number
  memoryGb: number
  startedAt: string
  bootedAt?: string
  endedAt: string
  /** Its job done, its machine failing or ending before it, or stopped by the hub (its time up, or never booted). */
  outcome: 'done' | 'failed' | 'stopped'
  why?: string
  minutes: number
  /** Whether its cloud started a machine for it: one whose start was refused cost nothing. Unknown for runs before this. */
  machine?: boolean
}


/** The cores and memory a run of a size gets on a backend. */
export const resourcesOf = (backend: RunBackend | undefined, size: CloudSize) => backend?.resources?.(size) ?? { cpus: cloudSizes[size].cpus, memoryGb: cloudSizes[size].memoryGb }
/** The month a time falls in, as history is kept by. */
export const monthOf = (at: string | number) => new Date(at).toISOString().slice(0, 7)
/** How many machines in a row may fail to start before a backend is left alone, and for how long. */
const refusalsBeforePause = 3
const pauseMs = 15 * 60_000
const historyKey = (binder: string, month: string) => `cloud-run-history:${binder}:${month}`

/** A Binder's runs kept from `from` to `to` (months, yyyy-mm), oldest first. */
export async function readHistory(kv: KV, binder: string, from: string, to: string): Promise<RunRecord[]> {
  const out: RunRecord[] = []
  for (let at = new Date(`${from}-01T00:00:00Z`); monthOf(at.getTime()) <= to && out.length < 50_000; at.setUTCMonth(at.getUTCMonth() + 1)) {
    const kept = await kv.get(historyKey(binder, monthOf(at.getTime()))).catch(() => null)
    if (kept) out.push(...(JSON.parse(kept) as RunRecord[]))
  }
  return out
}
/** The most runs a month keeps, and how long it's kept (13 months). */
const historyMost = 5_000
const historyDays = 400

/** Where a cloud agent's machines may run, as people see it (GET /api/cloud). */
export interface BackendView {
  id: string
  kind: RunBackend['kind']
  label: string
  ready: boolean
}

/** The backends this hub can start machines on, for every Binder: added as hosts link and as clouds are set up. */
export class Backends {
  private kept = new Map<string, RunBackend>()
  /** Which kinds are tried first for an agent that names none: a machine of yours before a cloud, this hub's own last. */
  private static order: RunBackend['kind'][] = ['host', 'azure', 'aws', 'cloudflare', 'fake', 'local']

  add(backend: RunBackend) {
    this.kept.set(backend.id, backend)
  }

  remove(id: string) {
    this.kept.delete(id)
  }

  get(id: string) {
    return this.kept.get(id)
  }

  /** Every backend, or a Binder's: those its agents may run on. */
  list(binder?: string): BackendView[] {
    return [...this.kept.values()].filter((b) => !binder || (b.allows?.(binder) ?? true)).map((b) => ({ id: b.id, kind: b.kind, label: b.label, ready: b.ready() }))
  }

  /**
   * The backend for a Binder's agent's next run: the one it names, when that takes runs now; any that does, when it
   * names none. Only those the Binder may use.
   */
  pick(id?: string, binder?: string): RunBackend | undefined {
    const usable = (b: RunBackend) => !binder || (b.allows?.(binder) ?? true)
    if (id) {
      const named = this.kept.get(id)
      return named?.ready() && usable(named) ? named : undefined
    }
    const ready = [...this.kept.values()].filter((b) => b.ready() && usable(b))
    return ready.sort((a, b) => Backends.order.indexOf(a.kind) - Backends.order.indexOf(b.kind))[0]
  }
}

/** One machine for one job, as the hub keeps it (in the Binder's own store, so a hub that restarts goes on watching it). */
export interface Run {
  id: string
  agentId: string
  /** Its job's key (jobKey): a card's id, or debrief:<id>, challenge:<id>, replies:<id>, brief:<id>. */
  job: string
  title?: string
  backend: string
  /** The backend's own name for the machine, once it started one. */
  ref?: string
  size: CloudSize
  state: RunView['state']
  since: string
  /** When it's stopped, whatever it's doing. */
  until: string
  /** The relay's key, when the hub reaches its machine: the channel's opened with it. Never shown. */
  relay?: string
  /** When its machine booted and asked for its job. */
  bootedAt?: string
  /** Its agent's name, as it was when it started. */
  agentName?: string
}

/** How long a machine has to boot and ask for its job before it's taken for one that won't. */
const bootMinutes = 10
/** A job whose run ended without doing it waits this long before another machine is started for it: 2, 10, then 30 minutes. */
const holdOff = [2, 10, 30].map((m) => m * 60_000)
const runsKey = 'cloud-runs'

const titleOf = (found: Found) => ('chat' in found ? `A chat` : 'debrief' in found ? `Debrief of ${found.debrief.title}` : 'challenge' in found ? `Challenge of ${found.challenge.title}` : 'replies' in found ? `Replies on ${found.replies.title}` : 'brief' in found ? `Brief of ${found.brief.repo}` : 'ship' in found ? `Shipping ${found.ship.title}` : found.card.title)

/** Whether an agent works in the cloud: set to, and not revoked. Its own runner, if it has one too, takes work beside. */
export const worksInCloud = (agent: Agent) => !agent.revoked && !!agent.cloud?.on

export interface CloudRunsOptions {
  hub: Hub
  kv: KV
  auth: Auth
  /** The Binder it starts machines for. */
  space: string
  backends: Backends
  /** The hub's address as a machine reaches it. */
  hubUrl: string
  /** The channels the hub keeps to machines it reaches (a backend whose reach is `hub`). */
  relays?: Relays
  /** Where runs are kept once they're over: the hub's own store, so its admins see every Binder's (the Binder's, unsaid). */
  historyKv?: KV
  /** The machine image a backend starts, with the runner in it. */
  image?: string
  /** Cards an agent was just turned away from (actions.barred). */
  barred?: (agentId: string) => string[]
  /** Puts a card a run left working back on the board, saying why (actions.release, as the hub). */
  release: (agentId: string, cardId: string, why: string) => Promise<void>
  everyMs?: number
  now?: () => number
}

export const defaultImage = 'ghcr.io/binders-io/binders-machine:latest'

/** A Binder's cloud runs: started as jobs come, watched while they run, ended with their machines. */
export class CloudRuns {
  private o: CloudRunsOptions
  private runs = new Map<string, Run>()
  /** Jobs held off after a run that didn't do them, by job key: how many times, and until when. */
  private tries = new Map<string, { count: number; until: number }>()
  /**
   * Backends whose machines didn't start, in a row: after three, none is asked for another for 15 minutes, so a cloud
   * that refuses every start (a setting it won't take, a quota) isn't asked for one for every job in reach.
   */
  private refused = new Map<string, { count: number; until: number; why: string }>()

  /** The backends not being asked for machines for now, until when, and why. */
  paused(): { backend: string; until: string; why: string }[] {
    const now = this.now()
    return [...this.refused].filter(([, r]) => r.until > now).map(([backend, r]) => ({ backend, until: new Date(r.until).toISOString(), why: r.why }))
  }
  /** The agents whose runs were last shown, so one with none left is shown with none. */
  private shown = new Set<string>()
  private timer?: NodeJS.Timeout
  private soon?: NodeJS.Timeout
  private going?: Promise<void>
  private again = false
  private stopped = false

  constructor(options: CloudRunsOptions) {
    this.o = options
  }

  private now() {
    return this.o.now?.() ?? Date.now()
  }

  async start() {
    const kept = await this.o.kv.get(runsKey).catch(() => null)
    if (kept) {
      try {
        for (const run of JSON.parse(kept) as Run[]) this.runs.set(run.id, run)
      } catch {
        // A store that doesn't read is no runs: their machines end with their tokens' time.
      }
    }
    this.o.hub.on('entries', this.follow)
    this.timer = setInterval(() => void this.tick(), this.o.everyMs ?? 5_000)
    this.timer.unref?.()
    this.publish()
    await this.tick()
  }

  /** Stops watching: the machines carry on, and the hub that starts next watches them (they're in the Binder's store). */
  async stop() {
    this.stopped = true
    this.o.hub.off('entries', this.follow)
    clearInterval(this.timer)
    clearTimeout(this.soon)
    await this.going?.catch(() => undefined)
    await this.save()
  }

  /** Something that may make work happened (a card made ready, a person's answer, an agent set to the cloud): a look soon. */
  private follow = (entries: Entry[]) => {
    if (!entries.some((e) => mayMakeWork(e.change) || e.change.type === 'agent.put')) return
    clearTimeout(this.soon)
    this.soon = setTimeout(() => void this.tick(), 500)
    this.soon.unref?.()
  }

  /** One look at a time: one asked for while another goes runs once it's done. */
  async tick(): Promise<void> {
    if (this.stopped) return
    if (this.going) {
      this.again = true
      return this.going
    }
    this.going = (async () => {
      do {
        this.again = false
        try {
          await this.round()
        } catch (err) {
          log.warn({ space: this.o.space, why: err instanceof Error ? err.message : String(err) }, 'A look at cloud runs failed')
        }
      } while (this.again && !this.stopped)
    })().finally(() => { this.going = undefined })
    return this.going
  }

  private async round() {
    for (const run of [...this.runs.values()]) await this.check(run)
    for (const agent of this.o.hub.state.agents) if (worksInCloud(agent)) await this.fill(agent)
    this.publish()
  }

  /** An agent's machines, up to how many it may have: a job each, as nextJob would hand them to a runner. */
  private async fill(agent: Agent) {
    const settings = agent.cloud!
    const most = Math.min(cloudMost, Math.max(1, settings.most ?? 2))
    const mine = () => [...this.runs.values()].filter((r) => r.agentId === agent.id)
    while (mine().length < most && !this.stopped) {
      const now = this.now()
      const held = [...this.tries].filter(([, t]) => t.until > now).map(([key]) => key)
      // Everything a runner takes, but shipping a tree again: the hub ships trees itself.
      const found = nextJob(this.o.hub.state, agent, { chats: true, debriefs: true, challenges: true, replies: true, briefs: true, ships: false, cards: true, busy: [...mine().map((r) => r.job), ...held] }, this.o.barred?.(agent.id) ?? [])
      if (!found) return
      const backend = this.o.backends.pick(settings.backend, this.o.space)
      if (!backend) return
      if ((this.refused.get(backend.id)?.until ?? 0) > now) return
      // A machine that didn't start: no other is asked for this round.
      if (!(await this.launch(agent, found, backend))) return
    }
  }

  /** A machine started for an agent's job; false when its cloud didn't start one. */
  private async launch(agent: Agent, found: Found, backend: RunBackend): Promise<boolean> {
    const now = this.now()
    const settings = agent.cloud!
    const minutes = Math.min(cloudLongest, Math.max(5, settings.minutes ?? (agent.runner?.timeoutMinutes ?? defaultRunner.timeoutMinutes) + 10))
    const run: Run = { id: `run-${randomUUID().slice(0, 8)}`, agentId: agent.id, agentName: agent.name, job: jobKey(found), title: titleOf(found).slice(0, 200), backend: backend.id, size: settings.size ?? 'medium', state: 'launching', since: new Date(now).toISOString(), until: new Date(now + minutes * 60_000).toISOString() }
    this.runs.set(run.id, run)
    this.publish()
    const token = await this.o.auth.issueRunToken(agent.id, this.o.space, run.id, run.job, minutes * 60)
    try {
      // A machine the hub reaches serves the relay's channel with a key of its run's own, and the hub opens it once
      // the machine has its start.
      const relayed = backend.reach === 'hub'
      if (relayed && (!backend.channel || !this.o.relays)) throw new Error('the hub can’t relay for its machines here')
      if (relayed) run.relay = randomBytes(24).toString('base64url')
      const env = { BINDERS_URL: backend.hubUrl ?? this.o.hubUrl, BINDERS_TOKEN: token, BINDERS_RUN: run.id, ...(run.relay ? { BINDERS_RELAY_KEY: run.relay } : {}) }
      const started = await backend.start({ id: run.id, agent: { id: agent.id, name: agent.name }, binder: this.o.space, env, size: run.size, minutes, image: this.o.image ?? defaultImage })
      // Ended already, while it started (a machine quicker than its own start's answer): nothing more to keep.
      if (!this.runs.has(run.id)) return true
      run.ref = started.ref
      this.refused.delete(backend.id)
      this.relay(run, backend)
      if (run.state === 'launching') run.state = 'booting'
      log.info({ space: this.o.space, run: run.id, agent: agent.name, job: run.job, backend: backend.id }, 'A cloud run started')
    } catch (err) {
      const why = `${backend.label} didn’t start its machine: ${err instanceof Error ? err.message : String(err)}`
      const refused = this.refused.get(backend.id) ?? { count: 0, until: 0, why }
      refused.count += 1
      refused.why = why
      if (refused.count >= refusalsBeforePause) {
        refused.until = this.now() + pauseMs
        refused.count = 0
        log.warn({ space: this.o.space, backend: backend.id, why }, 'A cloud’s machines didn’t start three times in a row: none is asked for, for 15 minutes')
      }
      this.refused.set(backend.id, refused)
      await this.end(run, why, true)
      await this.save()
      return false
    }
    await this.save()
    return true
  }

  /** The relay's channel to a run's machine, kept open while it runs, for a backend that has the hub reach its machines. */
  private relay(run: Run, backend: RunBackend) {
    const { relay: key, ref } = run
    if (!key || !ref || !backend.channel || !this.o.relays || this.o.relays.has(run.id)) return
    this.o.relays.keep(run.id, () => backend.channel!(ref, key))
  }

  /** A run as its machine and its time stand: ended when its machine did, stopped when its time is up or it never booted. */
  private async check(run: Run) {
    if (!this.runs.has(run.id)) return
    const now = this.now()
    const backend = this.o.backends.get(run.backend)
    if (!backend) return this.end(run, 'its backend isn’t on this hub any more', true)
    const stop = async (why: string) => {
      if (run.ref) await backend.stop(run.ref).catch((err: Error) => log.warn({ run: run.id, why: err.message }, 'A cloud run’s machine didn’t stop'))
      await this.end(run, why, true, true)
    }
    if (Date.parse(run.until) <= now) return stop('its time ran out')
    if (run.state === 'booting' && now - Date.parse(run.since) > bootMinutes * 60_000) return stop(`its machine didn’t start within ${bootMinutes} minutes`)
    if (!run.ref) return
    // A hub that restarted opens its channels again.
    this.relay(run, backend)
    const alive = await backend.alive(run.ref).catch(() => undefined)
    if (alive === false) await this.end(run, run.state === 'running' ? undefined : 'its machine ended before it asked for its job', run.state !== 'running')
  }

  /**
   * A run over: its token ends, a card its machine left working goes back on the board, and a job it didn't do waits a
   * while before another machine is started for it, so one that can't start doesn't start machine after machine.
   */
  private async end(run: Run, why?: string, failed = false, stopped = false) {
    if (!this.runs.delete(run.id)) return
    this.o.relays?.drop(run.id)
    const backend = this.o.backends.get(run.backend)
    if (run.ref && backend?.cleanup && !stopped) void backend.stop(run.ref).catch((err: Error) => log.warn({ run: run.id, why: err.message }, 'A cloud run’s machine wasn’t removed'))
    await this.keep(run, stopped ? 'stopped' : failed ? 'failed' : 'done', why)
    await this.o.auth.revokeRun(run.id).catch(() => undefined)
    const card = this.o.hub.state.cards.find((c) => c.id === run.job)
    const leftWorking = !!card && card.stage === 'working' && card.agentId === run.agentId
    // A card left half done is a job not done, however its machine ended.
    if (failed || leftWorking) {
      const tried = this.tries.get(run.job) ?? { count: 0, until: 0 }
      tried.count += 1
      tried.until = this.now() + holdOff[Math.min(holdOff.length, tried.count) - 1]!
      this.tries.set(run.job, tried)
    } else {
      this.tries.delete(run.job)
    }
    if (card && leftWorking) {
      await this.o.release(run.agentId, card.id, `Its cloud run ended before its work did${why ? ` (${why})` : ''}, so it’s back on the board.`).catch((err: Error) => log.warn({ run: run.id, why: err.message }, 'A card a cloud run left working wasn’t put back'))
    }
    log.info({ space: this.o.space, run: run.id, job: run.job, why: why ?? 'its machine ended' }, 'A cloud run ended')
    this.publish()
    await this.save()
  }

  private async save() {
    await this.o.kv.set(runsKey, JSON.stringify([...this.runs.values()])).catch(() => undefined)
  }

  /** A run kept once it's over, in its month's history: what ran, where, how long, how it ended. */
  private async keep(run: Run, outcome: RunRecord['outcome'], why?: string) {
    const endedAt = new Date(this.now()).toISOString()
    const backend = this.o.backends.get(run.backend)
    const record: RunRecord = {
      id: run.id, binder: this.o.space, agent: run.agentId, ...(run.agentName ? { agentName: run.agentName } : {}), job: run.job, ...(run.title ? { title: run.title } : {}),
      backend: run.backend, kind: backend?.kind ?? (run.backend.split(':')[0] as RunBackend['kind']), ...(backend?.pricing ? { pricing: backend.pricing } : {}), size: run.size, ...resourcesOf(backend, run.size),
      startedAt: run.since, ...(run.bootedAt ? { bootedAt: run.bootedAt } : {}), endedAt, outcome, ...(why ? { why: why.slice(0, 300) } : {}),
      minutes: Math.max(0, Math.round(((Date.parse(endedAt) - Date.parse(run.since)) / 60_000) * 100) / 100),
      machine: !!run.ref,
    }
    const kv = this.o.historyKv ?? this.o.kv
    const key = historyKey(this.o.space, monthOf(endedAt))
    try {
      const kept = JSON.parse((await kv.get(key)) ?? '[]') as RunRecord[]
      await kv.set(key, JSON.stringify([...kept, record].slice(-historyMost)), historyDays * 86_400)
    } catch (error) {
      log.warn({ run: run.id, why: (error as Error).message }, 'A cloud run’s record wasn’t kept')
    }
  }

  /** This Binder's runs kept from `from` to `to` (months, yyyy-mm), oldest first. */
  history(from: string, to: string): Promise<RunRecord[]> {
    return readHistory(this.o.historyKv ?? this.o.kv, this.o.space, from, to)
  }

  /** Each agent's runs, live with its presence. */
  private publish() {
    const by = new Map<string, RunView[]>()
    for (const run of this.runs.values()) by.set(run.agentId, [...(by.get(run.agentId) ?? []), { id: run.id, job: run.job, title: run.title, state: run.state, backend: run.backend, size: run.size, since: run.since }])
    for (const id of new Set([...this.shown, ...by.keys()])) this.o.hub.setRuns(id, by.get(id) ?? [])
    this.shown = new Set(by.keys())
  }

  // What its machines ask --------------------------------------------------------------------------------------------

  /** A run that's still on, for its machine's token. */
  run(id: string): Run | undefined {
    return this.runs.get(id)
  }

  /** Its machine booted and asked for its job. */
  booted(id: string) {
    const run = this.runs.get(id)
    if (!run || run.state === 'running') return
    run.state = 'running'
    run.bootedAt = new Date(this.now()).toISOString()
    this.publish()
    void this.save()
  }

  /** Its machine says it's done: with its job done, or not (`failed`), and why. */
  async finished(id: string, failed: boolean, why?: string) {
    const run = this.runs.get(id)
    if (!run) return
    run.state = 'ending'
    this.publish()
    await this.end(run, why, failed)
    // Its place may be taken by the next job at once.
    void this.tick()
  }

  /** Every run now, for the hub's own page. */
  list(): Run[] {
    return [...this.runs.values()]
  }

  /**
   * An agent's conversation on a card, as a run that left the card unfinished kept it (Claude Code's transcript), for
   * the next run on it to carry on in, on whatever machine it gets. Kept a month, in the Binder's own store.
   */
  async keepSession(agentId: string, cardId: string, kept: { session: string; transcript: string }) {
    await this.o.kv.set(`cloud-session:${agentId}:${cardId}`, JSON.stringify(kept), 30 * 86_400)
  }

  async sessionOf(agentId: string, cardId: string): Promise<{ session: string; transcript: string } | undefined> {
    const kept = await this.o.kv.get(`cloud-session:${agentId}:${cardId}`).catch(() => null)
    return kept ? (JSON.parse(kept) as { session: string; transcript: string }) : undefined
  }
}
