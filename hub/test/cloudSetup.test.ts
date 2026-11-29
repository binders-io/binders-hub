import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Webhooks } from '../src/webhooks.ts'
import { Backends } from '../src/cloud/runs.ts'
import { CloudStore } from '../src/cloud/store.ts'
import { CloudSetups, hubFacts, openSealed } from '../src/cloud/setup.ts'
import { pinnedImage } from '../src/cloud/oci.ts'
import { oneSpace, until } from './helpers.ts'

// A cloud set up in one paste: the hub makes a code and a line for the cloud's own shell (the whole script), the script
// makes what the hub needs with the cloud's CLI and says each step, and the hub connects what it made; or, from a shell
// that can't reach the hub, ends with a sealed line to paste back, which the hub opens and connects the same way.

/** Azure answering the hub's check of a pool: a token, then the pool's sessions (refused `refusals` times at first). */
function azure(refusals = 0) {
  let left = refusals
  return (async (url: string | URL) => {
    const at = String(url)
    if (at.startsWith('https://login.microsoftonline.com/')) return new Response(JSON.stringify({ access_token: 'aad', expires_in: 3600 }))
    if (at.includes('/.management/listSessions')) return new Response('{}', { status: left-- > 0 ? 403 : 200 })
    return new Response('{}', { status: 404 })
  }) as typeof fetch
}

async function setUp(fetchImpl: typeof fetch, principal?: string) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'acme', name: 'Acme' } }])
  const actions = new Actions(hub, github)
  const backends = new Backends()
  const clouds = await new CloudStore({ kv, sealer, backends, fetch: fetchImpl }).load()
  let url = ''
  const setups = new CloudSetups({ kv, clouds, publicUrl: 'http://placeholder', image: 'ghcr.io/binders-io/binders-machine:0.1.48', principal: async () => principal, connecting: { tries: 4, waitMs: 20 } })
  const app = await buildServer(oneSpace(kv, { hub, actions, github, webhooks: new Webhooks(hub, actions) }), { auth, backends, clouds, setups }, { publicUrl: 'http://hub.test' })
  await app.listen({ port: 0, host: '127.0.0.1' })
  url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  ;(setups as unknown as { o: { publicUrl: string } }).o.publicUrl = url
  return { url, setups, clouds, backends, close: () => app.close() }
}

