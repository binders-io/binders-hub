import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import net, { type AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { Actions } from '../src/actions.ts'
import { Auth } from '../src/auth.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Hub, Refused } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { buildServer } from '../src/server.ts'
import { Spaces, type Member, type Space } from '../src/spaces.ts'
import { Webhooks } from '../src/webhooks.ts'
import { Inbox } from '../src/listen/inbox.ts'
import { Askers } from '../src/listen/askers.ts'
import { heardOfMail, mailgunSigned } from '../src/listen/email.ts'
import { folderName, imapSettings } from '../src/listen/imap.ts'
import { parseMail } from '../src/listen/mime.ts'
import { sources, type Visit } from '../src/listen/sources.ts'
import { safeLookup } from '../src/tell.ts'
import type { Listener } from '../../shared/listen.ts'
import { seed } from './helpers.ts'

const people: Member[] = [{ login: 'ana', role: 'owner' }, { login: 'cy', role: 'member' }]
const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64')

/** A mail as it's sent, with the fields a test cares about. */
function mailOf(fields: { id?: string; subject: string; text: string; from?: string; to?: string; refs?: string[]; date?: string; extra?: string[] }) {
  return Buffer.from([
    ...(fields.id ? [`Message-ID: <${fields.id}>`] : []),
    `Date: ${fields.date ?? 'Fri, 5 Dec 2026 09:00:00 +0000'}`,
    `From: ${fields.from ?? 'Ana Lima <ana@example.com>'}`,
    `To: ${fields.to ?? 'Acme Support <support@example.com>'}`,
    `Subject: ${fields.subject}`,
    ...(fields.refs ? [`In-Reply-To: <${fields.refs[fields.refs.length - 1]}>`, `References: ${fields.refs.map((ref) => `<${ref}>`).join(' ')}`] : []),
    ...(fields.extra ?? []),
    'Content-Type: text/plain; charset=utf-8',
    '',
    fields.text,
  ].join('\r\n'), 'utf8')
}

const first = () => mailOf({ id: 'first-1@mail.example.com', subject: 'Export broken', text: 'The export is broken since this morning.\r\n\r\nAna' })
const reply = () => mailOf({ id: 'reply-2@mail.example.com', subject: 'Re: Export broken', from: 'Bo Silva <bo@example.com>', date: 'Fri, 5 Dec 2026 09:30:00 +0000', refs: ['first-1@mail.example.com'], text: 'Looking at it now.\r\n\r\nOn Fri, Dec 5, 2026 at 9:00 AM Ana Lima <ana@example.com> wrote:\r\n> The export is broken since this morning.\r\n>\r\n> Ana' })

describe('what a mail says was heard', () => {
  it('is named by its Message-ID, in the thread its References start, with who sent it, where, and what’s attached', () => {
    const raw = Buffer.from([
      'Message-ID: <first-1@mail.example.com>',
      'Date: Fri, 5 Dec 2026 09:00:00 +0000',
      'From: "Lima, Ana" <ana@example.com>',
      'To: Acme Support <support@example.com>, bo@example.com',
      'Subject: Export broken',
      'Content-Type: multipart/mixed; boundary=b',
      '',
      '--b',
      'Content-Type: text/plain',
      '',
      'The export is broken.',
      '--b',
      'Content-Type: text/plain; name=trace.log',
      'Content-Disposition: attachment; filename=trace.log',
      '',
      'x'.repeat(2048),
      '--b--',
    ].join('\r\n'))
    assert.deepEqual(heardOfMail(parseMail(raw), raw), {
      sourceId: 'first-1@mail.example.com',
      thread: 'first-1@mail.example.com',
      at: '2026-12-05T09:00:00.000Z',
      sender: { name: 'Lima, Ana', address: 'ana@example.com' },
      place: 'support@example.com',
      title: 'Export broken',
      text: 'The export is broken.\n\nAttached: trace.log (text/plain, 2 KB)',
    })
    const answer = heardOfMail(parseMail(reply()))
    assert.deepEqual([answer.sourceId, answer.thread, answer.text], ['reply-2@mail.example.com', 'first-1@mail.example.com', 'Looking at it now.'])
    const machine = mailOf({ subject: 'Out of office', text: 'Back Monday.', extra: ['Auto-Submitted: auto-replied'] })
    const heard = heardOfMail(parseMail(machine), machine)
    assert.match(heard.sourceId, /^[0-9a-f]{64}$/, 'with no Message-ID, a sha256 of the mail')
    assert.equal(heard.thread, undefined)
    assert.deepEqual(heard.sender, { name: 'Ana Lima', address: 'ana@example.com', bot: true })
  })
})

describe('Mailgun’s signature', () => {
  it('is taken when it’s of the timestamp and token with the signing key, and fresh', () => {
    const now = Date.parse('2026-12-05T09:00:00Z')
    const at = String(now / 1000)
    const signature = createHmac('sha256', 'key-1').update(`${at}tok`).digest('hex')
    assert.equal(mailgunSigned('key-1', { timestamp: at, token: 'tok', signature }, now), true)
    assert.equal(mailgunSigned('key-2', { timestamp: at, token: 'tok', signature }, now), false)
    assert.equal(mailgunSigned('key-1', { timestamp: at, token: 'other', signature }, now), false)
    assert.equal(mailgunSigned('key-1', { timestamp: at, token: 'tok', signature }, now + 301_000), false, 'older than five minutes')
    assert.equal(mailgunSigned('key-1', { token: 'tok', signature }, now), false)
  })
})

// Over the hub's API ------------------------------------------------------------------------------------------------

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
    // No askers: a mailbox is read in these tests only when a test reads it.
    made[id] = { id, hub, actions: new Actions(hub, github), github, webhooks: new Webhooks(hub, new Actions(hub, github)), inbox: new Inbox({ hub, kv: own, sealer, member: (login) => !!spaces.roleOf(id, login) }) }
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
  /** A post from a mail service: no sign-in, only what it sends. */
  const post = async (path: string, body: Buffer | string, headers: Record<string, string>) => {
    const response = await fetch(`${url}${path}`, { method: 'POST', headers, body })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : undefined }
  }
  const notes = (listener: string) => made.acme.hub.state.notes.filter((n) => n.from?.listener === listener)
  return { as, post, notes, space: () => made.acme, close: () => app.close() }
}

