import { createServer, type Server } from 'node:http'
import { networkInterfaces } from 'node:os'
import { MachineRelay } from './relay.ts'
import { runCommand, type Engine, type Run } from './hosting.ts'

// A machine of yours the hub dials (binders host --listen): for a hub this machine can't reach, as a hub on a private
// network is to a machine outside it. The relay's channel is served on a port here, which only the hub opens (with the
// key the pairing line gave it), and everything this machine would ask of the hub (its link, its updates, its runs'
// containers) calls a proxy here instead, which carries it to the hub through that channel (shared/relay.ts).

export interface Listening {
  /** The hub as this machine calls it: the relay's proxy, on its loopback. */
  hub: string
  /** The hub as its runs' containers call it, and whether Docker is to name this machine to them. */
  containers?: { url: string; gateway?: boolean }
  relay: MachineRelay
  close(): void
}

/** Where a container engine's containers reach this machine, for those it runs here. */
async function containerWay(engine: Engine | undefined, run: Run): Promise<{ bind?: string; url: (port: number) => string; gateway?: boolean } | undefined> {
  if (engine === 'docker') {
    // Docker Desktop (a Mac) names this machine to its containers itself, its loopback included.
    if (process.platform === 'darwin') return { url: (port) => `http://host.docker.internal:${port}` }
    // Docker on Linux reaches it at its bridge's gateway, which it names when asked (--add-host …:host-gateway).
    const got = await run('docker', ['network', 'inspect', 'bridge', '--format', '{{range .IPAM.Config}}{{.Gateway}} {{end}}']).catch(() => ({ code: 1, out: '' }))
    const gateway = got.code === 0 ? got.out.trim().split(/\s+/).find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) : undefined
    return gateway ? { bind: gateway, url: (port) => `http://host.docker.internal:${port}`, gateway: true } : undefined
  }
  if (engine === 'container') {
    // Apple's container tool: its VMs reach this Mac at the address it has on their network (vmnet's bridge).
    const bridge = Object.entries(networkInterfaces()).filter(([name]) => name.startsWith('bridge')).flatMap(([, list]) => list ?? []).find((a) => a.family === 'IPv4' && !a.internal)
    return bridge ? { bind: bridge.address, url: (port) => `http://${bridge.address}:${port}` } : undefined
  }
  return undefined
}

/** The relay's channel served on `port` (every address, or those given), and its proxy for this machine and its runs. */
export async function listenForHub(options: { port: number; on?: string[]; key: string; engine?: Engine; run?: Run; log: (line: string) => void }): Promise<Listening> {
  const relay = new MachineRelay({ key: options.key, waitMs: 120_000 })
  const hub = await relay.listen('127.0.0.1', 0)
  const proxyPort = Number(new URL(hub).port)
  const servers: Server[] = []
  for (const address of options.on?.length ? options.on : ['0.0.0.0']) {
    const server = createServer((request, response) => {
      if (relay.exchange(request, response)) return
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('This is a Binders machine: only its hub comes in here.')
    })
    server.on('upgrade', (request, socket, head) => {
      if (!relay.upgrade(request, socket, head)) socket.destroy()
    })
    await new Promise<void>((done, fail) => {
      server.once('error', fail)
      server.listen(options.port, address, () => done())
    })
    servers.push(server)
  }
  let containers: Listening['containers']
  const way = await containerWay(options.engine, options.run ?? runCommand)
  if (way) {
    if (way.bind) await relay.listen(way.bind, proxyPort).catch((error: Error) => options.log(`Its runs won’t reach the hub: the relay couldn’t listen at ${way.bind} (${error.message}).`))
    containers = { url: way.url(proxyPort), ...(way.gateway ? { gateway: true } : {}) }
  } else if (options.engine) options.log('Its runs won’t reach the hub: no address of this machine was found that its containers reach.')
  options.log(`Waiting for the hub on port ${options.port}${options.on?.length ? ` (${options.on.join(', ')})` : ''}: it dials this machine.`)
  return { hub, ...(containers ? { containers } : {}), relay, close: () => { relay.close(); for (const s of servers) s.close() } }
}

/** This machine's addresses the hub may dial it at: those given, else every one that isn't its loopback or link-local. */
export function dialableAddresses(on?: string[]): string[] {
  if (on?.length) return on
  return Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => !a.internal && !(a.family === 'IPv6' && /^fe80:/i.test(a.address))).map((a) => a.address)
}

/** The line to paste in the hub for it to dial this machine: its name, where, and the key the channel opens with. */
export function pairingLine(pairing: { name: string; port: number; addresses: string[]; key: string }) {
  return `binders-host:${Buffer.from(JSON.stringify({ v: 1, ...pairing })).toString('base64url')}`
}
