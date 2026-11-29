import type { BrainMachines, MachineView } from '../brain/machines.ts'
import { cloudSizes } from '../../../shared/work.ts'
import type { Backends, RunBackend, RunLaunch } from './runs.ts'

// A host of yours as a backend for cloud runs: one of the hub's machines whose daemon hosts runs (binders host). Each
// run is a container there, started and stopped through the machine's link to the hub, as its models are reached.

export class HostBackend implements RunBackend {
  readonly kind = 'host' as const
  readonly pricing = 'host' as const
  private machines: BrainMachines
  private machineId: string
  private allowed: (binder: string, machine: MachineView) => boolean

  constructor(machines: BrainMachines, machineId: string, allowed: (binder: string, machine: MachineView) => boolean) {
    this.machines = machines
    this.machineId = machineId
    this.allowed = allowed
  }

  get id() {
    return `host:${this.machineId}`
  }

  get label() {
    return `${this.machines.name(this.machineId)} (your machine)`
  }

  private machine() {
    return this.machines.get(this.machineId)
  }

  /** Linked, hosting, and with room for one more. */
  ready() {
    const machine = this.machine()
    return !!machine?.online && !!machine.hosting && this.machines.runsOf(this.machineId) < machine.hosting.most
  }

  /** The Binders whose agents it runs: those a hub admin named, or its adder's own. */
  allows(binder: string) {
    const machine = this.machine()
    return !!machine && this.allowed(binder, machine)
  }

  async start(launch: RunLaunch) {
    const machine = this.machine()
    if (!machine?.hosting) throw new Error(`${this.label} doesn’t host cloud runs now.`)
    const size = cloudSizes[launch.size]
    await this.machines.startRun(this.machineId, { id: launch.id, image: launch.image, cpus: Math.min(size.cpus, machine.hosting.cpus), memoryGb: Math.min(size.memoryGb, machine.hosting.memoryGb), env: launch.env, cache: launch.binder })
    return { ref: launch.id }
  }

  stop(ref: string) {
    return this.machines.stopRun(this.machineId, ref)
  }

  async alive(ref: string) {
    return this.machines.runAlive(this.machineId, ref)
  }
}

/** The hub's backends kept in step with its machines: one for each that hosts runs, none for one that stopped or went. */
export function syncHosts(backends: Backends, machines: BrainMachines, allowed: (binder: string, machine: MachineView) => boolean) {
  const hosting = new Set(machines.list().filter((m) => m.hosting).map((m) => `host:${m.id}`))
  for (const view of backends.list()) if (view.kind === 'host' && !hosting.has(view.id)) backends.remove(view.id)
  for (const machine of machines.list()) if (machine.hosting && !backends.get(`host:${machine.id}`)) backends.add(new HostBackend(machines, machine.id, allowed))
}
