import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AzureSessions, CloudflareContainers, LambdaMicroVMs, cloudsFrom } from '../src/cloud/sessions.ts'
import { AzureJobs } from '../src/cloud/jobs.ts'
import type { RunLaunch } from '../src/cloud/runs.ts'
import { until } from './helpers.ts'

// Cloud runs on clouds whose machines start before they're told what they're for: the hub starts each run's machine
// through the cloud's own way in and sends it the run's variables, then asks how it's doing and stops it.

const launch: RunLaunch = { id: 'run-abcd1234', agent: { id: 'a1', name: 'Builder' }, binder: 'acme', env: { BINDERS_URL: 'https://hub.example', BINDERS_TOKEN: 'bnr_secret', BINDERS_RUN: 'run-abcd1234' }, size: 'medium', minutes: 70, image: 'ghcr.io/binders-io/binders-machine:latest' }

type Seen = { url: string; method: string; headers: Record<string, string>; body?: string }

/** A fetch standing in for a cloud: each request kept, answered by `answer`. */
function standIn(answer: (seen: Seen) => { status?: number; body?: unknown }) {
  const seen: Seen[] = []
  const impl = (async (input: string | URL, init?: RequestInit) => {
    const one: Seen = { url: String(input), method: init?.method ?? 'GET', headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)), body: typeof init?.body === 'string' ? init.body : init?.body ? String(init.body) : undefined }
    seen.push(one)
    const got = answer(one)
    return new Response(got.body === undefined ? null : JSON.stringify(got.body), { status: got.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { seen, impl }
}

describe('Azure Container Apps sessions', () => {
  it('start a session for each run by its id, with a token for the session pool, and stop it', async () => {
    let state = 'running'
    const cloud = standIn((s) => {
      if (s.url.startsWith('https://login.microsoftonline.com/')) return { body: { access_token: 'aad-token', expires_in: 3600 } }
      if (s.url.includes('/status')) return { body: { state } }
      return { status: s.url.includes('/start') ? 202 : 200, body: {} }
    })
    const azure = new AzureSessions({ endpoint: 'https://binders-runs.happyhill-1234.eastus2.azurecontainerapps.io/', auth: { tenant: 't1', clientId: 'c1', secret: 's1' }, fetch: cloud.impl })
    assert.equal(azure.id, 'azure:binders-runs')
    assert.deepEqual(await azure.start(launch), { ref: 'run-abcd1234' })
    const token = cloud.seen[0]
    assert.equal(token.url, 'https://login.microsoftonline.com/t1/oauth2/v2.0/token')
    assert.match(token.body ?? '', /scope=https%3A%2F%2Fdynamicsessions\.io%2F\.default/)
    const start = cloud.seen[1]
    assert.equal(start.url, 'https://binders-runs.happyhill-1234.eastus2.azurecontainerapps.io/start?identifier=run-abcd1234')
    assert.equal(start.headers.authorization, 'Bearer aad-token')
    assert.deepEqual(JSON.parse(start.body!), { env: launch.env })
    assert.equal(await azure.alive('run-abcd1234'), true)
    state = 'ended'
    assert.equal(await azure.alive('run-abcd1234'), false)
    await azure.stop('run-abcd1234')
    assert.equal(cloud.seen.at(-1)!.url, 'https://binders-runs.happyhill-1234.eastus2.azurecontainerapps.io/.management/stopSession?api-version=2025-02-02-preview&identifier=run-abcd1234')
    assert.equal(cloud.seen.filter((s) => s.url.startsWith('https://login')).length, 1, 'its token kept while it lasts')
  })

  it('sign in as the machine it runs on, when the hub is on one with an identity', async () => {
    const cloud = standIn((s) => (s.url.startsWith('http://169.254.169.254/') ? { body: { access_token: 'mi-token', expires_in: '3600' } } : { status: 202, body: {} }))
    const azure = new AzureSessions({ endpoint: 'https://pool.env.eastus2.azurecontainerapps.io', auth: { managed: true, clientId: 'uami' }, fetch: cloud.impl })
    await azure.start(launch)
    assert.match(cloud.seen[0].url, /resource=https%3A%2F%2Fdynamicsessions\.io/)
    assert.match(cloud.seen[0].url, /client_id=uami/)
    assert.equal(cloud.seen[0].headers.Metadata, 'true')
    assert.equal(cloud.seen[1].headers.authorization, 'Bearer mi-token')
  })
})

describe('Cloudflare Containers', () => {
  it('reach each run’s container through the Worker with the secret both ends hold', async () => {
    const cloud = standIn((s) => (s.url.includes('/status') ? { body: { state: 'running' } } : { status: 202, body: {} }))
    const cf = new CloudflareContainers({ url: 'https://binders-machines.example.workers.dev', secret: 'shh', fetch: cloud.impl })
    assert.equal(cf.id, 'cloudflare:binders-machines')
    await cf.start(launch)
    assert.equal(cloud.seen[0].url, 'https://binders-machines.example.workers.dev/start?run=run-abcd1234')
    assert.equal(cloud.seen[0].headers.authorization, 'Bearer shh')
    assert.equal(await cf.alive('run-abcd1234'), true)
    await cf.stop('run-abcd1234')
    assert.equal(cloud.seen.at(-1)!.url, 'https://binders-machines.example.workers.dev/stop?run=run-abcd1234')
  })

  it('stop the container when it doesn’t take its run', async () => {
    const cloud = standIn((s) => (s.url.includes('/start') ? { status: 500, body: { error: 'no' } } : { status: 202, body: {} }))
    const cf = new CloudflareContainers({ url: 'https://w.example.workers.dev', secret: 'shh', fetch: cloud.impl })
    await assert.rejects(cf.start(launch), /its machine didn’t take the run \(500\)/)
    assert.match(cloud.seen.at(-1)!.url, /\/stop\?run=run-abcd1234$/)
  })
})

describe('AWS Lambda MicroVMs', () => {
  it('run a MicroVM for each run through AWS’s SDK, reach it with a proxy token, and end it', async () => {
    const sent: { name: string; input: Record<string, unknown> }[] = []
    const send = async (command: { constructor: { name: string }; input: unknown }) => {
      sent.push({ name: command.constructor.name, input: command.input as Record<string, unknown> })
      if (command.constructor.name === 'RunMicrovmCommand') return { microvmId: 'microvm-1', state: 'RUNNING', endpoint: 'mv1.lambda-microvm.eu-west-1.on.aws' }
      if (command.constructor.name === 'CreateMicrovmAuthTokenCommand') return { authToken: { 'X-aws-proxy-auth': 'jwe-token' } }
      return {}
    }
    const cloud = standIn((s) => (s.url.includes('/status') ? { body: { state: 'ended', code: 0 } } : { status: 202, body: {} }))
    const microvms = new LambdaMicroVMs({ region: 'eu-west-1', image: 'arn:aws:lambda:eu-west-1:1:microvm-image:binders', role: 'arn:aws:iam::1:role/run', connector: 'arn:conn', send: send as never, fetch: cloud.impl })
    const { ref } = await microvms.start(launch)
    assert.deepEqual(JSON.parse(ref), { id: 'microvm-1', endpoint: 'mv1.lambda-microvm.eu-west-1.on.aws' })
    assert.equal(sent[0].name, 'RunMicrovmCommand')
    assert.equal(sent[0].input.imageIdentifier, 'arn:aws:lambda:eu-west-1:1:microvm-image:binders')
    assert.equal(sent[0].input.executionRoleArn, 'arn:aws:iam::1:role/run')
    // AWS requires every field of the idle policy (a null one is refused), suspended ending at once.
    assert.deepEqual(sent[0].input.idlePolicy, { maxIdleDurationSeconds: 4200, suspendedDurationSeconds: 0, autoResumeEnabled: false })
    assert.deepEqual(sent[0].input.egressNetworkConnectors, ['arn:conn'])
    assert.deepEqual(sent[1].input, { microvmIdentifier: 'microvm-1', expirationInMinutes: 60, allowedPorts: [{ port: 8080 }] })
    assert.equal(cloud.seen[0].url, 'https://mv1.lambda-microvm.eu-west-1.on.aws/start', 'port 8080 is the proxy’s own: no port in the address')
    assert.equal(cloud.seen[0].headers['X-aws-proxy-auth'], 'jwe-token')
    assert.equal(cloud.seen[0].headers['X-aws-proxy-port'], undefined)
    assert.equal(await microvms.alive(ref), false, 'its run ended')
    await microvms.stop(ref)
    assert.deepEqual(sent.at(-1), { name: 'TerminateMicrovmCommand', input: { microvmIdentifier: 'microvm-1' } })
    assert.equal(sent.filter((c) => c.name === 'CreateMicrovmAuthTokenCommand').length, 1, 'its proxy token kept while it lasts')
    assert.equal(await microvms.check(), undefined)
  })
})

describe('the relay’s way to each cloud’s machines, for a hub they can’t reach', () => {
  it('goes to an Azure session by POSTs through its pool, with the pool’s token and the run’s key', async () => {
    const cloud = standIn(() => ({ body: { access_token: 'aad-token', expires_in: 3600 } }))
    const azure = new AzureSessions({ endpoint: 'https://pool.env.eastus2.azurecontainerapps.io', auth: { tenant: 't1', clientId: 'c1', secret: 's1' }, reach: 'hub', fetch: cloud.impl })
    assert.equal(azure.reach, 'hub')
    assert.deepEqual(await azure.channel('run-abcd1234', 'k'.repeat(32)), { kind: 'exchange', url: 'https://pool.env.eastus2.azurecontainerapps.io/relay?identifier=run-abcd1234', headers: { authorization: 'Bearer aad-token', 'x-binders-relay': 'k'.repeat(32) } })
  })

  it('goes to a Cloudflare container as a WebSocket through the Worker, with its secret', async () => {
    const cf = new CloudflareContainers({ url: 'https://binders-machines.example.workers.dev', secret: 'shh', reach: 'hub' })
    assert.deepEqual(await cf.channel('run-abcd1234', 'key'), { kind: 'ws', url: 'wss://binders-machines.example.workers.dev/relay?run=run-abcd1234', headers: { authorization: 'Bearer shh', 'x-binders-relay': 'key' } })
  })

  it('goes to a MicroVM as a WebSocket through its proxy, with a proxy token', async () => {
    const send = async (command: { constructor: { name: string } }) => (command.constructor.name === 'CreateMicrovmAuthTokenCommand' ? { authToken: { 'X-aws-proxy-auth': 'jwe-token' } } : {})
    const microvms = new LambdaMicroVMs({ region: 'eu-west-1', image: 'arn:aws:lambda:eu-west-1:1:microvm-image:binders', role: 'arn:aws:iam::1:role/run', reach: 'hub', send: send as never })
    const ref = JSON.stringify({ id: 'microvm-1', endpoint: 'mv1.lambda-microvm.eu-west-1.on.aws' })
    assert.deepEqual(await microvms.channel(ref, 'key'), { kind: 'ws', url: 'wss://mv1.lambda-microvm.eu-west-1.on.aws/relay', headers: { 'X-aws-proxy-auth': 'jwe-token', 'x-binders-relay': 'key' } })
  })

  it('is used only by a cloud set up for it: its machines reach the hub, unsaid', () => {
    assert.equal(new CloudflareContainers({ url: 'https://w.example.workers.dev', secret: 'shh' }).reach, 'machine')
    const [azure] = cloudsFrom({ BINDERS_CLOUD_AZURE_ENDPOINT: 'https://p.e.eastus2.azurecontainerapps.io', BINDERS_CLOUD_AZURE_IDENTITY: 'managed', BINDERS_CLOUD_AZURE_REACH: 'hub' })
    assert.equal(azure!.reach, 'hub')
  })
})

describe('the clouds a hub is set up with', () => {
  it('are those its environment makes whole', () => {
    assert.deepEqual(cloudsFrom({}).map((b) => b.id), [])
    assert.deepEqual(cloudsFrom({
      BINDERS_CLOUD_AZURE_ENDPOINT: 'https://pool.env.eastus2.azurecontainerapps.io', BINDERS_CLOUD_AZURE_IDENTITY: 'managed',
      BINDERS_CLOUD_CLOUDFLARE_URL: 'https://w.example.workers.dev', BINDERS_CLOUD_CLOUDFLARE_SECRET: 's',
      BINDERS_CLOUD_AWS_REGION: 'us-east-1', BINDERS_CLOUD_AWS_IMAGE: 'arn:img', BINDERS_CLOUD_AWS_ROLE: 'arn:role',
    }).map((b) => b.id), ['azure:pool', 'cloudflare:w', 'aws:us-east-1'])
    assert.deepEqual(cloudsFrom({ BINDERS_CLOUD_AZURE_ENDPOINT: 'https://pool.env.eastus2.azurecontainerapps.io' }).map((b) => b.id), [], 'not without how it signs in')
  })
})

describe('the machine’s session mode', () => {
  it('waits for the hub’s start, boots its one run with the run’s variables, and says how it ended', { timeout: 30_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'session-'))
    const boot = join(dir, 'boot.sh')
    const seen = join(dir, 'seen')
    await writeFile(boot, `#!/bin/sh\necho "$BINDERS_URL $BINDERS_TOKEN $BINDERS_RUN" > '${seen}'\nsleep 0.3\nexit 3\n`, { mode: 0o755 })
    const port = await new Promise<number>((done) => {
      const server = createServer()
      server.listen(0, '127.0.0.1', () => {
        const free = (server.address() as { port: number }).port
        server.close(() => done(free))
      })
    })
    const file = fileURLToPath(new URL('../../machine/session.mjs', import.meta.url))
    const machine = spawn(process.execPath, [file], { env: { ...process.env, BINDERS_SESSION_PORT: String(port), BINDERS_BOOT: boot, BINDERS_SESSION_LINGER_SECONDS: '30' }, stdio: 'ignore' })
    const at = `http://127.0.0.1:${port}`
    try {
      await until(async () => (await fetch(`${at}/health`).then((r) => r.ok, () => false)), 10_000)
      assert.deepEqual(await (await fetch(`${at}/status`)).json(), { state: 'idle' })
      const refused = await fetch(`${at}/start`, { method: 'POST', body: JSON.stringify({ env: { BINDERS_URL: 'https://hub.example', BINDERS_TOKEN: 'bnd_not-a-run' } }) })
      assert.equal(refused.status, 422, 'only a run’s token')
      const started = await fetch(`${at}/start`, { method: 'POST', body: JSON.stringify({ env: { ...launch.env, NOT_OURS: 'x' } }) })
      assert.equal(started.status, 202)
      assert.equal((await fetch(`${at}/start`, { method: 'POST', body: JSON.stringify({ env: launch.env }) })).status, 409, 'a machine is one run')
      await until(async () => ((await (await fetch(`${at}/status`)).json()) as { state: string }).state === 'ended', 10_000)
      assert.deepEqual(await (await fetch(`${at}/status`)).json(), { state: 'ended', code: 3 })
      assert.equal((await readFile(seen, 'utf8')).trim(), 'https://hub.example bnr_secret run-abcd1234')
    } finally {
      machine.kill('SIGKILL')
    }
  })
})