/** A multipart/form-data body, as a mail service builds one: fields, and files with a type. */
function formData(boundary: string, fields: [string, string | Buffer, { filename?: string; type?: string }?][]) {
  const parts = fields.flatMap(([name, value, file]) => [
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"${file?.filename ? `; filename="${file.filename}"` : ''}\r\n${file?.type ? `Content-Type: ${file.type}\r\n` : ''}\r\n`),
    typeof value === 'string' ? Buffer.from(value, 'utf8') : value,
    Buffer.from('\r\n'),
  ])
  return Buffer.concat([...parts, Buffer.from(`--${boundary}--\r\n`)])
}

describe('an email listener told by a mail service', () => {
  it('files a mail posted as it was sent, let in with ?key=, and a reply joins its note without the quote', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const made = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail', mode: 'on' })).body
      const { listener, secret } = made
      assert.equal(listener.address, `http://hub.test/webhooks/in/acme/${listener.id}`)
      assert.match(secret, /^bnl_/)
      const address = `/webhooks/in/acme/${listener.id}?key=${secret}`
      assert.deepEqual(await set.post(address, first(), { 'content-type': 'message/rfc822' }), { status: 200, body: { heard: 1 } })
      const [note] = set.notes(listener.id)
      assert.equal(note.title, 'Export broken')
      assert.match(note.text, /^# Export broken\n\n\*From Ana Lima in support@example\.com through Support mail · 2026-12-05 09:00 UTC\*\n\nThe export is broken since this morning\.\n\nAna\n$/)
      assert.deepEqual([note.from!.strength, note.from!.thread], ['outside', 'first-1@mail.example.com'])
      // A reply, posted as plain text that's a whole mail, joins the note: its quote of the first isn't said again.
      assert.deepEqual(await set.post(address, reply(), { 'content-type': 'text/plain; charset=utf-8' }), { status: 200, body: { heard: 1 } })
      const notes = set.notes(listener.id)
      assert.equal(notes.length, 1)
      assert.match(notes[0].text, /since this morning\.\n\nAna\n\n---\n\n\*Bo Silva · 2026-12-05 09:30 UTC\*\n\nLooking at it now\.\n$/)
      assert.equal(notes[0].text.match(/since this morning/g)!.length, 1)
      // Sent again, it's heard once.
      assert.deepEqual(await set.post(address, reply(), { 'content-type': 'message/rfc822' }), { status: 200, body: { heard: 0 } })
      // Bearer works too.
      const third = mailOf({ id: 'third-3@mail.example.com', subject: 'Invoice question', text: 'Is VAT included?' })
      assert.deepEqual(await set.post(`/webhooks/in/acme/${listener.id}`, third, { 'content-type': 'message/rfc822', authorization: `Bearer ${secret}` }), { status: 200, body: { heard: 1 } })
      assert.equal(set.notes(listener.id).length, 2)
      // A mail server's script posting with curl's default type (a form) is read as the mail it is.
      const piped = mailOf({ id: 'piped-4@mail.example.com', subject: 'From the mail server', text: 'Piped in.' })
      assert.deepEqual(await set.post(address, piped, { 'content-type': 'application/x-www-form-urlencoded' }), { status: 200, body: { heard: 1 } })
    } finally {
      await set.close()
    }
  })

  it('reads Postmark’s JSON, let in with the secret as the password in its address', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener, secret } = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail', mode: 'on', from: 'binder' })).body
      const postmark = {
        FromName: 'Ana Lima',
        From: 'ana@example.com',
        FromFull: { Email: 'ana@example.com', Name: 'Ana Lima', MailboxHash: '' },
        To: '"Acme Support" <support@example.com>',
        ToFull: [{ Email: 'support@example.com', Name: 'Acme Support', MailboxHash: '' }],
        Subject: 'Invoice 42',
        MessageID: '7a1f4b2c-0000-4000-8000-000000000042',
        Date: 'Fri, 5 Dec 2026 10:00:00 +0000',
        TextBody: 'Please see the invoice attached.\n\n-- \nAna Lima\nAcme Corp',
        HtmlBody: '<p>Please see the invoice attached.</p>',
        StrippedTextReply: '',
        Headers: [{ Name: 'Message-ID', Value: '<invoice-42@mail.example.com>' }, { Name: 'X-Spam-Status', Value: 'No' }],
        Attachments: [{ Name: 'invoice-42.pdf', Content: 'JVBERi0xLjQKJcfsj6IKNSAwIG9iago=', ContentType: 'application/pdf', ContentLength: 12_345 }],
      }
      const basic = `Basic ${b64(`postmark:${secret}`)}`
      assert.deepEqual(await set.post(`/webhooks/in/acme/${listener.id}`, JSON.stringify(postmark), { 'content-type': 'application/json', authorization: basic }), { status: 200, body: { heard: 1 } })
      const [note] = set.notes(listener.id)
      assert.equal(note.title, 'Invoice 42')
      assert.match(note.text, /Please see the invoice attached\.\n\nAttached: invoice-42\.pdf \(application\/pdf, 12 KB\)\n$/)
      assert.ok(!note.text.includes('JVBERi0'), 'what’s attached isn’t kept')
      assert.ok(!note.text.includes('Acme Corp'), 'the signature is trimmed')
      assert.deepEqual([note.from!.strength, note.from!.thread], ['heard', 'invoice-42@mail.example.com'])
      assert.equal((await set.post(`/webhooks/in/acme/${listener.id}`, JSON.stringify(postmark), { 'content-type': 'application/json', authorization: `Basic ${b64('postmark:wrong')}` })).status, 404)
    } finally {
      await set.close()
    }
  })

  it('reads a Mailgun route’s form when Mailgun signed it with the signing key, and says when it didn’t', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail', mode: 'on' })).body
      const address = `/webhooks/in/acme/${listener.id}`
      const signed = (at = Math.floor(Date.now() / 1000), key = 'mg-signing-key') => {
        const token = `tok${at}${key.length}`
        return { timestamp: String(at), token, signature: createHmac('sha256', key).update(`${at}${token}`).digest('hex') }
      }
      const fields = (signature: Record<string, string>) => new URLSearchParams({
        recipient: 'support@example.com',
        sender: 'ana@example.com',
        from: 'Ana Lima <ana@example.com>',
        subject: 'Can’t sign in',
        'body-plain': 'I can’t sign in since the update.\r\n\r\nOn Thu, Dec 4, 2026 at 5:00 PM Acme <noreply@example.com> wrote:\r\n> Your account was updated.',
        'stripped-text': 'I can’t sign in since the update.',
        'body-html': '<p>I can’t sign in since the update.</p>',
        'Message-Id': '<signin-7@mail.example.com>',
        Date: 'Fri, 5 Dec 2026 11:00:00 +0000',
        'message-headers': JSON.stringify([['Message-Id', '<signin-7@mail.example.com>'], ['From', 'Ana Lima <ana@example.com>'], ['To', 'support@example.com'], ['Subject', 'Can’t sign in'], ['Date', 'Fri, 5 Dec 2026 11:00:00 +0000']]),
        ...signature,
      }).toString()
      const form = { 'content-type': 'application/x-www-form-urlencoded' }
      // Before the hub has the signing key, it says so.
      assert.equal((await set.post(address, fields(signed()), form)).status, 404)
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /doesn’t have Mailgun’s signing key/)
      assert.deepEqual((await ana('PUT', `/api/listen/${listener.id}/keys`, { signingKey: 'mg-signing-key' })).body, { keys: ['signingKey'] })
      assert.equal((await set.post(address, fields(signed(Math.floor(Date.now() / 1000) - 600)), form)).status, 404, 'too old')
      assert.match(set.space().inbox!.listener(listener.id)!.failing!, /wasn’t signed with Mailgun’s signing key/)
      assert.equal((await set.post(address, fields(signed(undefined, 'another-key')), form)).status, 404)
      assert.deepEqual(await set.post(address, fields(signed()), form), { status: 200, body: { heard: 1 } })
      assert.equal(set.space().inbox!.listener(listener.id)!.failing, undefined, 'a signed post says it hears again')
      const [note] = set.notes(listener.id)
      assert.equal(note.title, 'Can’t sign in')
      assert.match(note.text, /\n\nI can’t sign in since the update\.\n$/)
      // With attachments, Mailgun posts multipart: the files are named, never kept.
      const multipart = formData('mgBoundary', [
        ...Object.entries({ ...signed(), from: 'Bo Silva <bo@example.com>', subject: 'Screenshot', 'body-plain': 'Here it is.', 'Message-Id': '<shot-8@mail.example.com>', 'attachment-count': '1' }).map(([name, value]) => [name, value] as [string, string]),
        ['attachment-1', Buffer.alloc(3000, 9), { filename: 'screen.png', type: 'image/png' }],
      ])
      assert.deepEqual(await set.post(address, multipart, { 'content-type': 'multipart/form-data; boundary=mgBoundary' }), { status: 200, body: { heard: 1 } })
      const shot = set.notes(listener.id).find((n) => n.title === 'Screenshot')!
      assert.match(shot.text, /Here it is\.\n\nAttached: screen\.png \(image\/png, 3 KB\)\n$/)
      // A mime route posts the mail as it was sent, in body-mime.
      const mime = formData('mgMime', [...Object.entries({ ...signed(), recipient: 'support@example.com', sender: 'ana@example.com' }).map(([name, value]) => [name, value] as [string, string]), ['body-mime', first()]])
      assert.deepEqual(await set.post(address, mime, { 'content-type': 'multipart/form-data; boundary=mgMime' }), { status: 200, body: { heard: 1 } })
      assert.ok(set.notes(listener.id).some((n) => n.title === 'Export broken'))
    } finally {
      await set.close()
    }
  })

  it('reads SendGrid’s Inbound Parse, its fields in their charsets, or the whole mail when it’s sent raw', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener, secret } = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail', mode: 'on' })).body
      const address = `/webhooks/in/acme/${listener.id}?key=${secret}`
      const parsed = formData('sgBoundary', [
        ['headers', 'Message-ID: <refund-9@mail.example.com>\r\nDate: Fri, 5 Dec 2026 12:00:00 +0000\r\nFrom: =?utf-8?Q?Zo=C3=AB_Ng?= <zoe@example.com>\r\nTo: support@example.com\r\nSubject: =?utf-8?Q?Refund_=E2=80=93_order_77?=\r\n'],
        ['dkim', '{@example.com : pass}'],
        ['to', 'support@example.com'],
        ['from', 'Zoë Ng <zoe@example.com>'],
        ['subject', 'Refund – order 77'],
        ['text', Buffer.from('Ol\xe1, I\'d like a refund.', 'latin1')],
        ['html', '<p>Olá, I’d like a refund.</p>'],
        ['envelope', JSON.stringify({ to: ['support@example.com'], from: 'zoe@example.com' })],
        ['charsets', JSON.stringify({ to: 'UTF-8', html: 'UTF-8', subject: 'UTF-8', from: 'UTF-8', text: 'iso-8859-1' })],
        ['attachments', '1'],
        ['attachment-info', JSON.stringify({ attachment1: { filename: 'receipt.pdf', type: 'application/pdf' } })],
        ['attachment1', Buffer.alloc(1500, 1), { filename: 'receipt.pdf', type: 'application/pdf' }],
      ])
      assert.deepEqual(await set.post(address, parsed, { 'content-type': 'multipart/form-data; boundary=sgBoundary' }), { status: 200, body: { heard: 1 } })
      const [note] = set.notes(listener.id)
      assert.equal(note.title, 'Refund – order 77')
      assert.match(note.text, /\*From Zoë Ng in support@example\.com through Support mail · 2026-12-05 12:00 UTC\*\n\nOlá, I'd like a refund\.\n\nAttached: receipt\.pdf \(application\/pdf, 1 KB\)\n$/)
      const raw = formData('sgRaw', [['to', 'support@example.com'], ['envelope', '{}'], ['email', reply()]])
      assert.deepEqual(await set.post(address, raw, { 'content-type': 'multipart/form-data; boundary=sgRaw' }), { status: 200, body: { heard: 1 } })
      assert.ok(set.notes(listener.id).some((n) => n.title === 'Re: Export broken' && /Looking at it now\.\n$/.test(n.text)))
    } finally {
      await set.close()
    }
  })

  it('answers anything without its secret as if the address weren’t there, and says why on the listener', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener, secret } = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail', mode: 'on' })).body
      const address = `/webhooks/in/acme/${listener.id}`
      const failing = () => set.space().inbox!.listener(listener.id)!.failing
      assert.equal((await set.post(address, first(), { 'content-type': 'message/rfc822' })).status, 404)
      assert.match(failing()!, /without its secret: put it in the address the mail service posts to, as \?key=/)
      assert.equal((await set.post(`${address}?key=bnl_wrong`, first(), { 'content-type': 'message/rfc822' })).status, 404)
      assert.match(failing()!, /secret that isn’t its own/)
      assert.equal((await set.post(address, first(), { 'content-type': 'message/rfc822', authorization: 'Basic !!!' })).status, 404)
      assert.equal(set.notes(listener.id).length, 0)
      // With its secret, what isn't a mail is said to be so.
      const odd = await set.post(`${address}?key=${secret}`, JSON.stringify({ hello: 'there' }), { 'content-type': 'application/json' })
      assert.equal(odd.status, 400)
      assert.match(odd.body.error, /isn’t a mail the hub can read/)
      assert.equal((await set.post(`${address}?key=${secret}`, 'Just some words, not a mail.', { 'content-type': 'text/plain' })).status, 400)
      // A new secret: the old one stops working.
      const renewed = (await ana('POST', `/api/listen/${listener.id}/secret`)).body.secret
      assert.equal((await set.post(`${address}?key=${secret}`, first(), { 'content-type': 'message/rfc822' })).status, 404)
      assert.equal((await set.post(`${address}?key=${renewed}`, first(), { 'content-type': 'message/rfc822' })).status, 200)
      // A listener that reads a mailbox has no address.
      const asked = (await ana('POST', '/api/listen', { kind: 'email', name: 'Mailbox', mode: 'on', hearing: 'asked', mailbox: { host: 'imap.example.com', user: 'support@example.com' } })).body
      assert.equal(asked.listener.address, undefined)
      assert.equal(asked.secret, undefined)
      assert.equal((await set.post(`/webhooks/in/acme/${asked.listener.id}?key=${secret}`, first(), { 'content-type': 'message/rfc822' })).status, 404)
    } finally {
      await set.close()
    }
  })

  it('says how mail is let in when it’s checked: there’s nothing to try until a mail comes', async () => {
    const set = await setUp()
    try {
      const ana = await set.as('ana')
      const { listener } = (await ana('POST', '/api/listen', { kind: 'email', name: 'Support mail' })).body
      const plain = (await ana('POST', `/api/listen/${listener.id}/check`)).body
      assert.deepEqual([plain.ok, plain.note], [true, 'Mail is let in with its secret, in the address the mail service posts to. There’s nothing to try until a mail is forwarded to it.'])
      await ana('PUT', `/api/listen/${listener.id}/keys`, { signingKey: 'mg-key' })
      assert.match((await ana('POST', `/api/listen/${listener.id}/check`)).body.note, /or with Mailgun’s signature made with the signing key/)
    } finally {
      await set.close()
    }
  })
})

