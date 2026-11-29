import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { Auth } from '../src/auth.ts'
import { BrainMachines } from '../src/brain/machines.ts'
import { Backends } from '../src/cloud/runs.ts'
import { syncHosts } from '../src/cloud/host.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Sealer } from '../src/secrets.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Hub } from '../src/hub.ts'
import { Actions } from '../src/actions.ts'
import { Webhooks } from '../src/webhooks.ts'
import { buildServer } from '../src/server.ts'
import { serve } from '../../runner/src/brain.ts'
import { containerName, runArgs, roomHere, engineHere, runtimeHere } from '../../runner/src/hosting.ts'
import { oneSpace, until } from './helpers.ts'

// A host of yours for cloud runs (binders host): the daemon one of the hub's machines runs starts each run in a container
// of its own, as the hub asks over the machine's link, and says when it's gone.

describe('a host of yours', () => {
  it('starts a run’s container when the hub asks, with its variables in a file, and says when it’s gone', { timeout: 30_000 }, async () => {
    const kv = new MemoryKV()
    const sealer = new Sealer('test-secret')
    const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, {})
    const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
    const machines = await new BrainMachines(kv).load()
    const hub = new Hub(new MemoryLog())
    await hub.start([{ type: 'binder.put', binder: { id: 'acme', name: 'Acme' } }])
    const actions = new Actions(hub, github)
    const app = await buildServer(oneSpace(kv, { hub, actions, github, webhooks: new Webhooks(hub, actions) }), { auth, machines }, { publicUrl: 'http://hub.test' })
    await app.listen({ port: 0, host: '127.0.0.1' })
    const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
    const { machine, token } = await machines.add('boss', 'Studio')
    // The engine standing in: each "container" a process that waits to be stopped; what it was started with is kept.
    const started: { args: string[]; env: string }[] = []
    const children = new Map<string, ReturnType<typeof spawn>>()
    const standIn = ((_engine: string, args: string[]) => {
      const envFile = args[args.indexOf('--env-file') + 1]!
      started.push({ args, env: readFileSync(envFile, 'utf8') })
      const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'])
      children.set(args[args.indexOf('--name') + 1]!, child)
      return child
    }) as unknown as typeof spawn
    const run = async (_line: string, args: string[]) => {
      if (args[0] === 'stop') children.get(args[1]!)?.kill('SIGTERM')
      return { code: 0, out: '' }
    }
    const stop = new AbortController()
    const backends = new Backends()
    machines.onChange(() => syncHosts(backends, machines, (binder) => binder === 'acme'))
    const daemon = serve({ hub: url, token, only: true, signal: stop.signal, log: () => {}, runs: { most: 2, engine: 'docker', spawn: standIn, run } })
    try {
      await until(() => backends.get(`host:${machine.id}`)?.ready() === true, 10_000)
      const backend = backends.get(`host:${machine.id}`)!
      assert.equal(backend.label, 'Studio (your machine)')
      assert.equal(machines.get(machine.id)?.hosting?.engine, 'docker')
      assert.deepEqual(backends.list('acme').map((b) => b.id), [`host:${machine.id}`])
      assert.deepEqual(backends.list('another'), [], 'lent to acme alone')
      const launch = { id: 'run-abc12345', agent: { id: 'a1', name: 'Builder' }, binder: 'acme', env: { BINDERS_URL: 'https://hub.example', BINDERS_TOKEN: 'bnr_secret', BINDERS_RUN: 'run-abc12345' }, size: 'large' as const, minutes: 30, image: 'ghcr.io/binders-io/binders-machine:latest' }
      assert.deepEqual(await backend.start(launch), { ref: 'run-abc12345' })
      assert.equal(started.length, 1)
      assert.ok(!started[0].args.some((a) => a.includes('bnr_secret')), 'its token isn’t on the command line')
      assert.match(started[0].env, /^BINDERS_TOKEN=bnr_secret$/m)
      assert.equal(started[0].args.at(-1), launch.image)
      await until(async () => (await backend.alive('run-abc12345')) === true)
      // Stopped: the container goes, and the host says so.
      await backend.stop('run-abc12345')
      await until(async () => (await backend.alive('run-abc12345')) === false, 10_000)
    } finally {
      stop.abort()
      await daemon.catch(() => undefined)
      machines.closeAll()
      await app.close()
      for (const child of children.values()) child.kill('SIGKILL')
    }
  })

  it('says how to start a run’s container for each engine, sized as asked, and finds the engine that’s up', async () => {
    const launch = { id: 'run-1', image: 'img:1', cpus: 4, memoryGb: 8, env: {} }
    assert.deepEqual(runArgs('docker', launch, '/tmp/env'), ['run', '--rm', '--name', 'binders-run-1', '--cpus', '4', '--memory', '8g', '--env-file', '/tmp/env', '--label', 'binders.run=run-1', 'img:1'])
    assert.deepEqual(runArgs('container', launch, '/tmp/env'), ['run', '--rm', '--name', 'binders-run-1', '--cpus', '4', '--memory', '8G', '--env-file', '/tmp/env', 'img:1'])
    assert.equal(containerName('run-a/b'), 'binders-run-a-b')
    const answers = (up: string[]) => async (line: string) => ({ code: up.includes(line) ? 0 : 1, out: '' })
    assert.equal(await engineHere(answers(['container', 'docker']), 'darwin'), 'container', 'Apple’s on a Mac')
    assert.equal(await engineHere(answers(['docker']), 'darwin'), 'docker')
    assert.equal(await engineHere(answers(['container', 'docker']), 'linux'), 'docker')
    assert.equal(await engineHere(answers([]), 'linux'), undefined)
    // A host whose Docker has Kata's Firecracker runtime gives each run a microVM of its own; gVisor's, a sandboxed kernel.
    const runtimesOf = (out: string) => async () => ({ code: 0, out })
    assert.equal(await runtimeHere('docker', runtimesOf('{"runc":{},"runsc":{},"kata-fc":{}}')), 'kata-fc')
    assert.equal(await runtimeHere('docker', runtimesOf('{"runc":{},"runsc":{}}')), 'runsc')
    assert.equal(await runtimeHere('docker', runtimesOf('{"runc":{}}')), undefined)
    assert.equal(await runtimeHere('container', runtimesOf('{"kata-fc":{}}')), undefined)
    assert.deepEqual(runArgs('docker', launch, '/tmp/env', 'kata-fc').slice(-3), ['--runtime', 'kata-fc', 'img:1'])
    // A Binder's cache, kept between its runs on the host: a named volume at the machine's cache folder.
    assert.deepEqual(runArgs('docker', { ...launch, cache: 'binder-AB/1' }, '/tmp/env').slice(10, 12), ['--volume', 'binders-cache-binder-ab-1:/home/agent/.cache'])
    assert.ok(!runArgs('container', { ...launch, cache: 'b1' }, '/tmp/env').includes('--volume'), 'Docker’s alone, for now')
    assert.equal(roomHere('docker', 2, 'kata-fc').isolation, 'firecracker')
    assert.equal(roomHere('container', 2).isolation, 'vm')
    const room = roomHere('docker', 99)
    assert.equal(room.most, 16)
    assert.ok(room.cpus >= 1 && room.memoryGb >= 1)
  })
})
