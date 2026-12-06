import { describe, it } from 'node:test'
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
import { heardInTeams, teamsAnswer, teamsSigned, teamsWords, tokenBytes } from '../src/listen/teams.ts'
import type { Outcome } from '../../shared/listen.ts'
import { seed } from './helpers.ts'

const people: Member[] = [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }]

/** A security token as Teams makes one: 32 bytes, as base64. */
const token = Buffer.from('acme-outgoing-webhook-token-0001').toString('base64')
const other = Buffer.from('acme-outgoing-webhook-token-0002').toString('base64')
/** A post as Teams signs it. */
const signed = (key: string, body: string) => ({ authorization: `HMAC ${createHmac('sha256', Buffer.from(key, 'base64')).update(body).digest('base64')}` })

const channel = '19:a1b2c3d4e5f60718@thread.tacv2'
const first = '1796461200000'
/** A message to the webhook, as Teams posts it: in a thread that `root` started (its own, when it's the first). */
const activity = (id: string, text: string, root = id, more: Record<string, unknown> = {}) => ({
  type: 'message',
  id,
  timestamp: new Date(Number(id)).toISOString(),
  text,
  from: { id: '29:1invented-user-id', name: 'Ana Lima', aadObjectId: '00000000-0000-4000-8000-0000000000a1' },
  conversation: { id: `${channel};messageid=${root}` },
  channelData: { teamsChannelId: channel, teamsTeamId: '19:f6e5d4c3b2a10987@thread.tacv2', channel: { id: channel, name: 'Support' }, team: { id: '19:f6e5d4c3b2a10987@thread.tacv2', name: 'Acme' } },
  ...more,
})

describe('Teams’ signature', () => {
  it('is taken when it’s of the body, made with the webhook’s token', () => {
    const raw = Buffer.from(JSON.stringify(activity(first, '<at>Binders</at> Hi')))
    assert.equal(teamsSigned(token, { raw, headers: signed(token, raw.toString()) }), true)
    assert.equal(teamsSigned(other, { raw, headers: signed(token, raw.toString()) }), false, 'another token')
    assert.equal(teamsSigned(token, { raw: Buffer.from(raw.toString().replace('Hi', 'Hello')), headers: signed(token, raw.toString()) }), false, 'a body changed on the way')
    assert.equal(teamsSigned(token, { raw, headers: {} }), false, 'no signature')
    assert.equal(teamsSigned(token, { raw, headers: { authorization: signed(token, raw.toString()).authorization.replace('HMAC ', 'Bearer ') } }), false)
    assert.equal(teamsSigned('not a token!', { raw, headers: signed(token, raw.toString()) }), false)
  })

  it('is made with a token only when it’s base64', () => {
    assert.equal(tokenBytes(token)!.length, 32)
    assert.equal(tokenBytes(token.replace(/=+$/, ''))!.length, 32, 'without its padding')
    for (const wrong of ['', 'not a token!', 'abcde', 'abc===', 'abc-_def']) assert.equal(tokenBytes(wrong), undefined, wrong)
  })
})

/** The same, sent now: what the hub's own door is posted, which takes nothing more than an hour from now. */
const fresh = (...args: Parameters<typeof activity>) => ({ ...activity(...args), timestamp: new Date().toISOString() })

