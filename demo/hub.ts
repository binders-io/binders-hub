import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Actions } from '../hub/src/actions.ts'
import { Auth } from '../hub/src/auth.ts'
import { GitHubConnection } from '../hub/src/githubConnection.ts'
import { Hub } from '../hub/src/hub.ts'
import { MemoryKV } from '../hub/src/kv.ts'
import { MemoryLog } from '../hub/src/log.ts'
import { OptionsStore } from '../hub/src/options.ts'
import { Sealer } from '../hub/src/secrets.ts'
import { buildServer } from '../hub/src/server.ts'
import { Spaces, type Space, type SpaceInfo } from '../hub/src/spaces.ts'
import { SpaceBrain } from '../hub/src/brain/brain.ts'
import { BrainSettingsStore } from '../hub/src/brain/settings.ts'
import { demoBrain } from './brain.ts'
import { Inbox } from '../hub/src/listen/inbox.ts'
import { FirstAnswers } from '../hub/src/brain/first.ts'
import { EndpointAgents } from '../hub/src/agent/endpoint.ts'
import { bigChanges } from './big.ts'
import { startingSeed } from '../shared/seed.ts'
import { demoBinder, demoChanges, demoAgents, demoPeople, demoRepos } from './data.ts'
import type { IndexedRepo } from '../hub/src/repoIndex.ts'
import type { GitHubPoller } from '../hub/src/poller.ts'

// A hub to look at, and nothing else: everything it holds is invented (data.ts) and lives in this process. It reads no
// settings from the environment, so it can't open a real hub's Redis, notes or keys, it listens on this machine only,
// and its GitHub is a port nothing answers on, so no change it records can reach a repo. Its Brain is a few answers
// written down (brain.ts), not a model: nothing it's asked leaves this process.

const nowhere = 'http://127.0.0.1:9'

/** The GitHub App Wrenfield's GitHub reads as having: invented, on the invented example organization, and reaching nothing. */
const demoApp = { name: 'Binders for Wrenfield', slug: 'binders-for-wrenfield', owner: 'example', ownerType: 'Organization' as const, htmlUrl: `${nowhere}/apps/binders-for-wrenfield` }

/**
 * A GitHub that says it's connected, so the screens read as a set-up hub's, and has no way of reaching anything. Wrenfield's
 * reads as having its own app installed on the example organization, reaching the invented repos in data.ts with their
 * topics and custom properties, so Settings → GitHub shows a binder that's set up.
 */
class NoGitHub extends GitHubConnection {
  private readonly wrenfield: boolean
  constructor(...args: ConstructorParameters<typeof GitHubConnection>) {
    super(...args)
    this.wrenfield = args[4] === demoBinder.space
  }

  status() {
    const status = { ...super.status(), server: true, webhooks: true }
    if (!this.wrenfield) return status
    return {
      ...status,
      mode: 'app' as const,
      app: {
        ...demoApp, installations: ['example'], installUrl: `${demoApp.htmlUrl}/installations/new`, hookUrl: undefined, madeLocally: true,
        borrowedFrom: undefined, borrowedAccounts: [], shareable: false, lentTo: [], settingsUrl: `${nowhere}/organizations/example/settings/apps/${demoApp.slug}`,
      },
    }
  }

  installedAccounts() {
    return this.wrenfield ? ['example'] : []
  }

  /** Whoever is signed in can push to every repo here, as nothing is asked of GitHub. */
  async access(...args: Parameters<GitHubConnection['access']>): ReturnType<GitHubConnection['access']> {
    return this.wrenfield ? 'push' : super.access(...args)
  }

  async findRepos(...args: Parameters<GitHubConnection['findRepos']>): ReturnType<GitHubConnection['findRepos']> {
    if (!this.wrenfield) return super.findRepos(...args)
    const keep = args[1]
    const repos: IndexedRepo[] = demoRepos.map((r) => ({ fullName: r.name, private: r.private, description: r.description, topics: r.topics, properties: { team: [r.team] } }))
    return { repos: keep ? repos.filter((r) => keep(r.fullName)) : repos }
  }

  async lists() {
    if (!this.wrenfield) return super.lists()
    const count = demoRepos.length
    return {
      installations: [{ account: 'example', kind: 'Organization' as const, indexed: count, total: count, complete: true, at: new Date().toISOString(), reading: false, failed: false, properties: 'listed' as const }],
      permissionsUrl: `${nowhere}/organizations/example/settings/apps/${demoApp.slug}/permissions`,
    }
  }

  async health(): ReturnType<GitHubConnection['health']> {
    if (!this.wrenfield) return super.health()
    return {
      app: { name: demoApp.name, slug: demoApp.slug, owner: demoApp.owner, ownerType: demoApp.ownerType, url: demoApp.htmlUrl, settingsUrl: `${nowhere}/organizations/example/settings/apps/${demoApp.slug}/permissions` },
      missing: [],
      installations: [{ account: 'example', selection: 'selected' as const, repos: demoRepos.length, url: `${nowhere}/organizations/example/settings/installations/1`, suspended: false, pending: [] }],
    }
  }
}

