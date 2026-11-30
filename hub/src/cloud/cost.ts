import type { RunRecord } from './runs.ts'

// What cloud runs cost, estimated: each run's cores and memory for its minutes, at its cloud's list prices, which a
// hub admin can change for their own (a discount, another region). Not a bill: a cloud's own billing has the last word.
// A cloud that keeps something running between runs (a session pool's ready session) costs that too, by the hour.

/** A cloud's prices, in US dollars. */
export interface Rates {
  perCpuHour?: number
  perGiBHour?: number
  /** Each run's start, where a cloud charges one (a MicroVM's snapshot read). */
  perRunStart?: number
  /** What it costs an hour with nothing running (a session pool's ready node). */
  idlePerHour?: number
  /** Where the prices come from. */
  source?: string
}

/** Which prices a backend's runs are at. */
export type Pricing = 'azure-sessions' | 'azure-jobs' | 'azure-aci' | 'aws' | 'cloudflare' | 'host' | 'local' | 'fake'

/**
 * List prices, 2026-11-29. Azure Container Apps Consumption (Jobs), East US, from Azure's retail prices: $0.000024 a
 * vCPU-second and $0.000003 a GiB-second, active. Session pools of custom containers run on the Dedicated plan, on E16
 * nodes (16 vCPU, 128 GiB) at $0.057077 a vCPU-hour and $0.004978 a GiB-hour, about $1.55 an hour a node, and a pool
 * keeps one node for its ready session: its runs add nothing on that node. Azure Container Instances, Linux, East US:
 * $0.0405 a vCPU-hour and $0.00445 a GB-hour. AWS Lambda MicroVMs, us-east-1, x86: $0.0000326557 a
 * vCPU-second and $0.0000043235 a GB-second, and a snapshot read at each start ($0.0015467699 a GB). Cloudflare
 * Containers: $0.000020 a vCPU-second of active CPU (taken here as all of it) and $0.0000025 a GiB-second.
 */
export const listRates: Record<Pricing, Rates> = {
  'azure-sessions': { perCpuHour: 0, perGiBHour: 0, idlePerHour: 1.5504, source: 'Azure Container Apps Dedicated plan, East US (E16 node: 16 × $0.057077 + 128 × $0.004978 an hour), list price 2026-11-29' },
  'azure-jobs': { perCpuHour: 0.0864, perGiBHour: 0.0108, source: 'Azure Container Apps Consumption, East US, list price 2026-11-29' },
  'azure-aci': { perCpuHour: 0.0405, perGiBHour: 0.00445, source: 'Azure Container Instances, Linux, East US, list price 2026-11-29' },
  aws: { perCpuHour: 0.11756, perGiBHour: 0.015565, perRunStart: 0.0062, source: 'AWS Lambda MicroVMs, us-east-1, x86, list price 2026-11-29 (start: a 4 GB snapshot read)' },
  cloudflare: { perCpuHour: 0.072, perGiBHour: 0.009, source: 'Cloudflare Containers, list price 2026-11-29 (all of its CPU taken as active)' },
  host: { perCpuHour: 0, perGiBHour: 0, source: 'A machine of yours: nothing to the hub' },
  local: { perCpuHour: 0, perGiBHour: 0, source: 'This hub’s own machine' },
  fake: { perCpuHour: 0, perGiBHour: 0 },
}

/** The rates a run is at: its cloud's own, where an admin set them, else the list prices for its kind of backend. */
export function ratesFor(pricing: Pricing | undefined, own?: Rates): Rates {
  const list = (pricing && listRates[pricing]) || {}
  return { ...list, ...Object.fromEntries(Object.entries(own ?? {}).filter(([, v]) => v !== undefined)) }
}

const cents = (dollars: number) => Math.round(dollars * 10_000) / 10_000

/** A run's cost: its cores and memory for its minutes, and its start. */
/** Whether a run kept had a machine started for it: said, or for a run kept before that was, read from why it ended. */
export const hadMachine = (record: Partial<Pick<RunRecord, 'machine' | 'why'>>) => record.machine ?? !/didn’t start its machine/.test(record.why ?? '')

export function runCost(run: Pick<RunRecord, 'cpus' | 'memoryGb' | 'minutes'> & Partial<Pick<RunRecord, 'machine' | 'why'>>, rates: Rates): number {
  // A start the cloud refused started no machine, and costs nothing.
  if (!hadMachine(run)) return 0
  const hours = run.minutes / 60
  return cents(hours * ((rates.perCpuHour ?? 0) * run.cpus + (rates.perGiBHour ?? 0) * run.memoryGb) + (rates.perRunStart ?? 0))
}

/** What a cloud costs over `hours` with nothing running. */
export const idleCost = (rates: Rates, hours: number) => cents((rates.idlePerHour ?? 0) * hours)

/** Rates as an admin gave them: numbers from 0 to 100 a unit, or left to the list prices. */
export function ratesFrom(input: Record<string, unknown>): Rates {
  const out: Rates = {}
  for (const name of ['perCpuHour', 'perGiBHour', 'perRunStart', 'idlePerHour'] as const) {
    const value = input[name]
    if (value === undefined || value === null || value === '') continue
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error(`${name} is a price in dollars, from 0 to 100.`)
    out[name] = n
  }
  return out
}
