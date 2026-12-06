import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { AddressInfo } from 'node:net'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces, type Member, type Space } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { Inbox } from '../src/listen/inbox.ts'
import { Askers } from '../src/listen/askers.ts'
import { forgetSlackNames, heardInSlack, slackManifest, slackSigned, slackWords } from '../src/listen/slack.ts'
import { seed } from './helpers.ts'

const people: Member[] = [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }]
const realFetch = globalThis.fetch

/** Slack's API, as the tests have it answer: by method. Anything else the hub asks for fails the test. */
function slackAnswers(answers: Record<string, unknown>) {
  const asked: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const address = String(input instanceof Request ? input.url : input)
    if (!address.startsWith('https://slack.com/api/')) return realFetch(input, init)
    const method = address.slice('https://slack.com/api/'.length)
    asked.push(`${method} ${String(init?.body ?? '')}`)
    if (!(method in answers)) throw new Error(`Slack wasn’t expected to be asked ${method}`)
    return new Response(JSON.stringify(answers[method]), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return asked
}

afterEach(() => {
  globalThis.fetch = realFetch
  forgetSlackNames()
})

/** A post as Slack signs it, at a time. */
const signed = (secret: string, body: string, at = Math.floor(Date.now() / 1000)) => ({ 'x-slack-request-timestamp': String(at), 'x-slack-signature': `v0=${createHmac('sha256', secret).update(`v0:${at}:${body}`).digest('hex')}` })

describe('Slack’s signature', () => {
  it('is taken when it’s of the body with the app’s secret, and fresh', () => {
    const raw = Buffer.from('{"type":"event_callback"}')
    const now = Date.parse('2026-12-05T09:00:00Z')
    const at = now / 1000
    assert.equal(slackSigned('s3cret', { raw, headers: signed('s3cret', raw.toString(), at) }, now), true)
    assert.equal(slackSigned('other', { raw, headers: signed('s3cret', raw.toString(), at) }, now), false)
    assert.equal(slackSigned('s3cret', { raw: Buffer.from('{"type":"tampered"}'), headers: signed('s3cret', raw.toString(), at) }, now), false)
    assert.equal(slackSigned('s3cret', { raw, headers: signed('s3cret', raw.toString(), at - 301) }, now), false, 'older than five minutes')
    assert.equal(slackSigned('s3cret', { raw, headers: {} }, now), false)
  })
})

describe('what Slack says', () => {
  it('reads as words: people, channels, links and escapes', async () => {
    const names = async (kind: 'user' | 'channel', id: string) => (kind === 'user' ? ({ U1: 'Ana Lima' } as Record<string, string>)[id] : ({ C9: '#ops' } as Record<string, string>)[id])
    const text = 'Hi <@U1> and <@U2|bo>, see <#C9> and <#C8|general>. <!here> <https://status.example.com|status> <https://example.com> <mailto:a@example.com|a@example.com> 1 &lt; 2 &amp;&amp; <!subteam^S1|@oncall>'
    assert.equal(await slackWords(text, names), 'Hi @Ana Lima and @bo, see #ops and #general. @here status (https://status.example.com) https://example.com a@example.com 1 < 2 && @oncall')
  })

  it('is one thing heard for each message, named so a mention and its message are heard once', async () => {
    const message = { type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', text: 'The export is broken <@UBOT>', ts: '1764925200.000100' }
    const body = (event: object) => ({ team_id: 'T1', event })
    const site = { takes: 'all' as const, site: 'https://acme.slack.com' }
    const [one] = await heardInSlack(body(message), site, undefined)
    assert.deepEqual(one, { sourceId: 'T1:C1:1764925200.000100', thread: 'C1:1764925200.000100', at: '2025-12-05T09:00:00.000Z', sender: { name: 'U1', address: 'slack:U1' }, text: 'The export is broken @UBOT', url: 'https://acme.slack.com/archives/C1/p1764925200000100' })
    // A mention is the same message: heard once, as the message, when it takes everything.
    assert.deepEqual(await heardInSlack(body({ ...message, type: 'app_mention' }), site, undefined), [])
    assert.equal((await heardInSlack(body({ ...message, type: 'app_mention' }), { takes: 'mentions' }, undefined)).length, 1)
    assert.deepEqual(await heardInSlack(body(message), { takes: 'mentions' }, undefined), [], 'only mentions')
    assert.equal((await heardInSlack(body({ ...message, channel_type: 'im' }), { takes: 'mentions' }, undefined))[0].place, 'a direct message')
    for (const subtype of ['message_changed', 'message_deleted', 'channel_join', 'channel_topic']) assert.deepEqual(await heardInSlack(body({ ...message, subtype }), site, undefined), [], subtype)
    const reply = (await heardInSlack(body({ ...message, ts: '1764925300.000200', thread_ts: '1764925200.000100' }), site, undefined))[0]
    assert.equal(reply.thread, 'C1:1764925200.000100')
    assert.equal(reply.url, 'https://acme.slack.com/archives/C1/p1764925300000200?thread_ts=1764925200.000100&cid=C1')
    const bot = (await heardInSlack(body({ ...message, user: undefined, bot_id: 'B1', subtype: 'bot_message', bot_profile: { name: 'Pager' } }), site, undefined))[0]
    assert.deepEqual(bot.sender, { name: 'Pager', bot: true })
    const file = (await heardInSlack(body({ ...message, subtype: 'file_share', text: '', files: [{ name: 'trace.log', permalink: 'https://acme.slack.com/files/U1/F1/trace.log' }] }), site, undefined))[0]
    assert.equal(file.text, 'Attached: trace.log (https://acme.slack.com/files/U1/F1/trace.log)')
  })

  it('says who and where through the bot token, asked once', async () => {
    const asked = slackAnswers({ 'users.info': { ok: true, user: { profile: { real_name: 'Ana Lima' } } }, 'conversations.info': { ok: true, channel: { name: 'support' } } })
    const message = { type: 'message', channel: 'C1', user: 'U1', text: 'One', ts: '1764925200.000100' }
    const [one] = await heardInSlack({ team_id: 'T1', event: message }, { takes: 'all' }, 'xoxb-1')
    const [two] = await heardInSlack({ team_id: 'T1', event: { ...message, ts: '1764925201.000100' } }, { takes: 'all' }, 'xoxb-1')
    assert.deepEqual([one.sender?.name, one.place, two.sender?.name, two.place], ['Ana Lima', '#support', 'Ana Lima', '#support'])
    assert.equal(asked.length, 2)
  })
})

describe('the app a hub makes on Slack', () => {
  it('posts to the listener’s address when told, and opens a line when asked', () => {
    const told = slackManifest({ name: 'Team chat', hearing: 'told' }, 'https://hub.example.com/webhooks/in/acme/listener-1')
    assert.equal(told.settings.event_subscriptions.request_url, 'https://hub.example.com/webhooks/in/acme/listener-1')
    assert.equal(told.settings.socket_mode_enabled, false)
    assert.ok(told.oauth_config.scopes.bot.includes('channels:history'))
    const asked = slackManifest({ name: 'Team chat', hearing: 'asked' }, undefined)
    assert.equal('request_url' in asked.settings.event_subscriptions, false)
    assert.equal(asked.settings.socket_mode_enabled, true)
  })
})

async function setUp() {
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const auth = new Auth(kv, sealer, { github: () => undefined, allowed: () => ({ users: [], orgs: [] }), devLogin: () => true })
  await kv.set('spaces', JSON.stringify([{ id: 'acme', name: 'Acme', createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'hub', members: people }]))
  const made: Record<string, Space> = {}
  const make = async (id: string): Promise<Space> => {
    const github = new GitHubConnection(new MemoryKV(), sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, { webhookSecret: `shh-${id}` }, id)
    const hub = new Hub(new MemoryLog())
    await hub.start([...seed(), { type: 'binder.put', binder: { id: 'b1', name: 'Server', repos: ['acme/web'] } }])
    const own = new MemoryKV()
    const inbox = new Inbox({ hub, kv: own, sealer, member: (login) => !!spaces.roleOf(id, login) })
    made[id] = { id, hub, actions: new Actions(hub, github), github, webhooks: new Webhooks(hub, new Actions(hub, github)), inbox, askers: new Askers({ inbox, kv: own }) }
    return made[id]
  }
  const spaces = await new Spaces(kv, make).load({ id: 'acme', name: 'Acme', members: people })
  const app = await buildServer(spaces, { auth }, { publicUrl: 'http://hub.test', admins: [] })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const as = async (login: string) => {
    const signedIn = await realFetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
    const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
    return async (method: string, path: string, body?: unknown) => {
      const response = await realFetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': 'acme', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined }
    }
  }
  const post = async (path: string, body: string, headers: Record<string, string> = {}) => {
    const response = await realFetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
    return { status: response.status, text: await response.text() }
  }
  return { as, post, space: () => made.acme, close: async () => { made.acme?.askers?.stop(); await app.close() } }
}

describe('a Slack listener, over the hub’s API', () => {
  it('answers Slack’s check of its address before it has a secret, and nothing else', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'slack', name: 'Team chat', mode: 'on' })).body
      assert.equal(listener.address, `http://hub.test/webhooks/in/acme/${listener.id}`)
      assert.equal(listener.manifest.settings.event_subscriptions.request_url, listener.address)
      const address = `/webhooks/in/acme/${listener.id}`
      assert.deepEqual(await set.post(address, JSON.stringify({ type: 'url_verification', challenge: 'abc123' })), { status: 200, text: 'abc123' })
      assert.equal((await set.post(address, JSON.stringify({ type: 'event_callback', team_id: 'T1', event: { type: 'message', channel: 'C1', user: 'U1', text: 'Hi', ts: '1.2' } }))).status, 404)
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /signing secret/)
    } finally {
      await set.close()
    }
  })

  it('files what Slack signs, answers at once, and says when a post isn’t Slack’s', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'slack', name: 'Team chat', mode: 'on', from: 'binder' })).body
      assert.deepEqual((await ana('PUT', `/api/listen/${listener.id}/keys`, { signingSecret: 's3cret' })).body, { keys: ['signingSecret'] })
      const address = `/webhooks/in/acme/${listener.id}`
      const event = (ts: string, text: string, thread?: string) => JSON.stringify({ type: 'event_callback', team_id: 'T1', event_id: `Ev${ts}`, event: { type: 'message', channel: 'C1', channel_type: 'channel', user: 'U1', text, ts, ...(thread ? { thread_ts: thread } : {}) } })
      const first = event('1764925200.000100', 'The export is broken')
      assert.deepEqual(await set.post(address, first, signed('s3cret', first)), { status: 200, text: '' })
      const reply = event('1764925260.000200', 'Since this morning', '1764925200.000100')
      assert.equal((await set.post(address, reply, signed('s3cret', reply))).status, 200)
      await new Promise((done) => setTimeout(done, 30))
      const notes = set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id)
      assert.equal(notes.length, 1)
      assert.match(notes[0].text, /The export is broken[\s\S]*---[\s\S]*Since this morning/)
      assert.equal(notes[0].from!.strength, 'heard')
      // Slack sends it again when it thinks it wasn't heard: it's heard once.
      assert.equal((await set.post(address, first, { ...signed('s3cret', first), 'x-slack-retry-num': '1' })).status, 200)
      assert.equal((await set.post(address, first, signed('wrong', first))).status, 404)
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /wasn’t signed with the app’s signing secret/)
      // A post that's Slack's again says it hears.
      const third = event('1764925400.000300', 'Fixed?')
      assert.equal((await set.post(address, third, signed('s3cret', third))).status, 200)
      assert.equal(set.space().inbox!.listener(listener.id)!.failing, undefined)
    } finally {
      await set.close()
    }
  })

  it('keeps its keys to whoever may change them, and checks them with Slack', async () => {
    const set = await setUp()
    try {
      const [ana, cy] = await Promise.all([set.as('ana'), set.as('cy')])
      const { listener } = (await ana('POST', '/api/listen', { kind: 'slack', name: 'Team chat' })).body
      assert.equal((await cy('PUT', `/api/listen/${listener.id}/keys`, { signingSecret: 'x' })).status, 422)
      assert.equal((await cy('POST', `/api/listen/${listener.id}/check`)).status, 422)
      const missing = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.equal(missing.ok, false)
      assert.match(missing.line, /signing secret/)
      await ana('PUT', `/api/listen/${listener.id}/keys`, { signingSecret: 's3cret', botToken: 'xoxb-secret-token' })
      slackAnswers({ 'auth.test': { ok: true, team: 'Acme', url: 'https://acme.slack.com/' } })
      const checked = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([checked.ok, checked.account, checked.listener.site, checked.listener.failing], [true, 'Acme on Slack', 'https://acme.slack.com', undefined])
      const listed = await ana('GET', '/api/listen')
      assert.deepEqual(listed.body.listeners[0].keys, ['botToken', 'signingSecret'])
      assert.ok(!JSON.stringify(listed.body).includes('xoxb-secret-token'), 'a key is never said back')
      assert.equal((await cy('GET', '/api/listen')).body.listeners[0].keys, undefined, 'nor which keys, to someone who can’t change them')
      slackAnswers({ 'auth.test': { ok: false, error: 'invalid_auth' } })
      const refused = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([refused.ok, refused.line], [false, 'Slack doesn’t take the bot token: copy it again from the app’s settings.'])
    } finally {
      await set.close()
    }
  })

  it('has no address when the hub asks Slack instead', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'slack', name: 'Team chat', hearing: 'asked', mode: 'on' })).body
      assert.equal(listener.address, undefined)
      assert.equal(listener.manifest.settings.socket_mode_enabled, true)
      assert.equal((await set.post(`/webhooks/in/acme/${listener.id}`, JSON.stringify({ type: 'url_verification', challenge: 'x' }))).status, 404)
    } finally {
      await set.close()
    }
  })
})