// A mailbox the hub reads -------------------------------------------------------------------------------------------

interface Folder {
  validity: number
  next: number
  mails: Map<number, Buffer>
  /** Sizes the server says, when they aren't the mail's own. */
  sizes?: Map<number, number>
}

interface Script {
  password: string
  folders: Record<string, Folder>
  loginDisabled?: boolean
  /** Writes what it says a few bytes at a time. */
  dribble?: boolean
  /** Never says anything. */
  silent?: boolean
  /** Greets, then answers nothing. */
  mute?: boolean
}

/** A scripted IMAP server on this machine, over plain TCP, answering what the hub asks as a mail server would. */
async function imapServer(script: Script) {
  const heard: string[] = []
  const sockets = new Set<net.Socket>()
  const server = net.createServer((socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => undefined)
    socket.setNoDelay(true)
    const say = (...parts: (string | Buffer)[]) => {
      const all = Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'utf8') : part)))
      if (!script.dribble) return void socket.write(all)
      for (let i = 0; i < all.length; i += 7) socket.write(all.subarray(i, i + 7))
    }
    if (script.silent) return
    say(`* OK [CAPABILITY IMAP4rev1 ${script.loginDisabled ? 'LOGINDISABLED ' : ''}AUTH=PLAIN] Acme mail ready\r\n`)
    if (script.mute) return
    let held = ''
    let authenticating: string | undefined
    let open: Folder | undefined
    const sorted = () => [...open!.mails.keys()].sort((a, b) => a - b)
    const uidsIn = (set: string) => {
      const all = sorted()
      const top = all[all.length - 1] ?? 0
      return all.filter((uid) => set.split(',').some((run) => {
        const [a, b = a] = run.split(':').map((n) => (n === '*' ? top : Number(n)))
        return uid >= Math.min(a, b) && uid <= Math.max(a, b)
      }))
    }
    socket.on('data', (chunk: Buffer) => {
      held += chunk.toString('utf8')
      for (let end = held.indexOf('\r\n'); end >= 0; end = held.indexOf('\r\n')) {
        const line = held.slice(0, end)
        held = held.slice(end + 2)
        if (authenticating) {
          const [, user, password] = Buffer.from(line, 'base64').toString('utf8').split('\u0000')
          heard.push(`(AUTHENTICATE as ${user})`)
          say(password === script.password ? `${authenticating} OK Signed in\r\n` : `${authenticating} NO [AUTHENTICATIONFAILED] Invalid credentials\r\n`)
          authenticating = undefined
          continue
        }
        heard.push(line)
        const [tag, verb = '', ...rest] = line.split(' ')
        const args = rest.join(' ')
        const command = verb.toUpperCase()
        if (command === 'CAPABILITY') say('* CAPABILITY IMAP4rev1 AUTH=PLAIN\r\n', `${tag} OK done\r\n`)
        else if (command === 'LOGIN') {
          const [, password] = [...args.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) => found[1].replace(/\\(.)/g, '$1'))
          say(!script.loginDisabled && password === script.password ? `${tag} OK [CAPABILITY IMAP4rev1] Signed in\r\n` : `${tag} NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)\r\n`)
        } else if (command === 'AUTHENTICATE') {
          authenticating = tag
          say('+ \r\n')
        } else if (command === 'EXAMINE') {
          const name = /^"(.*)"$/.exec(args)?.[1] ?? args
          open = script.folders[name]
          if (!open) say(`${tag} NO [NONEXISTENT] Unknown Mailbox: ${name} (Failure)\r\n`)
          else say(`* FLAGS (\\Answered \\Flagged \\Deleted \\Seen \\Draft)\r\n* ${open.mails.size} EXISTS\r\n* 0 RECENT\r\n* OK [UIDVALIDITY ${open.validity}] UIDs valid\r\n* OK [UIDNEXT ${open.next}] Predicted next UID\r\n${tag} OK [READ-ONLY] EXAMINE completed\r\n`)
        } else if (command === 'UID' && /^SEARCH UID \d+:\*$/i.test(args)) {
          const from = Number(/(\d+):\*/.exec(args)![1])
          const all = sorted()
          const found = all.filter((uid) => uid >= from)
          // As IMAP has it, n:* takes in the newest mail even when n is past it.
          say(`* SEARCH${(found.length ? found : all.slice(-1)).map((uid) => ` ${uid}`).join('')}\r\n`, `${tag} OK SEARCH completed (Success)\r\n`)
        } else if (command === 'UID' && /^FETCH \S+ \(.*\)$/i.test(args)) {
          const [, set, items] = /^FETCH (\S+) \((.*)\)$/i.exec(args)!
          const parts: (string | Buffer)[] = []
          for (const uid of uidsIn(set)) {
            const raw = open!.mails.get(uid)!
            const seq = sorted().indexOf(uid) + 1
            const size = open!.sizes?.get(uid) ?? raw.length
            if (/BODY\.PEEK\[\]/i.test(items)) parts.push(`* ${seq} FETCH (UID ${uid} RFC822.SIZE ${size} FLAGS () BODY[] {${raw.length}}\r\n`, raw, ')\r\n')
            else if (/RFC822\.SIZE/i.test(items)) parts.push(`* ${seq} FETCH (UID ${uid} RFC822.SIZE ${size})\r\n`)
            else parts.push(`* ${seq} FETCH (UID ${uid})\r\n`)
          }
          say(...parts, `${tag} OK FETCH completed\r\n`)
        } else if (command === 'LOGOUT') {
          say('* BYE Acme mail signing off\r\n', `${tag} OK LOGOUT completed\r\n`)
          socket.end()
        } else say(`${tag} BAD Unknown command\r\n`)
      }
    })
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port
  // The hub connects to it as if it were the server a person named, which these tests never reach.
  const asked: string[] = []
  imapSettings.connect = ({ host, port: to }) => {
    asked.push(`${host}:${to}`)
    return net.connect(port, '127.0.0.1')
  }
  const close = async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((done) => server.close(done))
  }
  return { heard, asked, close }
}