describe('what Teams says', () => {
  it('reads as words: the webhook’s mention dropped, others as @Name, links kept, markup taken out', () => {
    const html = '<at>Binders</at>&nbsp;the export is <b>broken</b> for <at>Ana Lima</at><br>since 9 &amp; counting, see <a href="https://status.example.com/?a=1&amp;b=2">status</a> and <a href="https://example.com">https://example.com</a>. Typed: &lt;b&gt;<script>alert(1)</script>'
    assert.equal(teamsWords(html), 'the export is broken for @Ana Lima\nsince 9 & counting, see status (https://status.example.com/?a=1&b=2) and https://example.com. Typed: <b>')
    assert.equal(teamsWords('Hey <at>Binders</at> ask <at>Cy</at> and <at>Binders</at>'), 'Hey ask @Cy and @Binders', 'only the first mention is the webhook’s')
    assert.equal(teamsWords('<at>Binders</at>'), '')
    // When Teams says which mention is the webhook's, that one goes, wherever it is.
    assert.equal(teamsWords('Hey <at>Ana</at>, <at>Binders</at> can you file this', 'Binders'), 'Hey @Ana, can you file this')
    assert.equal(teamsWords('<at>Tom &amp; Co</at> asked', 'Tom & Co'), 'asked')
  })

  it('takes apart what someone in the team writes quickly, however it’s made', () => {
    const big = 100_000
    for (const [what, text] of [['mentions never closed', '<at>'.repeat(big / 4)], ['mention spans', '<span itemtype="http://schema.skype.com/Mention">'.repeat(big / 50)], ['links never closed', '<a href="https://x.example">'.repeat(big / 27)], ['a < with no >', '<'.repeat(big)]] as const) {
      const started = performance.now()
      teamsWords(text)
      assert.ok(performance.now() - started < 500, `${what} took ${Math.round(performance.now() - started)} ms`)
    }
  })

  it('knows the webhook’s mention by what Teams says it was sent to', () => {
    const [one] = heardInTeams(activity(first, 'Hey <at>Ana Lima</at>, <at>Binders</at> the export is broken', first, {
      recipient: { id: '28:webhook-1', name: 'Binders' },
      entities: [{ type: 'mention', mentioned: { id: '29:1invented-user-id', name: 'Ana Lima' } }, { type: 'mention', mentioned: { id: '28:webhook-1', name: 'Binders' } }],
    }))
    assert.equal(one.text, 'Hey @Ana Lima, the export is broken')
  })

  it('is one thing heard for each message, in the thread its conversation names', () => {
    const [one] = heardInTeams(activity(first, '<at>Binders</at> The export is broken'))
    assert.deepEqual(one, {
      sourceId: `${channel};messageid=${first}:${first}`,
      thread: `${channel};messageid=${first}`,
      at: '2026-12-05T09:00:00.000Z',
      sender: { name: 'Ana Lima', address: 'teams:00000000-0000-4000-8000-0000000000a1' },
      place: 'Support',
      text: 'The export is broken',
      url: `https://teams.microsoft.com/l/message/19%3Aa1b2c3d4e5f60718%40thread.tacv2/${first}`,
    })
    const [reply] = heardInTeams(activity('1796461260000', '<at>Binders</at> Since this morning', first))
    assert.equal(reply.thread, one.thread, 'a reply joins its first message’s thread')
    assert.equal(reply.url, `https://teams.microsoft.com/l/message/19%3Aa1b2c3d4e5f60718%40thread.tacv2/1796461260000?parentMessageId=${first}`)
    const bare = heardInTeams(activity(first, '<at>Binders</at> Hi', first, { from: { id: '29:1invented-user-id' }, channelData: { teamsChannelId: 'general' } }))[0]
    assert.deepEqual([bare.sender, bare.place, bare.url], [{ address: 'teams:29:1invented-user-id' }, 'Microsoft Teams', undefined])
    assert.deepEqual(heardInTeams(activity(first, '<at>Binders</at> ')), [], 'nothing but the mention')
    assert.deepEqual(heardInTeams({ ...activity(first, 'Hi'), type: 'conversationUpdate' }), [])
  })

  it('reads the message’s HTML when it holds more than its text', () => {
    const content = '<div><div><span itemscope="" itemtype="http://schema.skype.com/Mention" itemid="0">Binders</span> The export is broken.</div><div>Steps: open <span itemscope="" itemtype="http://schema.skype.com/Mention" itemid="1">Cy</span>’s report, then export.</div></div>'
    const [one] = heardInTeams(activity(first, '<at>Binders</at> The export is broken.', first, { attachments: [{ contentType: 'text/html', content }] }))
    assert.equal(one.text, 'The export is broken.\nSteps: open @Cy’s report, then export.')
    const [short] = heardInTeams(activity(first, '<at>Binders</at> The export is broken.', first, { attachments: [{ contentType: 'text/html', content: '<div>The</div>' }] }))
    assert.equal(short.text, 'The export is broken.')
  })
})

