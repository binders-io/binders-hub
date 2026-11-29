import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import type { KV } from '../kv.ts'
import { Refused } from '../hub.ts'
import { log } from '../logger.ts'
import type { Sealer } from '../secrets.ts'
import { relayKeyHeader } from '../../../shared/relay.ts'
import type { Relays } from '../cloud/relay.ts'

// Machines of yours the hub dials (binders host --listen, runner/src/listen.ts): for a hub they can't reach, as a hub
// on a private network is to a machine outside it. The machine's pairing line says where it listens and the key its
// relay's channel opens with; the hub keeps that (the key sealed) and keeps a channel open to it, trying each address in
// turn, for as long as it's kept. Everything the machine asks of the hub, its link to the brain first, comes back
// through that channel, so the machine then links, joins and hosts runs as a machine that reaches the hub does.

export interface DialedMachine {
  id: string
  name: string
  addresses: string[]
  port: number
  addedBy: string
  addedAt: string
}

export interface DialedView extends DialedMachine {
  /** Whether the hub's channel to it is open now. */
  open: boolean
}

const listKey = 'brain-dialed'
const keyKey = (id: string) => `brain-dialed-key:${id}`

/** A machine's pairing line, read and checked: or why not. */
export function pairingFrom(line: string): { name: string; addresses: string[]; port: number; key: string } {
  const text = line.trim().replace(/^binders-host:/, '')
  let read: { v?: unknown; name?: unknown; addresses?: unknown; port?: unknown; key?: unknown }
  try {
    read = JSON.parse(Buffer.from(text, 'base64url').toString('utf8')) as typeof read
  } catch {
    throw new Refused('That isn’t the line binders host --listen gave you: paste all of it.')
  }
  const port = Number(read.port)
  const addresses = Array.isArray(read.addresses) ? read.addresses.filter((a): a is string => typeof a === 'string' && (isIP(a) > 0 || /^[a-z0-9.-]{1,253}$/i.test(a))).slice(0, 16) : []
  if (read.v !== 1 || typeof read.key !== 'string' || read.key.length < 32 || !Number.isInteger(port) || port < 1 || port > 65535 || !addresses.length) {
    throw new Refused('That line isn’t whole: paste the one binders host --listen gave you, all of it.')
  }
  const name = typeof read.name === 'string' && read.name.trim() ? read.name.trim().slice(0, 80) : addresses[0]!
  return { name, addresses, port, key: read.key }
}

/** An address as a URL's host has it. */
const hostOf = (address: string) => (isIP(address) === 6 ? `[${address}]` : address)

export class DialedMachines {
  private kv: KV
  private sealer: Sealer
  private relays: Relays
  private list: DialedMachine[] = []

  constructor(options: { kv: KV; sealer: Sealer; relays: Relays }) {
    this.kv = options.kv
    this.sealer = options.sealer
    this.relays = options.relays
  }

  /** The machines kept, each dialed again. */
  async load() {
    const kept = await this.kv.get(listKey).catch(() => null)
    this.list = kept ? (JSON.parse(kept) as DialedMachine[]) : []
    for (const machine of this.list) await this.dial(machine)
    return this
  }

  private channelId(id: string) {
    return `dial:${id}`
  }

  /** The hub's channel to a machine, kept open, each try at the next of its addresses. */
  private async dial(machine: DialedMachine) {
    const sealed = await this.kv.get(keyKey(machine.id)).catch(() => null)
    if (!sealed) return log.warn({ machine: machine.name }, 'A machine the hub dials has no key kept: add it again')
    const key = this.sealer.open(sealed)
    let next = 0
    this.relays.keep(this.channelId(machine.id), async () => {
      const address = machine.addresses[next++ % machine.addresses.length]!
      return { kind: 'ws', url: `ws://${hostOf(address)}:${machine.port}/relay`, headers: { [relayKeyHeader]: key } }
    })
  }

  views(): DialedView[] {
    return this.list.map((m) => ({ ...m, open: this.relays.open(this.channelId(m.id)) }))
  }

  /** A machine's pairing line, kept and dialed; one at the same place again takes the place of the one before. */
  async add(by: string, line: string): Promise<DialedView> {
    const pairing = pairingFrom(line)
    const id = createHash('sha256').update(`${pairing.addresses.join(',')}:${pairing.port}`).digest('hex').slice(0, 12)
    if (this.list.some((m) => m.id === id)) await this.remove(id)
    const machine: DialedMachine = { id, name: pairing.name, addresses: pairing.addresses, port: pairing.port, addedBy: by, addedAt: new Date().toISOString() }
    await this.kv.set(keyKey(id), this.sealer.seal(pairing.key))
    this.list = [...this.list, machine]
    await this.kv.set(listKey, JSON.stringify(this.list))
    await this.dial(machine)
    log.info({ machine: machine.name, addresses: machine.addresses, port: machine.port }, 'The hub dials a machine of yours')
    return { ...machine, open: false }
  }

  async remove(id: string) {
    this.relays.drop(this.channelId(id))
    this.list = this.list.filter((m) => m.id !== id)
    await this.kv.set(listKey, JSON.stringify(this.list))
    await this.kv.del(keyKey(id))
  }
}