/** Asking GitHub every minute, as a hub that webhooks can't reach does: what Settings says of GitHub's news. */
const asking = { status: () => ({ mode: 'auto' as const, active: true, everySeconds: 60, webhookHeard: false }), heardWebhook: () => {} } as unknown as GitHubPoller

/** Wrenfield's listeners, and a few things they heard before anyone opened the page: all invented, like the rest. */
async function heardSoFar(inbox: Inbox, owner: string) {
  // Support mail, forwarded by a mail service; the team's Slack channel; a Twilio number read by asking; a status feed.
  const mail = (await inbox.put(owner, undefined, { kind: 'email', name: 'Support mail', mode: 'on', folder: 'From outside' })).listener
  await inbox.say(mail.id, { account: 'support@wrenfield.example' })
  const chat = (await inbox.put(owner, undefined, { kind: 'slack', name: 'Team channel', mode: 'on', from: 'binder', takes: 'all' })).listener
  await inbox.say(chat.id, { account: 'Wrenfield on Slack' })
  const texts = (await inbox.put(owner, undefined, { kind: 'sms', name: 'Support line', mode: 'watch', hearing: 'asked', number: '+15550100123', folder: 'From outside' })).listener
  await inbox.say(texts.id, { account: '+1 555 010 0123 on Twilio' })
  await inbox.put(owner, undefined, { kind: 'feed', name: 'Payments status page', url: 'https://status.example.com/feed', mode: 'watch' })
  await inbox.take(mail.id, [
    { sourceId: 'mail-1', thread: 'mail-1', place: 'support@wrenfield.example', title: 'Can I switch to annual mid-month?', text: 'Hi, we are on the monthly plan and would like to move to annual now. Do we lose what we already paid for this month?', sender: { name: 'Priya at Northwind', address: 'priya@northwind.example' }, url: 'https://mail.example.com/t/1' },
    { sourceId: 'mail-2', thread: 'mail-2', place: 'support@wrenfield.example', title: 'Invoice shows the wrong saving', text: 'Our annual receipt says we saved 10%, but the pricing page says two months free. Which is right?', sender: { name: 'Tom at Baker & Co', address: 'tom@bakerco.example' }, url: 'https://mail.example.com/t/2' },
  ])
  await inbox.take(chat.id, [
    { sourceId: 'chat-1', thread: 'C1:1', place: '#standup', title: 'Beta customers and the annual price', text: 'Reminder from the standup: beta customers keep their discount on annual plans until March. Someone should tell the api agent.', sender: { name: 'Jonas' } },
    { sourceId: 'chat-2', thread: 'C1:1', place: '#standup', text: 'I’ll add it to the api repo’s brief so every agent knows.', sender: { name: 'Lena' } },
  ])
  await inbox.take(texts.id, [{ sourceId: 'SM1', thread: '+15550100987|+15550100123', place: '+1 555 010 0123', text: 'Hi, I was charged twice for the annual plan this morning. Can someone call me back?', sender: { name: '+1 555 010 0987', address: '+15550100987' } }])
}

