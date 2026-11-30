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
import { CloudStore, type CloudConfig } from '../src/cloud/store.ts'
import { CloudSetups, awsAccount, azureScope } from '../src/cloud/setup.ts'
import { removeCloudflare } from '../src/cloud/cloudflare.ts'
import { oneSpace, until } from './helpers.ts'

// A cloud removed with its cleanup: what its setup made in the cloud deleted there too, not only forgotten by the hub.
// Azure and AWS by a line for the cloud's own shell, which reports to the hub as a setup does; Cloudflare by the hub
// with a token. While it's being removed, no run goes to it, and it can be kept after all.

const sub = '11111111-2222-3333-4444-555555555555'
const at = '2026-11-30T00:00:00.000Z'
const aci: CloudConfig = { id: 'azure:azure-eastus', kind: 'azure', name: 'Azure eastus', group: `/subscriptions/${sub}/resourceGroups/binders-runs`, region: 'eastus', identity: 'principal', tenant: 't1', clientId: 'app-1', reach: 'hub', addedBy: 'boss', addedAt: at }
const jobs: CloudConfig = { id: 'azure:azure-eastus2', kind: 'azure', name: 'Azure eastus2', job: `/subscriptions/${sub}/resourceGroups/binders-runs/providers/Microsoft.App/jobs/bindersjob`, identity: 'managed', reach: 'machine', addedBy: 'boss', addedAt: at }
const aws = (region: string): CloudConfig => ({ id: `aws:aws-${region}`, kind: 'aws', name: `AWS ${region}`, region, image: `arn:aws:lambda:${region}:123456789012:microvm-image:binders-machine`, role: 'arn:aws:iam::123456789012:role/binders-microvm-run', addedBy: 'boss', addedAt: at })
const cloudflare: CloudConfig = { id: 'cloudflare:cloudflare', kind: 'cloudflare', name: 'Cloudflare', endpoint: 'https://binders-machines.acme.workers.dev', addedBy: 'boss', addedAt: at }

/** The hub with these clouds kept, as setups left them, and a way to ask it as its admin. */
async function setUp(clouds: CloudConfig[], options: { fetch?: typeof fetch } = {}) {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  await kv.set('cloud-clouds', JSON.stringify(clouds))
  for (const c of clouds) if (c.identity !== 'managed') await kv.set(`cloud-cloud-secret:${c.id}`, sealer.seal(c.kind === 'aws' ? JSON.stringify({ accessKeyId: 'AKIAEXAMPLE000000000', secretAccessKey: 'x' }) : 'secret-1234567890abcdef'))
  const github = new GitHubConnection(kv, sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' })
  const auth = new Auth(kv, sealer, { github: () => github.signIn(), allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  const hub = new Hub(new MemoryLog())
  await hub.start([{ type: 'binder.put', binder: { id: 'acme', name: 'Acme' } }])
  const actions = new Actions(hub, github)
  const backends = new Backends()
  const store = await new CloudStore({ kv, sealer, backends, ...(options.fetch ? { fetch: options.fetch } : {}) }).load()
  const setups = new CloudSetups({ kv, clouds: store, publicUrl: 'http://placeholder', image: 'ghcr.io/binders-io/binders-machine:0.1.48', facts: async () => ({ azure: { vm: `/subscriptions/${sub}/resourceGroups/hub/providers/Microsoft.Compute/virtualMachines/hub-vm`, ip: '10.0.0.4' } }), connecting: { tries: 2, waitMs: 10 } })
  const app = await buildServer(oneSpace(kv, { hub, actions, github, webhooks: new Webhooks(hub, actions) }), { auth, backends, clouds: store, setups }, { publicUrl: 'http://hub.test', admins: ['boss'] })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  ;(setups as unknown as { o: { publicUrl: string } }).o.publicUrl = url
  const signedIn = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login: 'boss' }) })
  const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
  const call = async (method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
    const text = await answer.text()
    return { status: answer.status, body: text ? JSON.parse(text) : undefined }
  }
  return { url, setups, store, backends, call, close: () => app.close() }
}

/** A stand-in for a cloud's CLI on PATH: each call recorded, answered by the case script given ($state counts calls). */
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