/** A stand-in for a cloud's CLI on PATH: each call recorded, answered by the case script given. */
async function fakeCli(name: string, cases: string) {
  const dir = await mkdtemp(join(tmpdir(), `fake-${name}-`))
  const log = join(dir, 'calls')
  await writeFile(join(dir, name), `#!/usr/bin/env bash\necho "$*" >> '${log}'\nstate='${dir}/state'\ntouch "$state"\n${cases}\n`)
  await chmod(join(dir, name), 0o755)
  return { dir, calls: async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n') }
}

const run = (script: string, path: string) => new Promise<{ code: number; out: string }>((done) => {
  const child = execFile('bash', ['-c', script], { env: { ...process.env, PATH: `${path}:${process.env.PATH}` }, timeout: 150_000 }, (error, stdout, stderr) => done({ code: error ? 1 : 0, out: `${stdout}${stderr}` }))
  child.stdin?.end()
})

describe('a cloud set up in one paste', () => {
  it('gives a line for Azure Cloud Shell, whose script makes the pool and a service principal, and connects it', { timeout: 180_000 }, async () => {
    const set = await setUp(azure(1))
    try {
      const started = await set.setups.start('boss', 'azure', 'eastus2')
      assert.equal(started.open, 'https://shell.azure.com/bash')
      assert.match(started.command, /^echo [A-Za-z0-9+/=]+ \| base64 -d \| gunzip \| bash$/, 'the line is the script itself')
      assert.ok(started.command.length < 8000, `a line a shell takes in one paste (${started.command.length})`)
      await assert.rejects(set.setups.start('boss', 'azure', 'mars'), /Choose one of the regions/)
      const script = started.script
      assert.match(script, /REGION='eastus2'/)
      assert.match(script, /IMAGE='ghcr.io\/binders-io\/binders-machine:0.1.48'/)
      assert.match(script, /HUB_PRINCIPAL=''/)
      assert.match(script, /REACH='hub'/)
      assert.match(script, /SEAL='[A-Za-z0-9+/=]{60}'/)
      assert.ok(!script.includes('__COMMON__') && script.includes('finish()'), 'what every setup shares is in it')
      const az = await fakeCli('az', `
case "$*" in
  "account show"*) echo "Contoso Dev" ;;
  "containerapp env show"*) exit 1 ;;
  "containerapp sessionpool show --name bindersruns --resource-group binders-runs -o none") grep -q pool "$state" || exit 1 ;;
  "containerapp sessionpool create"*) echo pool >> "$state" ;;
  *"--query id"*) echo "/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/sessionPools/bindersruns" ;;
  *"poolManagementEndpoint"*) echo "https://bindersruns.happyhill-1.eastus2.azurecontainerapps.io" ;;
  "ad sp create-for-rbac"*) printf 'app-1\\tsecret-from-azure-123\\ttenant-1\\n' ;;
esac`)
      const ran = await run(started.command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      assert.ok(!ran.out.includes('binders-setup:'), 'the hub heard it: nothing to paste back')
      const calls = await az.calls()
      assert.ok(calls.some((c) => c.startsWith('provider register --namespace Microsoft.App')))
      assert.ok(calls.some((c) => c.startsWith('containerapp env create --name binders-runs --resource-group binders-runs --location eastus2 --enable-workload-profiles --logs-destination none')))
      const pool = calls.find((c) => c.startsWith('containerapp sessionpool create'))!
      for (const part of ['--container-type CustomContainer', '--image ghcr.io/binders-io/binders-machine:0.1.48', '--target-port 8080', '--env-vars BINDERS_SESSION_PORT=8080', '--lifecycle-type OnContainerExit', '--network-status EgressEnabled', '--ready-sessions 0']) assert.ok(pool.includes(part), part)
      assert.ok(calls.some((c) => c.startsWith('ad sp create-for-rbac --name binders-hub-runs-') && c.includes('--role Azure ContainerApps Session Executor')))
      // The hub connects it, waiting through the minute a new role takes to arrive.
      await until(async () => (await set.setups.view(started.code))?.state === 'done', 60_000)
      const view = (await set.setups.view(started.code))!
      assert.equal(view.cloud, 'azure:azure-eastus2')
      assert.ok(view.steps.some((s) => s.text === 'Making the session pool of binders-machine'))
      assert.ok(view.steps.some((s) => /Waiting for Azure to let the hub in/.test(s.text)))
      assert.ok(set.backends.get('azure:azure-eastus2')?.ready())
      assert.equal(set.backends.get('azure:azure-eastus2')?.reach, 'hub', 'the hub reaches its machines, unless asked otherwise')
      assert.equal(set.clouds.list()[0]!.reach, 'hub')
      assert.equal(JSON.stringify(view).includes('PRIVATE KEY'), false, 'the setup’s key isn’t shown')
    } finally {
      await set.close()
    }
  })

  it('gives the hub’s own Azure identity the role, and makes no secret, when the hub has one', { timeout: 180_000 }, async () => {
    const managed = (async (url: string | URL) => {
      const at = String(url)
      if (at.startsWith('http://169.254.169.254/')) return new Response(JSON.stringify({ access_token: 'mi', expires_in: 3600 }))
      return new Response('{}', { status: at.includes('listSessions') ? 200 : 404 })
    }) as typeof fetch
    const set = await setUp(managed, '11111111-2222-3333-4444-555555555555')
    try {
      const { code, command } = await set.setups.start('boss', 'azure', 'westeurope')
      const az = await fakeCli('az', `
case "$*" in
  "account list"*) echo "sub-enabled" ;;
  "account show"*) echo "Contoso" ;;
  *"--query id"*) echo "/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/sessionPools/bindersruns" ;;
  *"poolManagementEndpoint"*) echo "https://bindersruns.green-2.westeurope.azurecontainerapps.io" ;;
esac`)
      const ran = await run(`export BINDERS_SUBSCRIPTION=contoso-dev\n${command}`, az.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await az.calls()
      assert.equal(calls[1], 'account set --subscription sub-enabled', 'the enabled subscription of that name, before anything is made')
      assert.ok(calls.some((c) => c.startsWith('role assignment create --assignee-object-id 11111111-2222-3333-4444-555555555555')))
      assert.ok(!calls.some((c) => c.startsWith('ad sp')), 'no service principal')
      await until(async () => (await set.setups.view(code))?.state === 'done', 60_000)
      assert.deepEqual(set.clouds.list().map((c) => [c.id, c.identity, c.hasSecret, c.reach]), [['azure:azure-westeurope', 'managed', false, 'hub']])
    } finally {
      await set.close()
    }
  })

  it('says where it stopped when the cloud’s CLI fails, and the line can be run again', { timeout: 180_000 }, async () => {
    const set = await setUp(azure())
    try {
      const { code, command } = await set.setups.start('boss', 'azure', 'eastus2')
      const az = await fakeCli('az', `
case "$*" in
  "account show"*) echo "Contoso" ;;
  "provider register"*) echo "AuthorizationFailed" >&2; exit 1 ;;
esac`)
      const ran = await run(command, az.dir)
      assert.equal(ran.code, 1)
      const view = (await set.setups.view(code))!
      assert.equal(view.state, 'failed')
      assert.match(view.error ?? '', /It stopped at line \d+ of the setup/)
    } finally {
      await set.close()
    }
  })

  it('gives a line for AWS CloudShell, whose script builds the MicroVM image and the hub’s keys, and reports them', { timeout: 180_000 }, async () => {
    const set = await setUp(azure())
    try {
      const started = await set.setups.start('boss', 'aws', 'eu-west-1', 'machine')
      assert.equal(started.open, 'https://eu-west-1.console.aws.amazon.com/cloudshell/home?region=eu-west-1')
      const script = started.script
      const aws = await fakeCli('aws', `
case "$*" in
  "sts get-caller-identity"*) echo 123456789012 ;;
  "s3api head-bucket"*) exit 1 ;;
  "iam get-role"*) exit 1 ;;
  "iam create-role --role-name binders-microvm-run"*) echo "arn:aws:iam::123456789012:role/binders-microvm-run" ;;
  "iam create-role"*) echo "arn:aws:iam::123456789012:role/other" ;;
  "lambda-microvms list-microvm-images"*) echo '{"images":[]}' ;;
  "lambda-microvms create-microvm-image"*) echo '{"imageArn":"arn:aws:lambda:eu-west-1:123456789012:microvm-image:binders-machine"}' ;;
  "lambda-microvms get-microvm-image"*) echo CREATED ;;
  "ec2 describe-vpcs"*) echo vpc-1 ;;
  "ec2 describe-subnets"*) printf 'subnet-a\\tsubnet-b\\n' ;;
  "ec2 describe-security-groups"*) echo sg-1 ;;
  "lambda-core create-network-connector"*) echo '{"networkConnectorArn":"arn:aws:lambda:eu-west-1:123456789012:network-connector:binders-runs"}' ;;
  "iam get-user"*) exit 1 ;;
  "iam create-access-key"*) printf 'AKIAABCDEFGHIJKLMNOP\\tsecret-key-from-aws\\n' ;;
esac`)
      const ran = await run(script.replace('sleep 10', 'true'), aws.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await aws.calls()
      assert.ok(calls.some((c) => c.startsWith('s3 cp ') && c.includes('s3://binders-runs-123456789012-eu-west-1/binders-machine.zip')))
      assert.ok(calls.some((c) => c.startsWith('lambda-microvms create-microvm-image --name binders-machine --code-artifact uri=s3://binders-runs-123456789012-eu-west-1/binders-machine.zip')))
      const connector = calls.find((c) => c.startsWith('lambda-core create-network-connector --name binders-runs --operator-role arn:aws:iam::123456789012:role/other'))!
      assert.ok(connector.includes('"SubnetIds":["subnet-a","subnet-b"]') && connector.includes('"SecurityGroupIds":["sg-1"]') && connector.includes('"AssociatedComputeResourceTypes":["MicroVm"]'), connector)
      const policy = calls.find((c) => c.startsWith('iam put-user-policy --user-name binders-hub-runs'))!
      assert.match(policy, /lambda:RunMicrovm/)
      assert.match(policy, /iam:PassRole","Resource":"arn:aws:iam::123456789012:role\/binders-microvm-run"/)
      // What it made reached the hub, which connects it (its check stands in, through AWS's SDK, as failing here).
      await until(async () => ['connecting', 'failed', 'done'].includes((await set.setups.view(started.code))?.state ?? ''), 60_000)
      const steps = (await set.setups.view(started.code))!.steps.map((s) => s.text)
      assert.ok(steps.includes('Building the MicroVM image of binders-machine (a few minutes)'))
      assert.ok(steps.includes('Connecting the hub to AWS'))
    } finally {
      await set.close()
    }
  })
})

describe('a cloud set up from a shell that can’t reach the hub', () => {
  it('ends with a line sealed to the hub, which the hub opens and connects, and no secret in the clear', { timeout: 180_000 }, async () => {
    const set = await setUp(azure())
    try {
      // The shell's way to the hub goes nowhere: a hub on a private network.
      ;(set.setups as unknown as { o: { publicUrl: string } }).o.publicUrl = 'http://127.0.0.1:9'
      const { code, command } = await set.setups.start('boss', 'azure', 'eastus2')
      const az = await fakeCli('az', `
case "$*" in
  "account show"*) echo "Contoso" ;;
  *"--query id"*) echo "/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/sessionPools/bindersruns" ;;
  *"poolManagementEndpoint"*) echo "https://bindersruns.happyhill-1.eastus2.azurecontainerapps.io" ;;
  "ad sp create-for-rbac"*) printf 'app-1\\tsecret-from-azure-123\\ttenant-1\\n' ;;
esac`)
      const ran = await run(command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      assert.match(ran.out, /This shell can’t reach the hub/)
      assert.ok(!ran.out.includes('secret-from-azure-123'), 'the secret it made isn’t in the shell')
      const line = ran.out.split('\n').find((l) => l.startsWith('binders-setup:'))
      assert.ok(line, ran.out)
      assert.equal((await set.setups.view(code))!.state, 'waiting', 'nothing reached the hub')
      await set.setups.paste(code, line)
      await until(async () => (await set.setups.view(code))?.state === 'done', 60_000)
      assert.deepEqual(set.clouds.list().map((c) => [c.id, c.identity, c.clientId, c.hasSecret, c.reach]), [['azure:azure-eastus2', 'principal', 'app-1', true, 'hub']])
      await assert.rejects(set.setups.paste(code, line), /That setup is over/, 'a line connects once')
    } finally {
      await set.close()
    }
  })

  it('opens only a line sealed for its own setup', async () => {
    const set = await setUp(azure())
    try {
      const first = await set.setups.start('boss', 'azure', 'eastus2')
      const second = await set.setups.start('boss', 'azure', 'eastus2')
      const seal = (script: string) => /SEAL='([^']+)'/.exec(script)![1]!
      const sealed = await new Promise<string>((done, fail) => execFile('bash', ['-c', `${first.script.split('\n# The end:')[0]!.split('HEARD=1')[0]}\nSEAL='${seal(first.script)}'\n${/# What it made, sealed[\s\S]*?\n}\n/.exec(first.script)![0]}\nseal '{"endpoint":"https://p.e.eastus2.azurecontainerapps.io","identity":"managed"}'`], (error, out) => (error ? fail(error) : done(out))))
      const kept = JSON.parse((await (set.setups as unknown as { o: { kv: MemoryKV } }).o.kv.get(`cloud-setup:${first.code}`))!) as { seal: string }
      assert.deepEqual(openSealed(sealed, kept.seal), { endpoint: 'https://p.e.eastus2.azurecontainerapps.io', identity: 'managed' })
      await assert.rejects(set.setups.paste(second.code, sealed), /wasn’t sealed for this setup/)
      await assert.rejects(set.setups.paste(first.code, 'binders-setup:bm90IGEgc2VhbGVkIGxpbmU='), /paste all of it/)
    } finally {
      await set.close()
    }
  })

  it('leaves an AWS MicroVM on Lambda’s own way out when the hub reaches it', { timeout: 180_000 }, async () => {
    const set = await setUp(azure())
    try {
      const { script } = await set.setups.start('boss', 'aws', 'eu-west-1')
      const aws = await fakeCli('aws', `
case "$*" in
  "sts get-caller-identity"*) echo 123456789012 ;;
  "iam get-role --role-name binders-microvm-run"*) echo "arn:aws:iam::123456789012:role/binders-microvm-run" ;;
  "iam get-role"*) echo "arn:aws:iam::123456789012:role/other" ;;
  "lambda-microvms list-microvm-images"*) echo '{"images":[{"name":"binders-machine","imageArn":"arn:aws:lambda:eu-west-1:123456789012:microvm-image:binders-machine"}]}' ;;
  "lambda-microvms get-microvm-image"*) echo CREATED ;;
  "iam create-access-key"*) printf 'AKIAABCDEFGHIJKLMNOP\\tsecret-key-from-aws\\n' ;;
esac`)
      const ran = await run(script.replace('sleep 10', 'true'), aws.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await aws.calls()
      assert.ok(!calls.some((c) => c.includes('create-network-connector') || c.startsWith('ec2 ')), 'no network connector: the hub reaches it')
    } finally {
      await set.close()
    }
  })
})

describe('the machine image a setup gives its cloud', () => {
  it('is named by its digest now, so a cloud that keeps an old image under its tag doesn’t run that', async () => {
    const digest = `sha256:${'ab'.repeat(32)}`
    const asked: string[] = []
    // A registry that wants a token first, as GHCR does even for a public image.
    const registry = (async (url: string | URL, init?: RequestInit) => {
      const at = String(url)
      asked.push(`${init?.method ?? 'GET'} ${at}`)
      if (at.startsWith('https://ghcr.io/token')) return new Response(JSON.stringify({ token: 'anon' }))
      const auth = (init?.headers as Record<string, string> | undefined)?.authorization
      if (!auth) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:binders-io/binders-machine:pull"' } })
      if (at.endsWith('/manifests/latest')) return new Response(null, { status: 200, headers: { 'docker-content-digest': digest } })
      return new Response(null, { status: 404 })
    }) as typeof fetch
    assert.equal(await pinnedImage('ghcr.io/binders-io/binders-machine:latest', { fetch: registry }), `ghcr.io/binders-io/binders-machine@${digest}`)
    assert.ok(asked.some((a) => a.startsWith('HEAD https://ghcr.io/v2/binders-io/binders-machine/manifests/latest')))
    assert.equal(await pinnedImage(`ghcr.io/binders-io/binders-machine@${digest}`, { fetch: registry }), `ghcr.io/binders-io/binders-machine@${digest}`, 'a digest already is kept')
    await assert.rejects(pinnedImage('ghcr.io/binders-io/binders-machine:gone', { fetch: registry }), /didn’t say which/)

    const set = await setUp(azure())
    try {
      ;(set.setups as unknown as { o: { pin: (image: string) => Promise<string> } }).o.pin = (image) => pinnedImage(image.replace(/:[^:/]+$/, ':latest'), { fetch: registry })
      assert.match((await set.setups.start('boss', 'azure', 'eastus2')).script, new RegExp(`IMAGE='ghcr.io/binders-io/binders-machine@${digest}'`))
      ;(set.setups as unknown as { o: { pin: (image: string) => Promise<string> } }).o.pin = async () => { throw new Error('offline') }
      assert.match((await set.setups.start('boss', 'azure', 'eastus2')).script, /IMAGE='ghcr.io\/binders-io\/binders-machine:0.1.48'/, 'its tag, when the registry can’t be asked')
    } finally {
      await set.close()
    }
  })
})

describe('a cloud whose machines reach the hub on a network of its own', () => {
  const hubVm = '/subscriptions/hubsub-1/resourceGroups/hub-rg/providers/Microsoft.Compute/virtualMachines/hub-vm'
  /** Azure's resource manager and the hub's identity, answering the hub's check of the job. */
  const arm = (async (url: string | URL) => {
    const at = String(url)
    if (at.startsWith('http://169.254.169.254/metadata/identity/')) return new Response(JSON.stringify({ access_token: 'arm-token', expires_in: 3600 }))
    if (at.startsWith('https://management.azure.com/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob?')) return new Response('{}')
    return new Response('{}', { status: 404 })
  }) as typeof fetch

  it('on Azure: a Container Apps job in a network peered with the hub’s, the hub’s firewall checked, and the job connected', { timeout: 180_000 }, async () => {
    const set = await setUp(arm, '11111111-2222-3333-4444-555555555555')
    try {
      ;(set.setups as unknown as { o: { facts: () => Promise<unknown>; port: number } }).o.facts = async () => ({ azure: { vm: hubVm, ip: '10.100.10.4' } })
      ;(set.setups as unknown as { o: { port: number } }).o.port = 4400
      assert.deepEqual(await set.setups.privateAddress(), { azure: 'http://10.100.10.4:4400' })
      const { code, script, command } = await set.setups.start('boss', 'azure', 'eastus2', 'machine', 'http://10.100.10.4:4400')
      assert.match(script, /HUB_VM='\/subscriptions\/hubsub-1\/resourceGroups\/hub-rg\/providers\/Microsoft.Compute\/virtualMachines\/hub-vm'/)
      assert.match(script, /HUB_ADDRESS='http:\/\/10.100.10.4:4400'/)
      const az = await fakeCli('az', `
case "$*" in
  "account show"*) echo "Contoso" ;;
  "containerapp env show"*|"containerapp job show --name bindersjob --resource-group binders-runs -o none"|"network vnet show --name binders-runs --resource-group binders-runs -o none") exit 1 ;;
  "vm show"*) echo "/subscriptions/hubsub-1/resourceGroups/hub-rg/providers/Microsoft.Network/networkInterfaces/hub-nic" ;;
  "network nic show --ids"*"subnet.id"*) echo "/subscriptions/hubsub-1/resourceGroups/hub-rg/providers/Microsoft.Network/virtualNetworks/hub-vnet/subnets/hub-sn" ;;
  "network nic show --ids"*"networkSecurityGroup.id"*) echo "/subscriptions/hubsub-1/resourceGroups/hub-rg/providers/Microsoft.Network/networkSecurityGroups/hub-nsg" ;;
  "network vnet show --ids"*) printf '10.100.0.0/16\\n10.240.0.0/16\\n10.2.0.0/16\\n' ;;
  "network vnet show --name binders-runs --resource-group binders-runs --query id"*) echo "/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.Network/virtualNetworks/binders-runs" ;;
  "network vnet show --name binders-runs --resource-group binders-runs --query addressSpace"*) echo "10.241.0.0/24" ;;
  "network watcher test-ip-flow"*) echo Deny ;;
  "containerapp job show --name bindersjob --resource-group binders-runs --query id"*) echo "/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob" ;;
esac`)
      const ran = await run(command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await az.calls()
      assert.ok(calls.includes('network vnet create --name binders-runs --resource-group binders-runs --location eastus2 --address-prefixes 10.241.0.0/24 --subnet-name jobs --subnet-prefixes 10.241.0.0/27 -o none'), 'a range clear of the hub’s network and its peers')
      assert.ok(calls.includes('network vnet subnet update --name jobs --vnet-name binders-runs --resource-group binders-runs --delegations Microsoft.App/environments -o none'))
      assert.ok(calls.some((c) => c.startsWith('network vnet peering create --name to-hub --vnet-name binders-runs') && c.includes('--remote-vnet /subscriptions/hubsub-1/resourceGroups/hub-rg/providers/Microsoft.Network/virtualNetworks/hub-vnet')))
      assert.ok(calls.some((c) => c.startsWith('network vnet peering create --name binders-runs-s1 --vnet-name hub-vnet --resource-group hub-rg --subscription hubsub-1')), 'and back, from the hub’s side')
      assert.ok(calls.some((c) => c.startsWith('network watcher test-ip-flow --vm ' + hubVm + ' --direction Inbound --protocol TCP --local 10.100.10.4:4400 --remote 10.241.0.1:50000')))
      assert.match(ran.out, /az network nsg rule create --nsg-name hub-nsg --resource-group hub-rg --subscription hubsub-1 --name AllowBindersRuns .*--source-address-prefixes 10\.241\.0\.0\/24 --destination-address-prefixes 10\.100\.10\.4 --destination-port-ranges 4400/)
      assert.ok(!calls.some((c) => c.startsWith('network nsg rule create')), 'the hub’s firewall is left as it is unless asked')
      assert.ok(calls.some((c) => c.startsWith('containerapp env create --name binders-jobs') && c.includes('--infrastructure-subnet-resource-id /subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.Network/virtualNetworks/binders-runs/subnets/jobs --internal-only true')))
      const job = calls.find((c) => c.startsWith('containerapp job create --name bindersjob'))!
      for (const part of ['--environment binders-jobs', '--trigger-type Manual', '--replica-timeout 28800', '--replica-retry-limit 0', '--image ghcr.io/binders-io/binders-machine:0.1.48', '--workload-profile-name Consumption']) assert.ok(job.includes(part), part)
      assert.ok(calls.some((c) => c.startsWith('role assignment create --assignee-object-id 11111111-2222-3333-4444-555555555555') && c.includes('--role Container Apps Jobs Operator --scope /subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob')))
      assert.ok(!calls.some((c) => c.startsWith('containerapp sessionpool')), 'no session pool: nothing runs between runs')
      await until(async () => (await set.setups.view(code))?.state === 'done', 60_000)
      assert.deepEqual(set.clouds.list().map((c) => [c.id, c.job, c.hubUrl, c.reach]), [['azure:azure-eastus2', '/subscriptions/s1/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob', 'http://10.100.10.4:4400', undefined]])
      assert.equal(set.backends.get('azure:azure-eastus2')?.hubUrl, 'http://10.100.10.4:4400')
    } finally {
      await set.close()
    }
  })

  it('on AWS: MicroVMs in the hub’s VPC, with a group of their own the hub’s may let in', { timeout: 180_000 }, async () => {
    const set = await setUp(azure())
    try {
      ;(set.setups as unknown as { o: { facts: () => Promise<unknown> } }).o.facts = async () => ({ aws: { vpc: 'vpc-0abc', subnet: 'subnet-0hub', groups: ['sg-0hub', 'sg-0other'], ip: '172.31.5.9' } })
      const { script } = await set.setups.start('boss', 'aws', 'eu-west-1', 'machine', 'http://172.31.5.9:4400')
      const aws = await fakeCli('aws', `
case "$*" in
  "sts get-caller-identity"*) echo 123456789012 ;;
  "iam get-role --role-name binders-microvm-run"*) echo "arn:aws:iam::123456789012:role/binders-microvm-run" ;;
  "iam get-role"*) echo "arn:aws:iam::123456789012:role/other" ;;
  "lambda-microvms list-microvm-images"*) echo '{"images":[{"name":"binders-machine","imageArn":"arn:aws:lambda:eu-west-1:123456789012:microvm-image:binders-machine"}]}' ;;
  "lambda-microvms get-microvm-image"*) echo CREATED ;;
  "ec2 describe-security-groups"*) echo None ;;
  "ec2 create-security-group"*) echo sg-0runs ;;
  "lambda-core create-network-connector"*) echo '{"networkConnectorArn":"arn:aws:lambda:eu-west-1:123456789012:network-connector:binders-runs"}' ;;
  "iam create-access-key"*) printf 'AKIAABCDEFGHIJKLMNOP\\tsecret-key-from-aws\\n' ;;
esac`)
      const ran = await run(script.replace('sleep 10', 'true'), aws.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await aws.calls()
      assert.ok(calls.some((c) => c.startsWith('ec2 create-security-group --group-name binders-runs') && c.includes('--vpc-id vpc-0abc')))
      const connector = calls.find((c) => c.startsWith('lambda-core create-network-connector'))!
      assert.ok(connector.includes('"SubnetIds":["subnet-0hub"]') && connector.includes('"SecurityGroupIds":["sg-0runs"]'), connector)
      assert.match(ran.out, /aws ec2 authorize-security-group-ingress --group-id sg-0hub --protocol tcp --port 4400 --source-group sg-0runs/)
      assert.ok(!calls.some((c) => c.startsWith('ec2 authorize-security-group-ingress')), 'the hub’s group is left as it is unless asked')
      assert.ok(!calls.some((c) => c.startsWith('ec2 describe-vpcs')), 'not the default VPC: the hub’s')
    } finally {
      await set.close()
    }
  })

  it('knows where the hub runs from its machine’s own metadata, and asks for nothing secret', async () => {
    const asked: string[] = []
    const onAzure = (async (url: string | URL) => {
      asked.push(String(url))
      return new Response(JSON.stringify({ compute: { resourceId: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm' }, network: { interface: [{ ipv4: { ipAddress: [{ privateIpAddress: '10.0.0.4' }] } }] } }))
    }) as typeof fetch
    assert.deepEqual(await hubFacts(onAzure), { azure: { vm: '/subscriptions/s/resourceGroups/rg/providers/Microsoft.Compute/virtualMachines/vm', ip: '10.0.0.4' } })
    assert.ok(asked.every((a) => !a.includes('identity') && !a.includes('credentials')))
    const values: Record<string, string> = { mac: '0a:1b', 'network/interfaces/macs/0a:1b/vpc-id': 'vpc-0abc', 'network/interfaces/macs/0a:1b/subnet-id': 'subnet-0def', 'network/interfaces/macs/0a:1b/security-group-ids': 'sg-01\nsg-02', 'local-ipv4': '172.31.5.9' }
    const onAws = (async (url: string | URL, init?: RequestInit) => {
      const at = String(url)
      if (at.includes('/metadata/instance')) return new Response('', { status: 404 })
      if (at.endsWith('/latest/api/token') && init?.method === 'PUT') return new Response('imds-token')
      const value = values[at.replace('http://169.254.169.254/latest/meta-data/', '')]
      return value === undefined ? new Response('', { status: 404 }) : new Response(value)
    }) as typeof fetch
    assert.deepEqual(await hubFacts(onAws), { aws: { vpc: 'vpc-0abc', subnet: 'subnet-0def', groups: ['sg-01', 'sg-02'], ip: '172.31.5.9' } })
    assert.deepEqual(await hubFacts((async () => { throw new Error('nowhere') }) as typeof fetch), {})
  })
})