describe('Azure Container Apps Jobs', () => {
  const job = '/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob'
  const at = `https://management.azure.com${job}`

  it('start an execution for each run with its variables, as Azure answers at once or later, and follow and stop it', async () => {
    let status = 'Running'
    let later = false
    const cloud = standIn((s) => {
      if (s.url.startsWith('http://169.254.169.254/')) return { body: { access_token: 'arm-token', expires_in: 3600 } }
      if (s.url.startsWith(`${at}?`)) return { body: { name: 'bindersjob' } }
      if (s.url.startsWith(`${at}/start?`)) return later ? { status: 202, body: {} } : { body: { name: 'bindersjob-abc12', id: `${job}/executions/bindersjob-abc12` } }
      if (s.url.startsWith(`${at}/executions/bindersjob-abc12?`)) return { body: { name: 'bindersjob-abc12', properties: { status } } }
      if (s.url.startsWith(`${at}/executions/bindersjob-abc12/stop?`)) return { status: 202, body: {} }
      if (s.url.startsWith('https://management.azure.com/later')) return { body: { name: 'bindersjob-later', id: `${job}/executions/bindersjob-later` } }
      return { status: 404, body: {} }
    })
    const jobs = new AzureJobs({ job, auth: { managed: true }, hubUrl: 'http://10.100.10.4:4400/', fetch: cloud.impl })
    assert.equal(jobs.id, 'azure:bindersjob')
    assert.equal(jobs.reach, 'machine')
    assert.equal(jobs.hubUrl, 'http://10.100.10.4:4400')
    assert.deepEqual(await jobs.start({ ...launch, env: { ...launch.env, BINDERS_URL: 'http://10.100.10.4:4400' }, size: 'large' }), { ref: 'bindersjob-abc12' })
    const start = cloud.seen.find((s) => s.url.startsWith(`${at}/start?`))!
    assert.equal(start.url, `${at}/start?api-version=2026-07-01`)
    assert.equal(start.headers.authorization, 'Bearer arm-token')
    assert.match(cloud.seen[0]!.url, /resource=https%3A%2F%2Fmanagement\.azure\.com%2F/, 'a token for Azure’s resource manager')
    assert.deepEqual(JSON.parse(start.body!), { containers: [{ name: 'machine', image: launch.image, env: [{ name: 'BINDERS_URL', value: 'http://10.100.10.4:4400' }, { name: 'BINDERS_TOKEN', value: 'bnr_secret' }, { name: 'BINDERS_RUN', value: 'run-abcd1234' }], resources: { cpu: 4, memory: '8Gi' } }] }, 'the whole template, the run’s variables in it')
    assert.equal(await jobs.alive('bindersjob-abc12'), true)
    status = 'Succeeded'
    assert.equal(await jobs.alive('bindersjob-abc12'), false)
    status = 'Unknown'
    assert.equal(await jobs.alive('bindersjob-abc12'), undefined)
    assert.equal(await jobs.alive('bindersjob-gone'), false, 'an execution Azure doesn’t know has ended')
    await jobs.stop('bindersjob-abc12')
    assert.match(cloud.seen.at(-1)!.url, /\/executions\/bindersjob-abc12\/stop\?api-version=2026-07-01$/)
    assert.equal(await jobs.check(), undefined)
    // Azure taking the start for later: where to ask, then the execution.
    later = true
    const accepted = standIn((s) => (s.url.startsWith('http://169.254') ? { body: { access_token: 't', expires_in: 3600 } } : { status: 404, body: {} }))
    const withLocation = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith(`${at}/start?`)) return new Response(null, { status: 202, headers: { location: 'https://management.azure.com/later/op-1', 'retry-after': '0' } })
      return (url.startsWith('https://management.azure.com/later') ? cloud.impl : accepted.impl)(input, init)
    }) as typeof fetch
    assert.deepEqual(await new AzureJobs({ job, auth: { managed: true }, fetch: withLocation }).start(launch), { ref: 'bindersjob-later' })
    assert.throws(() => new AzureJobs({ job: '/subscriptions/s1/whatever', auth: { managed: true } }), /resource id/)
  })
})