describe('a cloud removed with its cleanup', () => {
  it('knows an Azure cloud’s subscription and group, and an AWS cloud’s account, from what its setup kept', () => {
    assert.deepEqual(azureScope(aci), { subscription: sub, group: 'binders-runs' })
    assert.deepEqual(azureScope(jobs), { subscription: sub, group: 'binders-runs' })
    assert.deepEqual(azureScope({ endpoint: `https://eastus.dynamicsessions.io/subscriptions/${sub}/resourceGroups/rg-pool/sessionPools/p` }), { subscription: sub, group: 'rg-pool' })
    assert.equal(awsAccount(aws('us-east-1')), '123456789012')
  })

  it('on Azure: a line that deletes the resource group and the service principal made for the hub; the hub forgets the cloud, and no run goes to it meanwhile', { timeout: 180_000 }, async () => {
    const set = await setUp([aci])
    try {
      assert.ok(set.backends.get(aci.id), 'a backend before')
      const started = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(aci.id)}/teardown`)
      assert.equal(started.status, 200, JSON.stringify(started.body))
      assert.equal(started.body.open, 'https://shell.azure.com/bash')
      assert.match(started.body.script, new RegExp(`SUBSCRIPTION='${sub}'`))
      assert.match(started.body.script, /RG='binders-runs'/)
      assert.match(started.body.script, /CLIENT_ID='app-1'/)
      assert.match(started.body.script, /HUB_VM=''/, 'containers the hub reaches had no network peered with its own')
      assert.ok(!/__[A-Z_]+__/.test(started.body.script), 'every value filled in')
      assert.equal(set.backends.get(aci.id), undefined, 'no run goes to it while it’s being removed')
      assert.ok(set.store.list()[0]!.removing, 'it says so')
      const az = await fakeCli('az', `
case "$*" in
  "account list"*) echo "${sub}" ;;
  "account show"*) echo "Contoso" ;;
  "group exists"*) echo true ;;
  "ad app show"*) exit 0 ;;
esac`)
      const ran = await run(started.body.command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await az.calls()
      assert.ok(calls.includes(`account set --subscription ${sub}`))
      assert.ok(calls.includes('group delete --name binders-runs --yes -o none'))
      assert.ok(calls.includes('ad app delete --id app-1 -o none'))
      assert.ok(!calls.some((c) => c.startsWith('network')), 'nothing of the hub’s network touched')
      await until(async () => (await set.setups.view(started.body.code))?.state === 'done', 20_000)
      assert.deepEqual(set.store.list(), [], 'forgotten by the hub')
      assert.match((await set.setups.view(started.body.code))!.steps.at(-1)!.text, /deleted, and the hub has forgotten the cloud/)
    } finally {
      await set.close()
    }
  })

  it('on Azure: a group, network and service principal another cloud on the hub shares stay, and so does the hub’s firewall rule', { timeout: 180_000 }, async () => {
    const set = await setUp([jobs, aci, { ...aci, id: 'azure:azure-westeurope', name: 'Azure westeurope', group: `/subscriptions/99999999-2222-3333-4444-555555555555/resourceGroups/binders-runs` }])
    try {
      const shared = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(aci.id)}/teardown`)
      assert.match(shared.body.script, /KEEP_GROUP='1'/, 'the job’s cloud is in the same group')
      assert.match(shared.body.script, /KEEP_RULE='1'/)
      assert.match(shared.body.script, /CLIENT_ID='app-1'/, 'its own service principal still goes')
      const az = await fakeCli('az', `
case "$*" in
  "account list"*) echo "${sub}" ;;
  "account show"*) echo "Contoso" ;;
  "group exists"*) echo true ;;
  "ad app show"*) exit 0 ;;
esac`)
      const ran = await run(shared.body.command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await az.calls()
      assert.ok(!calls.some((c) => c.startsWith('group delete')), 'the group another cloud is in stays')
      assert.ok(calls.includes('ad app delete --id app-1 -o none'))
      assert.match(ran.out, /Keeping the resource group binders-runs: another Azure cloud on the hub is in it/)
      await until(() => set.store.list().length === 2, 20_000)
      const job = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(jobs.id)}/teardown`)
      assert.match(job.body.script, /KEEP_GROUP='0'/, 'the last cloud in the group takes it')
      assert.match(job.body.script, /KEEP_RULE='0'/, 'no other job needs the rule')
    } finally {
      await set.close()
    }
  })

  it('on Azure with a job: the peering it made on the hub’s network and its firewall rule go too', { timeout: 180_000 }, async () => {
    const set = await setUp([jobs])
    try {
      const started = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(jobs.id)}/teardown`)
      assert.match(started.body.script, /HUB_VM='\/subscriptions\/.*\/virtualMachines\/hub-vm'/)
      assert.match(started.body.script, /CLIENT_ID=''/, 'the hub’s own identity: no service principal to delete')
      const az = await fakeCli('az', `
case "$*" in
  "account list"*) echo "${sub}" ;;
  "account show"*) echo "Contoso" ;;
  "vm show --ids"*"--query"*) echo "/subscriptions/${sub}/resourceGroups/hub/providers/Microsoft.Network/networkInterfaces/nic" ;;
  "vm show --ids"*) exit 0 ;;
  "network nic show --ids"*"subnet.id"*) echo "/subscriptions/${sub}/resourceGroups/hub/providers/Microsoft.Network/virtualNetworks/hub-vnet/subnets/default" ;;
  "network nic show --ids"*"networkSecurityGroup"*) echo "/subscriptions/${sub}/resourceGroups/hub/providers/Microsoft.Network/networkSecurityGroups/hub-nsg" ;;
  "network vnet peering list"*) echo "binders-runs-11111111" ;;
  "network nsg rule show"*) exit 0 ;;
  "group exists"*) echo false ;;
esac`)
      const ran = await run(started.body.command, az.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await az.calls()
      assert.ok(calls.some((c) => c.startsWith('network vnet peering delete --name binders-runs-11111111 --vnet-name hub-vnet --resource-group hub')), calls.join('\n'))
      assert.ok(calls.some((c) => c.startsWith('network nsg rule delete --nsg-name hub-nsg --resource-group hub') && c.includes('--name AllowBindersRuns')))
      assert.ok(!calls.some((c) => c.startsWith('group delete')), 'a group already gone isn’t deleted again')
      await until(() => set.store.list().length === 0, 20_000)
    } finally {
      await set.close()
    }
  })

  it('on AWS: its MicroVMs ended, the connector, image, group and its rule, and the bucket deleted; the account’s roles and user kept while another AWS cloud uses it', { timeout: 180_000 }, async () => {
    const set = await setUp([aws('us-east-1'), aws('eu-west-1')])
    try {
      const started = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent('aws:aws-us-east-1')}/teardown`)
      assert.equal(started.status, 200, JSON.stringify(started.body))
      assert.match(started.body.open, /us-east-1\.console\.aws\.amazon\.com\/cloudshell/)
      assert.match(started.body.script, /ACCOUNT_WANTED='123456789012'/)
      assert.match(started.body.script, /KEEP_IAM='1'/)
      const cli = await fakeCli('aws', `
case "$*" in
  "sts get-caller-identity"*) echo 123456789012 ;;
  "lambda-microvms list-microvm-images"*) echo '{"items":[{"name":"binders-machine","imageArn":"arn:aws:lambda:us-east-1:123456789012:microvm-image:binders-machine"}]}' ;;
  "lambda-microvms list-microvms"*) echo '{"items":[{"microvmId":"vm-1","state":"RUNNING","imageArn":"arn:aws:lambda:us-east-1:123456789012:microvm-image:binders-machine"},{"microvmId":"vm-0","state":"TERMINATED","imageArn":"arn:aws:lambda:us-east-1:123456789012:microvm-image:binders-machine"}]}' ;;
  "lambda-core list-network-connectors"*) if grep -q deleted "$state"; then echo '{"networkConnectors":[]}'; else echo '{"networkConnectors":[{"name":"binders-runs","state":"ACTIVE"}]}'; fi ;;
  "lambda-core delete-network-connector"*) echo deleted >> "$state" ;;
  "ec2 describe-security-groups --filters Name=group-name"*) echo sg-1 ;;
  "ec2 describe-security-groups --filters Name=ip-permission.group-id,Values=sg-1"*) echo sg-hub ;;
  "ec2 describe-security-group-rules --filters Name=group-id,Values=sg-hub"*) echo sgr-1 ;;
  "s3api head-bucket"*) exit 0 ;;