describe('what Teams is answered', () => {
  const row = (did: Outcome['did'], line = '') => ({ id: 'o1', listener: 'l1', listenerName: 'Team chat', at: '2026-12-05T09:00:00.000Z', title: 'The export', strength: 'outside', did, line }) as Outcome
  const said = (outcomes: Outcome[], folder = 'Inbox', heard = true) => {
    const answer = teamsAnswer(outcomes, folder, heard)
    assert.deepEqual([answer.status, answer.type], [200, 'application/json; charset=utf-8'])
    const body = JSON.parse(answer.body!) as { type: string; text: string }
    assert.equal(body.type, 'message')
    return body.text
  }

  it('says plainly what became of the message', () => {
    assert.equal(said([row('noted', 'Filed under Inbox.')]), 'Filed under Inbox in Binders.')
    assert.equal(said([row('noted')], 'Bugs "and" ideas'), 'Filed under Bugs "and" ideas in Binders.', 'always JSON Teams can read')
    assert.equal(said([row('added')]), 'Added to the note of its thread.')
    assert.equal(said([row('would-note')]), 'Heard. It’s in Watch, so nothing was filed.')
    assert.equal(said([row('held', 'Held: more than 120 things came through “Team chat” within an hour.')]), 'Held: more than 120 things came through “Team chat” within an hour.')
    assert.equal(said([]), 'Already heard.')
    assert.equal(said([], 'Inbox', false), 'There’s nothing to file: write something with the mention.')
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
    const inbox = new Inbox({ hub, kv: new MemoryKV(), sealer, member: (login) => !!spaces.roleOf(id, login) })
    made[id] = { id, hub, actions: new Actions(hub, github), github, webhooks: new Webhooks(hub, new Actions(hub, github)), inbox }
    return made[id]
  }
  const spaces = await new Spaces(kv, make).load({ id: 'acme', name: 'Acme', members: people })
  const app = await buildServer(spaces, { auth }, { publicUrl: 'http://hub.test', admins: [] })
  await app.listen({ port: 0, host: '127.0.0.1' })
  const url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`
  const as = async (login: string) => {
    const signedIn = await fetch(`${url}/auth/dev`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-binders': '1' }, body: JSON.stringify({ login }) })
    const cookie = /binders_session=[^;]+/.exec(signedIn.headers.get('set-cookie') ?? '')![0]
    return async (method: string, path: string, body?: unknown) => {
      const response = await fetch(`${url}${path}`, { method, headers: { cookie, 'x-binders': '1', 'x-binders-space': 'acme', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined })
      const text = await response.text()
      return { status: response.status, body: text ? JSON.parse(text) : undefined }
    }
  }
  /** A post to an address, as Teams makes one: what it's answered, and Teams' reply text when there is one. */
  const post = async (path: string, body: string, headers: Record<string, string> = {}) => {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', ...headers }, body })
    const text = await response.text()
    const type = response.headers.get('content-type') ?? ''
    return { status: response.status, ...(response.status === 200 && type.startsWith('application/json') ? { reply: (JSON.parse(text) as { type: string; text?: string }) } : {}) }
  }
  return { as, post, space: () => made.acme, close: () => app.close() }
}

describe('a Teams listener, over the hub’s API', () => {
  it('refuses Teams before it has the security token, and says why', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'teams', name: 'Team chat', mode: 'on' })).body
      assert.equal(listener.address, `http://hub.test/webhooks/in/acme/${listener.id}`)
      const body = JSON.stringify(fresh(first, '<at>Binders</at> The export is broken'))
      assert.equal((await set.post(`/webhooks/in/acme/${listener.id}`, body, signed(token, body))).status, 404)
      assert.equal(set.space().inbox!.listener(listener.id)!.failing, 'Teams is posting, but the hub doesn’t have the webhook’s security token yet.')
    } finally {
      await set.close()
    }
  })

  it('files what Teams signs, joins replies to their thread’s note, answers under each, and says when a post isn’t Teams’', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'teams', name: 'Team chat', mode: 'on', from: 'binder', folder: 'Support requests' })).body
      assert.deepEqual((await ana('PUT', `/api/listen/${listener.id}/keys`, { securityToken: token })).body, { keys: ['securityToken'] })
      const address = `/webhooks/in/acme/${listener.id}`
      const send = (body: string, key = token) => set.post(address, body, signed(key, body))

      const root = JSON.stringify(fresh(first, '<at>Binders</at> The export is <b>broken</b>'))
      assert.deepEqual(await send(root), { status: 200, reply: { type: 'message', text: 'Filed under Support requests in Binders.' } })
      assert.equal(set.space().inbox!.listener(listener.id)!.account, 'Acme on Teams', 'the team a post names is said on the listener')
      const reply = JSON.stringify(fresh('1796461260000', '<at>Binders</at> Since this morning, says <at>Cy</at>', first))
      assert.deepEqual(await send(reply), { status: 200, reply: { type: 'message', text: 'Added to the note of its thread.' } })
      const notes = set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id)
      assert.equal(notes.length, 1)
      assert.match(notes[0].text, /From Ana Lima in Support through Team chat[\s\S]*The export is broken[\s\S]*---[\s\S]*Since this morning, says @Cy/)
      assert.equal(notes[0].from!.strength, 'heard')
      assert.equal(notes[0].from!.url, `https://teams.microsoft.com/l/message/19%3Aa1b2c3d4e5f60718%40thread.tacv2/${first}`)

      // Teams sends it again when it thinks it wasn't heard: it's heard once.
      assert.deepEqual(await send(root), { status: 200, reply: { type: 'message', text: 'Already heard.' } })
      const nothing = JSON.stringify(fresh('1796461320000', '<at>Binders</at>'))
      assert.deepEqual(await send(nothing), { status: 200, reply: { type: 'message', text: 'There’s nothing to file: write something with the mention.' } })

      // Not Teams': another token, a body changed on the way, or no signature at all.
      const later = JSON.stringify(fresh('1796461380000', '<at>Binders</at> Fixed?'))
      assert.equal((await send(later, other)).status, 404)
      assert.equal(set.space().inbox!.listener(listener.id)!.failing, 'A post to its address wasn’t signed with the webhook’s security token: paste the token Teams showed when the webhook was made, or make the webhook again for a new one.')
      assert.equal((await set.post(address, later.replace('Fixed?', 'Deleted everything'), signed(token, later))).status, 404)
      assert.equal((await set.post(address, later)).status, 404)
      // A post Teams signed, sent again a day later: its own time gives it away.
      const replayed = JSON.stringify({ ...activity('1796461390000', '<at>Binders</at> Again'), timestamp: new Date(Date.now() - 86_400_000).toISOString() })
      assert.equal((await send(replayed)).status, 404)
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /more than an hour old/)
      assert.equal(set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 1)
      // A post that's Teams' again says it hears.
      assert.equal((await send(later)).reply?.text, 'Filed under Support requests in Binders.')
      assert.equal(set.space().inbox!.listener(listener.id)!.failing, undefined)

      await ana('PUT', `/api/listen/${listener.id}`, { mode: 'watch' })
      const watched = JSON.stringify(fresh('1796461440000', '<at>Binders</at> Anything else?'))
      assert.deepEqual(await send(watched), { status: 200, reply: { type: 'message', text: 'Heard. It’s in Watch, so nothing was filed.' } })
      assert.equal(set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 2)
    } finally {
      await set.close()
    }
  })

  it('keeps its token to whoever may change it, and checks it in words', async () => {
    const set = await setUp()
    try {
      const [ana, cy] = await Promise.all([set.as('ana'), set.as('cy')])
      const { listener } = (await ana('POST', '/api/listen', { kind: 'teams', name: 'Team chat', mode: 'on' })).body
      assert.equal((await cy('PUT', `/api/listen/${listener.id}/keys`, { securityToken: token })).status, 422)
      const missing = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([missing.ok, missing.line], [false, 'Add the security token Teams showed when the webhook was made.'])
      await ana('PUT', `/api/listen/${listener.id}/keys`, { securityToken: 'not a token!' })
      const wrong = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.equal(wrong.ok, false)
      assert.match(wrong.line, /isn’t as Teams writes one/)
      assert.match(wrong.listener.failing, /isn’t as Teams writes one/)
      // A post signed with a token that isn't one is refused in the same words.
      const body = JSON.stringify(fresh(first, '<at>Binders</at> Hi'))
      assert.equal((await set.post(`/webhooks/in/acme/${listener.id}`, body, signed(token, body))).status, 404)
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /isn’t as Teams writes one/)

      await ana('PUT', `/api/listen/${listener.id}/keys`, { securityToken: token })
      assert.equal((await set.post(`/webhooks/in/acme/${listener.id}`, body, signed(token, body))).status, 200)
      const checked = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([checked.ok, checked.account, checked.note, checked.listener.failing], [true, 'Acme on Teams', 'Teams’ posts are checked with this token as they come: mention the webhook in a channel to try it.', undefined])
      const listed = await ana('GET', '/api/listen')
      assert.deepEqual(listed.body.listeners[0].keys, ['securityToken'])
      assert.ok(!JSON.stringify(listed.body).includes(token), 'a key is never said back')
    } finally {
      await set.close()
    }
  })
})