const real = { ...imapSettings }
afterEach(() => Object.assign(imapSettings, real))

const mailbox: Listener = { id: 'listener-mail', binderId: 'b1', name: 'Support mail', kind: 'email', mode: 'on', folder: 'Inbox', hearing: 'asked', mailbox: { host: 'imap.example.com', port: 993, user: 'support@example.com', folder: 'Support' }, everyMinutes: 5, createdAt: '2026-12-01T00:00:00.000Z', createdBy: 'ana' }
const visitOf = (keys: Record<string, string>, changed: Partial<Listener> = {}): Visit => ({ listener: { ...mailbox, ...changed }, keys, inbox: { say: async () => undefined, listener: () => undefined, admits: async () => false } as unknown as Visit['inbox'], now: () => Date.now() })
const look = (keys: Record<string, string>, cursor: string | undefined, changed: Partial<Listener> = {}) => sources.email!.look!(visitOf(keys, changed), cursor)
const folderOf = (validity: number, uids: number[], make = (uid: number) => mailOf({ id: `m${uid}@mail.example.com`, subject: `Mail ${uid}`, text: `Words of mail ${uid}.` })): Folder => ({ validity, next: (uids[uids.length - 1] ?? 0) + 1, mails: new Map(uids.map((uid) => [uid, make(uid)])) })