esac`)
      const ran = await run(started.body.command, cli.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await cli.calls()
      assert.ok(calls.includes('lambda-microvms terminate-microvm --microvm-identifier vm-1'))
      assert.ok(!calls.includes('lambda-microvms terminate-microvm --microvm-identifier vm-0'), 'one already ended isn’t ended again')
      assert.ok(calls.includes('lambda-core delete-network-connector --identifier binders-runs'))
      assert.ok(calls.includes('lambda-microvms delete-microvm-image --image-identifier arn:aws:lambda:us-east-1:123456789012:microvm-image:binders-machine'))
      assert.ok(calls.includes('ec2 revoke-security-group-ingress --group-id sg-hub --security-group-rule-ids sgr-1'))
      assert.ok(calls.includes('ec2 delete-security-group --group-id sg-1'))
      assert.ok(calls.includes('s3 rb s3://binders-runs-123456789012-us-east-1 --force'))
      assert.ok(!calls.some((c) => c.startsWith('iam ')), 'the account’s roles and user stay for the other region')
      await until(() => set.store.list().length === 1, 20_000)
      assert.equal(set.store.list()[0]!.id, 'aws:aws-eu-west-1')
    } finally {
      await set.close()
    }
  })

  it('on AWS, the last cloud in its account: the roles and the hub’s IAM user and keys go too; another account’s shell is refused', { timeout: 180_000 }, async () => {
    const set = await setUp([aws('us-east-1')])
    try {
      const started = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent('aws:aws-us-east-1')}/teardown`)
      assert.match(started.body.script, /KEEP_IAM='0'/)
      const wrong = await fakeCli('aws', `case "$*" in "sts get-caller-identity"*) echo 999999999999 ;; esac`)
      const refused = await run(started.body.command, wrong.dir)
      assert.equal(refused.code, 1)
      assert.match(refused.out, /signed in to account 999999999999, and the cloud is in 123456789012/)
      const cli = await fakeCli('aws', `
case "$*" in
  "sts get-caller-identity"*) echo 123456789012 ;;
  "lambda-microvms list-microvm-images"*) echo '{"items":[]}' ;;
  "lambda-core list-network-connectors"*) echo '{"networkConnectors":[]}' ;;
  "iam get-user"*) exit 0 ;;
  "iam list-access-keys"*) echo AKIA1 ;;
  "iam list-user-policies"*) echo binders-runs ;;
  "iam get-role"*) exit 0 ;;
  "iam list-role-policies"*) echo read-image ;;
  "iam list-attached-role-policies"*) echo arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole ;;
  "s3api head-bucket"*) exit 1 ;;
esac`)
      const ran = await run(started.body.command, cli.dir)
      assert.equal(ran.code, 0, ran.out)
      const calls = await cli.calls()
      for (const want of ['iam delete-access-key --user-name binders-hub-runs --access-key-id AKIA1', 'iam delete-user --user-name binders-hub-runs', 'iam delete-role --role-name binders-microvm-build', 'iam delete-role --role-name binders-microvm-run', 'iam delete-role --role-name binders-microvm-network']) assert.ok(calls.includes(want), want)
      assert.ok(!calls.some((c) => c.startsWith('s3 rb')), 'no bucket, nothing to delete')
      await until(() => set.store.list().length === 0, 20_000)
    } finally {
      await set.close()
    }
  })

  it('kept after all: it takes runs again, as it was', async () => {
    const set = await setUp([aci])
    try {
      await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(aci.id)}/teardown`)
      assert.equal(set.backends.get(aci.id), undefined)
      const kept = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(aci.id)}/keep`)
      assert.equal(kept.status, 200)
      assert.ok(set.backends.get(aci.id), 'a backend again')
      assert.equal(set.store.list()[0]!.removing, undefined)
    } finally {
      await set.close()
    }
  })

  it('on Cloudflare: the hub deletes the container application and the Worker with a token, then forgets the cloud', async () => {
    const asked: string[] = []
    const api = (async (url: string | URL, init?: RequestInit) => {
      const at = String(url).replace('https://api.cloudflare.com/client/v4', '')
      asked.push(`${init?.method ?? 'GET'} ${at}`)
      const ok = (result: unknown) => new Response(JSON.stringify({ success: true, result }))
      if (at.startsWith('/accounts?')) return ok([{ id: 'acc-1', name: 'Acme' }, { id: 'acc-2', name: 'Other' }])
      if (at === '/accounts/acc-1/containers/applications' && !init?.method) return ok([{ id: 'app-9', name: 'binders-machines' }])
      if (at === '/accounts/acc-2/containers/applications') return ok([])
      if (at === '/accounts/acc-1/workers/scripts/binders-machines/settings') return ok({})
      if (at === '/accounts/acc-2/workers/scripts/binders-machines/settings') return new Response(JSON.stringify({ success: false, errors: [{ message: 'not found' }] }), { status: 404 })
      if (init?.method === 'DELETE') return ok(null)
      return new Response(JSON.stringify({ success: false, errors: [{ message: `unexpected ${at}` }] }), { status: 404 })
    }) as typeof fetch
    const said: string[] = []
    const done = await removeCloudflare({ token: 'cf-token-1234567890abcdef', fetch: api, say: (line) => { said.push(line) } })
    assert.equal(done.accounts, 1)
    assert.ok(asked.includes('DELETE /accounts/acc-1/containers/applications/app-9'))
    assert.ok(asked.includes('DELETE /accounts/acc-1/workers/scripts/binders-machines?force=true'))
    assert.ok(!asked.some((a) => a.startsWith('DELETE /accounts/acc-2')), 'an account without it is left alone')
    assert.deepEqual(said, ['Deleting the container application binders-machines in Acme', 'Deleting the Worker binders-machines and its Durable Objects in Acme'])
  })

  it('refuses a Cloudflare cleanup without a token, and removes a cloud of no account of its own at once', async () => {
    const set = await setUp([cloudflare])
    try {
      const noToken = await set.call('POST', `/api/cloud/clouds/${encodeURIComponent(cloudflare.id)}/teardown`, {})
      assert.equal(noToken.status, 422)
      assert.match(noToken.body.error, /Paste a token like the one it was set up with/)
      assert.ok(set.backends.get(cloudflare.id), 'nothing changed')
      const unknown = await set.call('POST', '/api/cloud/clouds/aws%3Anowhere/teardown')
      assert.match(unknown.body.error, /isn’t on this hub/)
    } finally {
      await set.close()
    }
  })
})