export async function startDemoHub(port: number, webDir = resolve(import.meta.dirname, '../web/dist'), options: { big?: number; fresh?: boolean } = {}) {
  const files = await mkdtemp(join(tmpdir(), 'binders-demo-'))
  const sealer = new Sealer(randomBytes(32).toString('hex'))
  const kv = new MemoryKV()
  const endpoints = { webUrl: nowhere, apiUrl: nowhere }
  const url = `http://127.0.0.1:${port}`
  // No model is read from the environment: the Brain here is the stand-in, and nothing else.
  const brains = await new BrainSettingsStore(new MemoryKV(), sealer, {}).load()
  brains.useForTests(demoBrain)

  const start = async (id: string, info: SpaceInfo): Promise<Space> => {
    const github = new NoGitHub(new MemoryKV(), sealer, endpoints, {}, id)
    await github.load()
    const hub = new Hub(new MemoryLog())
    // Fresh: as a new hub's first Binder starts, with its welcome note and nothing else (hub/src/main.ts).
    await hub.start(info.personal ? [{ type: 'binder.put', binder: { id: 'notes', name: 'Notes', createdBy: info.personal } }] : options.fresh ? startingSeed(demoPeople[0]) : [...demoChanges(), ...(options.big ? bigChanges(options.big) : [])])
    // Who may change a locked note, as the hub proper says it: the Binder's owners and admins, and the hub's while it has no owner.
    hub.lockManager = (login) => spaces.mayManage(id, login, spaces.hubAdmin(login))
    const actions = new Actions(hub, github)
    const brain = new SpaceBrain({ id, hub, kv: new MemoryKV(), settings: brains, embeds: false })
    brain.start()
    // Listeners can be set up and posted to here. No feed is ever read: this hub reaches nothing.
    const inbox = new Inbox({ hub, kv: new MemoryKV(), sealer, member: (login) => demoPeople.includes(login) })
    // What the Brain makes of the cards waiting on someone: drafted by the stand-in, as everything it says is.
    const first = new FirstAnswers({ hub, settings: brains, kv: new MemoryKV(), place: () => ({ id, name: info.name, brain, url: () => '' }) })
    // A model can be added as an agent here, and tried against the stand-in. None is started: nothing here does an agent's work.
    const modelAgents = new EndpointAgents({ hub, actions, kv: new MemoryKV(), sealer, brain: brains })
    return { id, hub, actions, github, webhooks: undefined as never, filesDir: join(files, id), brain, inbox, first, endpoints: modelAgents, ...(info.personal ? {} : { poller: asking }) }
  }

  const spaces = new Spaces(kv, start)
  await spaces.load({ id: demoBinder.space, name: demoBinder.name, members: demoPeople.map((login, i) => ({ login, role: i ? 'member' : 'owner' })) })
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: demoPeople, orgs: [] }), devLogin: () => true, oauth: () => undefined, endpoints })
  // Maya has connected her GitHub to Wrenfield's app, so the screens read as hers would: the word is a stand-in, never sent
  // anywhere that answers.
  await auth.githubFor(demoPeople[0], demoBinder.space, 'demo')
  // The hub's options at their defaults, as a new hub has them: without them, Who gets in and Agents in Settings couldn't load.
  const hubOptions = await new OptionsStore(new MemoryKV()).load()
  const app = await buildServer(spaces, { auth, options: hubOptions, brain: brains }, { publicUrl: url, webDir })
  await app.listen({ port, host: '127.0.0.1' })

  // The agents show as listening, as they would with their runners on, for as long as this runs.
  const space = spaces.get(demoBinder.space)!
  const hub = space.hub
  if (!options.fresh) await heardSoFar(space.inbox!, demoPeople[0])
  // What was just heard is searchable before anyone looks: the Brain's drafts may rest on it.
  await space.brain!.caughtUp()
  const agentIds = options.fresh ? [] : [...demoAgents, ...(options.big ? Array.from({ length: 16 }, (_, i) => `agent-${i + 1}`) : [])]
  for (const agent of agentIds) hub.touch(agent, 1)
  const listening = setInterval(() => { for (const agent of agentIds) hub.touch(agent) }, 30_000)

  return {
    /** Wrenfield's hub, for a script that wants changes to land while a page is open. */
    hub,
    /** The same hub's actions, so a script can drive an agent's turn as its runner would. */
    actions: space.actions,
    url,
    /** The address to open, signed in or at the sign-in screen, which takes any name. */
    binder: `${url}/${demoBinder.space}/`,
    stop: async () => {
      clearInterval(listening)
      await app.close()
      await rm(files, { recursive: true, force: true })
    },
  }
}

// `npm run hub [port] [--big cards | --fresh]`: runs until stopped, to click around in or record; --big makes Wrenfield a
// binder used for months (big.ts), to measure the web app at that size; --fresh makes it a new hub's first Binder, to see
// what someone starting out sees.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bigAt = process.argv.indexOf('--big')
  const hub = await startDemoHub(Number(process.argv[2] ?? 4480), undefined, bigAt > 0 ? { big: Number(process.argv[bigAt + 1] ?? 600) } : { fresh: process.argv.includes('--fresh') })
  console.log(`A demo hub, all invented and gone when it stops, at ${hub.binder}\nSign in as ${demoPeople[0]}.`)
  // --live N: its agents keep working, N steps a second between them, as a busy binder's do: to see and measure the
  // web app while things change under it.
  const liveAt = process.argv.indexOf('--live')
  if (liveAt > 0) {
    const tools = ['Read', 'Edit', 'Bash', 'Grep']
    let turn = 0
    setInterval(() => {
      const working = hub.hub.state.cards.filter((c) => c.stage === 'working' && c.agentId)
      if (!working.length) return
      const card = working[turn++ % working.length]
      const tool = tools[turn % tools.length]
      void hub.actions.progress(card.agentId!, card.id, { doing: `${tool === 'Bash' ? 'Running' : 'Reading'} step ${turn}`, progress: ((turn * 7) % 95) / 100, steps: [{ tool, text: `src/step-${turn % 50}.ts`, ...(tool === 'Bash' ? { result: `${turn % 30} passed` } : {}) }] }).catch(() => undefined)
    }, 1000 / Number(process.argv[liveAt + 1] ?? 4))
  }
  const stop = () => void hub.stop().then(() => process.exit(0))
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}