describe('an email listener that reads a mailbox', () => {
  it('starts from where the folder is, then reads only new mail, oldest first, leaving it unread', async () => {
    const support = folderOf(7, [1, 2, 3])
    const server = await imapServer({ password: 'pa"ss\\word', folders: { Support: support } })
    try {
      const keys = { password: 'pa"ss\\word' }
      assert.deepEqual(await look(keys, undefined), { heard: [], cursor: '7:3' }, 'what was there already is left alone')
      assert.deepEqual(server.asked, ['imap.example.com:993'])
      assert.ok(server.heard.some((line) => line.endsWith(' LOGIN "support@example.com" "pa\\"ss\\\\word"')), 'the password is quoted as IMAP quotes it')
      assert.ok(server.heard.some((line) => /^H\d+ EXAMINE "Support"$/.test(line)))
      assert.ok(!server.heard.some((line) => /SEARCH|FETCH/.test(line)), 'nothing is read the first time')
      assert.deepEqual(await look(keys, '7:3'), { heard: [], cursor: '7:3' }, 'nothing new')
      support.mails.set(4, first())
      support.mails.set(6, reply())
      support.next = 7
      const read = await look(keys, '7:3')
      assert.equal(read.cursor, '7:6')
      assert.deepEqual(read.heard.map((h) => [h.sourceId, h.thread, h.title, h.text]), [
        ['first-1@mail.example.com', 'first-1@mail.example.com', 'Export broken', 'The export is broken since this morning.\n\nAna'],
        ['reply-2@mail.example.com', 'first-1@mail.example.com', 'Re: Export broken', 'Looking at it now.'],
      ])
      assert.ok(server.heard.some((line) => line.endsWith(' UID SEARCH UID 4:*')))
      assert.ok(server.heard.some((line) => /UID FETCH 4,6 \(UID RFC822\.SIZE BODY\.PEEK\[\]\)$/.test(line)), 'read with PEEK, so it stays unread')
      assert.ok(!server.heard.some((line) => /BODY\[\]/.test(line)), 'never without PEEK')
      assert.ok(server.heard.some((line) => /LOGOUT$/.test(line)))
      // Past the newest, n:* still names the newest: it isn't read again.
      support.next = 8
      assert.deepEqual(await look(keys, '7:6'), { heard: [], cursor: '7:6' })
    } finally {
      await server.close()
    }
  })

  it('reads literals however the bytes arrive, and starts again when the folder’s UIDVALIDITY changes', async () => {
    const tricky = Buffer.from(['Message-ID: <totals-5@mail.example.com>', 'From: Bo Silva <bo@example.com>', 'To: support@example.com', 'Subject: Totals {5}', '', 'Line ending like a literal {12}', ') and a bracket', 'Done.'].join('\r\n'))
    const support = folderOf(7, [1, 2])
    const server = await imapServer({ password: 'app-password', folders: { Support: support }, dribble: true })
    try {
      support.mails.set(3, tricky)
      support.next = 4
      const read = await look({ password: 'app-password' }, '7:2')
      assert.equal(read.cursor, '7:3')
      assert.deepEqual(read.heard.map((h) => [h.title, h.text]), [['Totals {5}', 'Line ending like a literal {12}\n) and a bracket\nDone.']])
      support.validity = 9
      assert.deepEqual(await look({ password: 'app-password' }, '7:3'), { heard: [], cursor: '9:3' }, 'its UIDs name other mail now')
    } finally {
      await server.close()
    }
  })

  it('takes at most 50 at a time, oldest first, and passes over a mail larger than it reads', async () => {
    const support = folderOf(7, Array.from({ length: 60 }, (_, i) => i + 1))
    support.sizes = new Map([[30, 11 * 1024 * 1024]])
    const server = await imapServer({ password: 'app-password', folders: { Support: support } })
    try {
      const once = await look({ password: 'app-password' }, '7:0')
      assert.equal(once.cursor, '7:50')
      assert.equal(once.heard.length, 49)
      assert.deepEqual([once.heard[0].title, once.heard[48].title], ['Mail 1', 'Mail 50'])
      assert.ok(!once.heard.some((h) => h.title === 'Mail 30'))
      assert.ok(!server.heard.some((line) => /FETCH \S*\b30\b\S* \(UID RFC822\.SIZE BODY/.test(line)), 'the large one is never fetched')
      const again = await look({ password: 'app-password' }, once.cursor)
      assert.deepEqual([again.cursor, again.heard.length, again.heard[0].title], ['7:60', 10, 'Mail 51'])
    } finally {
      await server.close()
    }
  })

  it('signs in with AUTHENTICATE PLAIN when LOGIN is turned off, or the password can’t be quoted', async () => {
    const server = await imapServer({ password: 'app-password', folders: { Support: folderOf(3, [1]) }, loginDisabled: true })
    try {
      assert.deepEqual(await look({ password: 'app-password' }, undefined), { heard: [], cursor: '3:1' })
      assert.ok(server.heard.includes('(AUTHENTICATE as support@example.com)'))
      assert.ok(!server.heard.some((line) => /LOGIN "/.test(line)))
    } finally {
      await server.close()
    }
    const accented = await imapServer({ password: 'sénha-forte', folders: { Support: folderOf(3, [1]) } })
    try {
      assert.deepEqual(await look({ password: 'sénha-forte' }, undefined), { heard: [], cursor: '3:1' })
      assert.ok(accented.heard.some((line) => line.endsWith(' AUTHENTICATE PLAIN')))
      assert.ok(accented.heard.includes('(AUTHENTICATE as support@example.com)'))
    } finally {
      await accented.close()
    }
  })

  it('says why it can’t read, in words: a refused password, a missing folder, no password, port 143, the hub’s own network, a quiet server', async () => {
    const server = await imapServer({ password: 'app-password', folders: { Support: folderOf(3, [1]) } })
    const fails = (work: Promise<unknown>, words: string) => assert.rejects(work, (err: Error) => err.message === words)
    try {
      await fails(look({ password: 'wrong' }, undefined), 'imap.example.com refused the password: for Gmail or iCloud, use an app password.')
      await fails(look({ password: 'wrong' }, undefined, { mailbox: { host: 'outlook.office365.com', port: 993, user: 'support@example.com', folder: 'Support' } }), 'outlook.office365.com refused the password: Microsoft 365 mailboxes don’t take one over IMAP, so have the mail forwarded to the hub instead.')
      await fails(look({ password: 'app-password' }, undefined, { mailbox: { host: 'imap.example.com', port: 993, user: 'support@example.com', folder: 'Archive' } }), 'There’s no folder called Archive in that mailbox.')
      await fails(look({}, undefined), 'Add the mailbox’s password: for Gmail or iCloud, an app password.')
      const before = server.asked.length
      await fails(look({ password: 'app-password' }, undefined, { mailbox: { host: 'imap.example.com', port: 143, user: 'support@example.com', folder: 'Support' } }), 'The hub only reads a mailbox over TLS (port 993).')
      await fails(look({ password: 'app-password' }, undefined, { mailbox: { host: '10.0.0.5', port: 993, user: 'support@example.com', folder: 'Support' } }), '10.0.0.5 is on this hub’s own network. The hub only reads mailboxes out on the internet.')
      await fails(look({ password: 'app-password' }, undefined, { mailbox: { host: 'localhost', port: 993, user: 'support@example.com', folder: 'Support' } }), 'localhost is on this hub’s own network. The hub only reads mailboxes out on the internet.')
      assert.equal(server.asked.length, before, 'none of those was connected to')
    } finally {
      await server.close()
    }
    const silent = await imapServer({ password: 'x', folders: {}, silent: true })
    try {
      imapSettings.waitMs = 100
      await fails(look({ password: 'x' }, undefined), 'imap.example.com didn’t answer within 1 second.')
    } finally {
      await silent.close()
    }
    const mute = await imapServer({ password: 'x', folders: {}, mute: true })
    try {
      Object.assign(imapSettings, { waitMs: 5000, lookMs: 150 })
      await fails(look({ password: 'x' }, undefined), 'Reading imap.example.com took more than 1 second: it’s tried again next time.')
    } finally {
      await mute.close()
    }
  })

  it('says why a line to the server failed, and finds the server’s address only off the hub’s own network', async () => {
    const opened: { lookup?: unknown }[] = []
    const failing = (code: string, message = 'failed') => {
      imapSettings.connect = (to) => {
        opened.push(to)
        const line = new PassThrough()
        setImmediate(() => line.emit('error', Object.assign(new Error(message), { code })))
        return line
      }
      return look({ password: 'x' }, undefined).then(() => assert.fail('it read'), (err: Error) => err.message)
    }
    assert.equal(await failing('ENOTFOUND'), 'Couldn’t find imap.example.com.')
    assert.equal(await failing('ECONNREFUSED'), 'imap.example.com refused the connection on port 993.')
    assert.equal(await failing('CERT_HAS_EXPIRED'), 'imap.example.com’s certificate wasn’t accepted.')
    assert.equal(await failing('ERR_SSL_WRONG_VERSION_NUMBER'), 'imap.example.com doesn’t speak TLS on port 993. The hub only reads a mailbox over TLS (port 993).')
    assert.equal(await failing('', 'imap.example.com points at this hub’s own network. The hub only tells addresses out on the internet.'), 'imap.example.com points at this hub’s own network. The hub only reads mailboxes out on the internet.')
    assert.ok(opened.every((to) => to.lookup === safeLookup), 'a name is looked up so it can’t point at the hub’s own network')
    imapSettings.reach = { thisMachineToo: true }
    await failing('ENOTFOUND')
    assert.equal(opened[opened.length - 1].lookup, undefined)
  })

  it('checks the mailbox: who it signs in as, and how many mails are there now', async () => {
    const server = await imapServer({ password: 'app-password', folders: { Support: folderOf(3, [1, 2, 4]), INBOX: folderOf(1, [1]) } })
    try {
      const check = (keys: Record<string, string>, changed: Partial<Listener> = {}) => sources.email!.check!(visitOf(keys, changed))
      assert.deepEqual(await check({ password: 'app-password' }), { account: 'support@example.com', note: '3 mails in Support now: only new ones are heard.' })
      assert.deepEqual(await check({ password: 'app-password' }, { mailbox: { host: 'imap.example.com', user: 'support@example.com', folder: 'INBOX' } }), { account: 'support@example.com', note: '1 mail in INBOX now: only new ones are heard.' })
      await assert.rejects(check({}), (err: Error) => err instanceof Refused && err.message === 'Add the mailbox’s password: for Gmail or iCloud, an app password.')
      await assert.rejects(check({ password: 'wrong' }), (err: Error) => err instanceof Refused && /refused the password/.test(err.message))
      await assert.rejects(check({ password: 'x' }, { mailbox: undefined }), (err: Error) => err instanceof Refused && /Say which mailbox/.test(err.message))
      assert.equal(folderName('Entrée & Sortie'), 'Entr&AOk-e &- Sortie')
    } finally {
      await server.close()
    }
  })

  it('files what it reads when it’s due, and a reply joins its thread’s note', async () => {
    const support = folderOf(5, [1, 2])
    const server = await imapServer({ password: 'app-password', folders: { Support: support } })
    const hub = new Hub(new MemoryLog())
    await hub.start(seed())
    const kv = new MemoryKV()
    let now = Date.parse('2026-12-05T09:00:00.000Z')
    const inbox = new Inbox({ hub, kv, sealer: new Sealer('test-secret'), member: () => false, now: () => now })
    const askers = new Askers({ inbox, kv, now: () => now })
    const until = async (done: () => boolean | Promise<boolean>) => {
      for (let tries = 0; !(await done()); tries++) {
        if (tries > 300) throw new Error('It never happened.')
        await new Promise((wait) => setTimeout(wait, 10))
      }
    }
    try {
      const { listener } = await inbox.put('maya', undefined, { kind: 'email', name: 'Support mail', hearing: 'asked', mode: 'on', mailbox: { host: 'imap.example.com', user: 'support@example.com', folder: 'Support' } })
      await inbox.setKeys(listener.id, { password: 'app-password' })
      const cursor = async () => JSON.parse((await kv.get(`ask-cursor:${listener.id}`)) ?? '{}').at as string | undefined
      await askers.tick()
      await until(async () => (await cursor()) === '5:2')
      support.mails.set(3, first())
      support.mails.set(4, reply())
      support.next = 5
      now += 6 * 60_000
      await askers.tick()
      await until(async () => (await cursor()) === '5:4')
      const notes = hub.state.notes.filter((n) => n.from?.listener === listener.id)
      assert.equal(notes.length, 1)
      assert.match(notes[0].text, /^# Export broken\n[\s\S]*The export is broken since this morning\.\n\nAna\n\n---\n\n\*Bo Silva · 2026-12-05 09:30 UTC\*\n\nLooking at it now\.\n$/)
      assert.equal(inbox.listener(listener.id)!.failing, undefined)
      await inbox.setKeys(listener.id, { password: 'wrong' })
      now += 6 * 60_000
      await askers.tick()
      await until(() => !!inbox.listener(listener.id)!.failing)
      assert.equal(inbox.listener(listener.id)!.failing, 'imap.example.com refused the password: for Gmail or iCloud, use an app password.')
      assert.equal(await cursor(), '5:4', 'where it got to stays')
    } finally {
      askers.stop()
      await server.close()
    }
  })
})
