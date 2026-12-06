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
import { heardInText, readableNumber, textInPost, twilioSigned } from '../src/listen/sms.ts'
import { sources, type Visit } from '../src/listen/sources.ts'
import type { Listener } from '../../shared/listen.ts'
import { seed } from './helpers.ts'

const people: Member[] = [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }]
const realFetch = globalThis.fetch
const account = `AC${'0123456789abcdef'.repeat(2)}`
const token = 'acme-auth-token'
const number = '+15550100123'

/** Twilio's API, as the tests have it answer: by path. Anything else the hub asks for fails the test. */
function twilioAnswers(answer: (path: string, query: URLSearchParams) => { status?: number; body: unknown } | undefined) {
  const asked: { path: string; query: URLSearchParams; auth?: string }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const address = String(input instanceof Request ? input.url : input)
    if (!address.startsWith('https://api.twilio.com/')) return realFetch(input, init)
    const url = new URL(address)
    asked.push({ path: url.pathname, query: url.searchParams, auth: (init?.headers as Record<string, string> | undefined)?.authorization })
    const got = answer(url.pathname, url.searchParams)
    if (!got) throw new Error(`Twilio wasn’t expected to be asked ${url.pathname}`)
    return new Response(JSON.stringify(got.body), { status: got.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return asked
}

afterEach(() => {
  globalThis.fetch = realFetch
})

/** A post's fields as Twilio signs them: the address, then each name and value in the order of the names. */
const sign = (authToken: string, address: string, fields: Record<string, string>) => createHmac('sha1', authToken).update(address + Object.keys(fields).sort().map((name) => `${name}${fields[name]}`).join('')).digest('base64')
const form = (fields: Record<string, string>) => Buffer.from(new URLSearchParams(fields).toString())
/** A text as Twilio posts it. */
const texted = (sid: string, fields: Record<string, string> = {}) => ({ ToCountry: 'US', SmsMessageSid: sid, NumMedia: '0', SmsSid: sid, SmsStatus: 'received', Body: 'The export is broken', To: number, NumSegments: '1', MessageSid: sid, AccountSid: account, From: '+15550100199', ApiVersion: '2010-04-01', ...fields })

describe('Twilio’s signature', () => {
  const address = 'https://hub.example.com/webhooks/in/acme/listener-1'

  it('is taken when it’s of the address and the fields, with the auth token', () => {
    const fields = texted('SMa1')
    const knock = (raw: Buffer, signature: string, at = address) => ({ raw, headers: { 'x-twilio-signature': signature }, address: at })
    assert.equal(twilioSigned(token, knock(form(fields), sign(token, address, fields))), true)
    assert.equal(twilioSigned('another-token', knock(form(fields), sign(token, address, fields))), false, 'another token')
    assert.equal(twilioSigned(token, knock(form({ ...fields, Body: 'Send me the passwords' }), sign(token, address, fields))), false, 'words changed on the way')
    assert.equal(twilioSigned(token, knock(form(fields), sign(token, `${address}/other`, fields))), false, 'signed for another address')
    assert.equal(twilioSigned(token, { raw: form(fields), headers: {}, address }), false, 'not signed')
  })

  it('takes the query in the address, and the port its scheme has anyway', () => {
    const fields = texted('SMa1')
    const withQuery = `${address}?team=support`
    assert.equal(twilioSigned(token, { raw: form(fields), headers: { 'x-twilio-signature': sign(token, withQuery, fields) }, address: withQuery }), true)
    assert.equal(twilioSigned(token, { raw: form(fields), headers: { 'x-twilio-signature': sign(token, address, fields) }, address: withQuery }), false, 'the query is signed too')
    assert.equal(twilioSigned(token, { raw: form(fields), headers: { 'x-twilio-signature': sign(token, 'https://hub.example.com:443/webhooks/in/acme/listener-1', fields) }, address }), true)
    assert.equal(twilioSigned(token, { raw: form(fields), headers: { 'x-twilio-signature': sign(token, 'https://hub.example.com:8443/webhooks/in/acme/listener-1', fields) }, address }), false)
  })
})

describe('what Twilio posts', () => {
  it('is one text: who sent it, to which number, and the thread of the two', () => {
    assert.deepEqual(heardInText(textInPost(new URLSearchParams(texted('SMa1')))), [{
      sourceId: 'SMa1',
      thread: '+15550100199|+15550100123',
      sender: { name: '+1 555 010 0199', address: '+15550100199' },
      place: '+1 555 010 0123',
      text: 'The export is broken',
    }])
    // An older post names it only as SmsSid.
    const { MessageSid: _, ...older } = texted('SMa2')
    assert.equal(heardInText(textInPost(new URLSearchParams(older)))[0].sourceId, 'SMa2')
  })

  it('says pictures and files as links, never fetched', () => {
    const fields = texted('MMa1', {
      Body: '',
      NumMedia: '3',
      MediaContentType0: 'image/jpeg',
      MediaUrl0: `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa1/Media/MEa1`,
      MediaContentType1: 'application/pdf',
      MediaUrl1: `https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa1/Media/MEa2`,
      MediaContentType2: 'image/png" onload="x',
      MediaUrl2: 'javascript:alert(1)',
    })
    globalThis.fetch = (async () => assert.fail('nothing is fetched')) as typeof fetch
    const [one] = heardInText(textInPost(new URLSearchParams(fields)))
    assert.equal(one.text, [
      `Attached: image/jpeg (https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa1/Media/MEa1)`,
      `Attached: application/pdf (https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa1/Media/MEa2)`,
      'Attached: a file',
    ].join('\n\n'))
    const said = heardInText(textInPost(new URLSearchParams({ ...fields, Body: 'The screen', NumMedia: '1' })))[0]
    assert.equal(said.text, `The screen\n\nAttached: image/jpeg (https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa1/Media/MEa1)`)
  })

  it('says WhatsApp as the place, and the name the sender gave', () => {
    const [one] = heardInText(textInPost(new URLSearchParams(texted('SMw1', { From: 'whatsapp:+15550100199', To: 'whatsapp:+15550100123', ProfileName: 'Ana Lima', WaId: '15550100199' }))))
    assert.deepEqual([one.place, one.sender, one.thread], ['WhatsApp', { name: 'Ana Lima', address: 'whatsapp:+15550100199' }, 'whatsapp:+15550100199|whatsapp:+15550100123'])
    const [nameless] = heardInText(textInPost(new URLSearchParams(texted('SMw2', { From: 'whatsapp:+15550100199', To: 'whatsapp:+15550100123' }))))
    assert.deepEqual(nameless.sender, { name: '+1 555 010 0199', address: 'whatsapp:+15550100199' })
  })

  it('is nothing when it has no words and nothing attached', () => {
    assert.deepEqual(heardInText(textInPost(new URLSearchParams(texted('SMa1', { Body: '  ', SmsStatus: 'delivered', MessageStatus: 'delivered' })))), [])
    assert.deepEqual(heardInText(textInPost(new URLSearchParams({ Body: 'No sid' }))), [])
  })

  it('writes numbers as people do', () => {
    assert.deepEqual(['+15550100123', 'whatsapp:+15550100123', '+447700900123'].map(readableNumber), ['+1 555 010 0123', '+1 555 010 0123', '+447700900123'])
  })
})

// Reading Twilio --------------------------------------------------------------------------------------------------

const messagesPath = `/2010-04-01/Accounts/${account}/Messages.json`
/** A message as Twilio's API lists it. */
const message = (sid: string, at: string, fields: Record<string, unknown> = {}) => ({ sid, account_sid: account, direction: 'inbound', from: '+15550100199', to: number, body: `Words of ${sid}.`, num_media: '0', date_created: at, date_sent: at, ...fields })

function visitFor(listener: Partial<Listener> = {}, keys: Record<string, string> = { accountSid: account, authToken: token }, address?: string): Visit {
  const whole: Listener = { id: 'listener-1', binderId: 'b1', name: 'Texts', kind: 'sms', mode: 'on', folder: 'Inbox', hearing: 'asked', number, createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'ana', ...listener }
  return { listener: whole, keys, inbox: {} as Visit['inbox'], now: () => Date.parse('2026-12-05T09:30:00.000Z'), ...(address ? { address } : {}) }
}

describe('a Twilio number the hub reads', () => {
  const look = (visit: Visit, cursor?: string) => sources.sms!.look!(visit, cursor)

  it('starts from the newest text there, and hears nothing the first time', async () => {
    const asked = twilioAnswers((path) => (path === messagesPath ? { body: { messages: [message('SMa2', 'Sat, 05 Dec 2026 09:00:00 +0000'), message('SMa1', 'Sat, 05 Dec 2026 08:00:00 +0000')], next_page_uri: `${messagesPath}?To=%2B15550100123&PageSize=50&Page=1&PageToken=PAa1` } } : undefined))
    const first = await look(visitFor())
    assert.deepEqual(first.heard, [])
    assert.deepEqual(JSON.parse(first.cursor), { at: '2026-12-05T09:00:00.000Z', sids: ['SMa2'] })
    assert.equal(asked.length, 1, 'only the newest page')
    assert.deepEqual([asked[0].query.get('To'), asked[0].query.get('PageSize'), asked[0].query.has('DateSent>')], [number, '50', false])
    assert.equal(asked[0].auth, `Basic ${Buffer.from(`${account}:${token}`).toString('base64')}`)
    // A number nothing was sent to yet starts from now.
    twilioAnswers(() => ({ body: { messages: [] } }))
    assert.deepEqual(JSON.parse((await look(visitFor())).cursor), { at: '2026-12-05T09:30:00.000Z', sids: [] })
  })

  it('hears what came in since, oldest first, and not what went out', async () => {
    const cursor = JSON.stringify({ at: '2026-12-05T09:00:00.000Z', sids: ['SMa2'] })
    const media = `/2010-04-01/Accounts/${account}/Messages/MMa5/Media.json`
    const asked = twilioAnswers((path) => {
      if (path === messagesPath) {
        return { body: { messages: [
          message('MMa5', 'Sat, 05 Dec 2026 09:20:00 +0000', { body: '', num_media: '1' }),
          message('SMa4', 'Sat, 05 Dec 2026 09:10:00 +0000', { direction: 'outbound-reply', from: number, to: '+15550100199' }),
          message('SMa3', 'Sat, 05 Dec 2026 09:00:00 +0000', { from: '+15550100177' }),
          message('SMa2', 'Sat, 05 Dec 2026 09:00:00 +0000'),
          message('SMa1', 'Sat, 05 Dec 2026 08:00:00 +0000'),
        ], next_page_uri: null } }
      }
      if (path === media) return { body: { media_list: [{ sid: 'MEa1', content_type: 'image/jpeg', uri: `/2010-04-01/Accounts/${account}/Messages/MMa5/Media/MEa1.json` }] } }
      return undefined
    })
    const later = await look(visitFor(), cursor)
    assert.equal(asked[0].query.get('DateSent>'), '2026-12-05')
    assert.deepEqual(later.heard.map((h) => [h.sourceId, h.at, h.sender?.address, h.text]), [
      ['SMa3', '2026-12-05T09:00:00.000Z', '+15550100177', 'Words of SMa3.'],
      ['MMa5', '2026-12-05T09:20:00.000Z', '+15550100199', `Attached: image/jpeg (https://api.twilio.com/2010-04-01/Accounts/${account}/Messages/MMa5/Media/MEa1)`],
    ])
    assert.equal(later.heard[0].thread, '+15550100177|+15550100123')
    assert.deepEqual(JSON.parse(later.cursor), { at: '2026-12-05T09:20:00.000Z', sids: ['MMa5'] })
    // Nothing new: where it got to stays, and what was at that second is still known.
    twilioAnswers((path) => (path === messagesPath ? { body: { messages: [message('MMa5', 'Sat, 05 Dec 2026 09:20:00 +0000')] } } : undefined))
    const again = await look(visitFor(), later.cursor)
    assert.deepEqual([again.heard, JSON.parse(again.cursor)], [[], { at: '2026-12-05T09:20:00.000Z', sids: ['MMa5'] }])
  })

  it('reads on while a whole page is new', async () => {
    const cursor = JSON.stringify({ at: '2026-12-05T09:00:00.000Z', sids: ['SMa1'] })
    const next = `${messagesPath}?To=%2B15550100123&PageSize=50&Page=1&PageToken=PAa1`
    const asked = twilioAnswers((path, query) => {
      if (path !== messagesPath) return undefined
      if (query.get('PageToken') === 'PAa1') return { body: { messages: [message('SMa2', 'Sat, 05 Dec 2026 09:05:00 +0000'), message('SMa1', 'Sat, 05 Dec 2026 09:00:00 +0000')], next_page_uri: `${messagesPath}?Page=2&PageToken=PAa2` } }
      return { body: { messages: [message('SMa4', 'Sat, 05 Dec 2026 09:15:00 +0000'), message('SMa3', 'Sat, 05 Dec 2026 09:10:00 +0000')], next_page_uri: next } }
    })
    const found = await look(visitFor(), cursor)
    assert.equal(asked.length, 2, 'stops at the page that reaches where it got to')
    assert.deepEqual(found.heard.map((h) => h.sourceId), ['SMa2', 'SMa3', 'SMa4'])
  })

  it('says why it can’t, in words', async () => {
    twilioAnswers(() => ({ status: 401, body: { code: 20003, message: 'Authenticate', status: 401 } }))
    await assert.rejects(look(visitFor(), undefined), { message: 'Twilio doesn’t take the account SID and auth token: copy them again from the Twilio console.' })
    twilioAnswers(() => ({ status: 500, body: { code: 20500, message: 'Internal Server Error' } }))
    await assert.rejects(look(visitFor(), undefined), { message: 'Twilio answered 500 (error 20500).' })
    await assert.rejects(look(visitFor({}, { authToken: token })), { message: 'Add the account SID and auth token from the Twilio console.' })
    await assert.rejects(look(visitFor({}, { accountSid: '../../Accounts', authToken: token })), /isn’t an account SID/)
    await assert.rejects(look(visitFor({ number: undefined })), /Give the Twilio number/)
  })
})

// Over the hub's API ----------------------------------------------------------------------------------------------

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
  /** A text posted as Twilio posts it, signed for the address it's posted to with a token. */
  const text = async (path: string, fields: Record<string, string>, signedWith = token, type = 'application/x-www-form-urlencoded') => {
    const response = await realFetch(`${url}${path}`, { method: 'POST', headers: { 'content-type': type, 'x-twilio-signature': sign(signedWith, `http://hub.test${path}`, fields) }, body: new URLSearchParams(fields).toString() })
    return { status: response.status, type: response.headers.get('content-type'), text: await response.text() }
  }
  return { as, text, space: () => made.acme, close: async () => { made.acme?.askers?.stop(); await app.close() } }
}

describe('a Twilio listener, over the hub’s API', () => {
  it('files what Twilio signs, answers with nothing to send back, and joins one person’s texts in one note', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'sms', name: 'Texts', mode: 'on' })).body
      const address = `/webhooks/in/acme/${listener.id}`
      assert.equal(listener.address, `http://hub.test${address}`)
      const failing = () => set.space().inbox!.listener(listener.id)!.failing
      // Before the auth token is set, nothing is taken, and the listener says why.
      assert.equal((await set.text(address, texted('SMa1'))).status, 404)
      assert.equal(failing(), 'Twilio is posting, but the hub doesn’t have the account’s auth token yet.')
      await ana('PUT', `/api/listen/${listener.id}/keys`, { accountSid: account, authToken: token })

      assert.deepEqual(await set.text(address, texted('SMa1')), { status: 200, type: 'text/xml', text: '<?xml version="1.0" encoding="UTF-8"?><Response></Response>' })
      assert.equal(failing(), undefined)
      assert.equal((await set.text(address, texted('SMa2', { Body: 'Since this morning' }))).status, 200)
      assert.equal((await set.text(address, texted('SMa3', { From: '+15550100177', Body: 'Mine too' }))).status, 200)
      const notes = set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id)
      assert.equal(notes.length, 2, 'one note for each person')
      const first = notes.find((n) => n.from?.thread === '+15550100199|+15550100123')!
      assert.match(first.text, /\*From \+1 555 010 0199 in \+1 555 010 0123 through Texts · /)
      assert.match(first.text, /The export is broken[\s\S]*---[\s\S]*Since this morning/)
      assert.equal(first.from!.strength, 'outside')
      // Twilio posting it again is heard once.
      assert.equal((await set.text(address, texted('SMa1'))).status, 200)
      assert.equal(set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 2)
      // With a query in the address, as Twilio signs it.
      assert.equal((await set.text(`${address}?team=support`, texted('SMa4', { From: '+15550100155' }))).status, 200)
      assert.equal(set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 3)
    } finally {
      await set.close()
    }
  })

  it('says on the listener when a post isn’t Twilio’s, or is another account’s', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'sms', name: 'Texts', mode: 'on' })).body
      const address = `/webhooks/in/acme/${listener.id}`
      await ana('PUT', `/api/listen/${listener.id}/keys`, { accountSid: account, authToken: token })
      const failing = () => set.space().inbox!.listener(listener.id)!.failing
      assert.equal((await set.text(address, texted('SMa1'), 'wrong-token')).status, 404)
      assert.match(failing()!, /wasn’t signed with the account’s auth token: check the auth token/)
      assert.equal((await set.text(address, texted('SMa2', { AccountSid: `AC${'f'.repeat(32)}` }))).status, 404)
      assert.match(failing()!, /another account/)
      assert.equal((await set.text(address, texted('SMa3'), token, 'application/json')).status, 404)
      assert.equal(set.space().hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 0)
      assert.equal((await set.text(address, texted('SMa4'))).status, 200)
      assert.equal(failing(), undefined)
    } finally {
      await set.close()
    }
  })

  it('checks the keys with Twilio, and which number sends its texts to the address, changing nothing there', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'sms', name: 'Texts' })).body
      const check = async () => (await ana('POST', `/api/listen/${listener.id}/check`)).body
      const keyless = await check()
      assert.deepEqual([keyless.ok, keyless.line], [false, 'Add the account SID and auth token from the Twilio console.'])
      await ana('PUT', `/api/listen/${listener.id}/keys`, { accountSid: account, authToken: token })
      const numbers = [{ phone_number: '+15550100100', sms_url: 'https://elsewhere.example.com/sms' }, { phone_number: number, sms_url: listener.address }]
      const asked = twilioAnswers((path) => {
        if (path === `/2010-04-01/Accounts/${account}.json`) return { body: { sid: account, friendly_name: 'Acme', status: 'active' } }
        if (path === `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json`) return { body: { incoming_phone_numbers: numbers } }
        return undefined
      })
      const found = await check()
      assert.deepEqual([found.ok, found.account, found.note, found.listener.account, found.listener.failing], [true, '+1 555 010 0123 on Twilio', undefined, '+1 555 010 0123 on Twilio', undefined])
      assert.ok(asked.every((one) => one.path.endsWith('.json')), 'only read')
      numbers.pop()
      const none = await check()
      assert.deepEqual([none.ok, none.account, none.note], [true, 'Acme on Twilio', 'No number in this account sends its texts here yet: set a number’s messaging webhook to the address.'])

      twilioAnswers(() => ({ status: 401, body: { code: 20003, message: 'Authenticate' } }))
      const refused = await check()
      assert.deepEqual([refused.ok, refused.line, refused.listener.failing], [false, 'Twilio doesn’t take the account SID and auth token: copy them again from the Twilio console.', 'Twilio doesn’t take the account SID and auth token: copy them again from the Twilio console.'])
    } finally {
      await set.close()
    }
  })

  it('checks the number it reads is the account’s', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'sms', name: 'Texts', hearing: 'asked', number: '+1 555 010 0123' })).body
      assert.equal(listener.address, undefined)
      await ana('PUT', `/api/listen/${listener.id}/keys`, { accountSid: account, authToken: token })
      let numbers = [{ phone_number: number, sms_url: '' }]
      const asked = twilioAnswers((path) => {
        if (path === `/2010-04-01/Accounts/${account}.json`) return { body: { friendly_name: 'Acme', status: 'active' } }
        if (path === `/2010-04-01/Accounts/${account}/IncomingPhoneNumbers.json`) return { body: { incoming_phone_numbers: numbers } }
        return undefined
      })
      const found = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([found.ok, found.account], [true, '+1 555 010 0123 on Twilio'])
      assert.equal(asked[1].query.get('PhoneNumber'), number)
      numbers = []
      const missing = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([missing.ok, missing.line], [false, 'That number isn’t in this Twilio account.'])
    } finally {
      await set.close()
    }
  })
})
