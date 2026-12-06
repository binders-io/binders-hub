import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Hub, Refused } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { Sealer } from '../src/secrets.ts'
import { Inbox } from '../src/listen/inbox.ts'
import { Askers } from '../src/listen/askers.ts'
import { sources, type Source } from '../src/listen/sources.ts'
import { weakest, type Heard } from '../../shared/listen.ts'
import { seed } from './helpers.ts'

async function setUp() {
  const log = new MemoryLog()
  const hub = new Hub(log)
  await hub.start(seed())
  const kv = new MemoryKV()
  let now = Date.parse('2026-12-05T09:00:00.000Z')
  const inbox = new Inbox({ hub, kv, sealer: new Sealer('test-secret'), member: (login) => login === 'maya', now: () => now })
  /** How many changes the hub has written. */
  const written = () => (log as unknown as { entries: unknown[] }).entries.length
  return { hub, kv, inbox, written, later: (ms: number) => { now += ms }, now: () => now }
}

const refused = (work: () => Promise<unknown>, words: RegExp) => assert.rejects(work, (err: unknown) => err instanceof Refused && words.test(err.message))

describe('a source’s settings', () => {
  it('are checked for each kind, and only the kinds that have them keep them', async () => {
    const { inbox } = await setUp()
    const slack = (await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat' })).listener
    assert.deepEqual([slack.from, slack.hearing, slack.takes], ['anyone', 'told', 'all'])
    assert.equal((await inbox.put('maya', slack.id, { takes: 'mentions', hearing: 'asked', from: 'binder' })).listener.takes, 'mentions')
    await refused(() => inbox.put('maya', slack.id, { takes: 'some' as never }), /what it takes/)
    await refused(() => inbox.put('maya', slack.id, { hearing: 'shouted' as never }), /how the hub hears Slack/)

    const teams = (await inbox.put('maya', undefined, { kind: 'teams', name: 'Teams', hearing: 'asked', takes: 'all' })).listener
    assert.deepEqual([teams.hearing, teams.takes, teams.from], [undefined, undefined, 'anyone'], 'Teams is only told, and only hears mentions')

    const mail = (await inbox.put('maya', undefined, { kind: 'email', name: 'Support mail', hearing: 'asked', mailbox: { host: ' IMAP.Example.com ', user: 'support@example.com' } })).listener
    assert.deepEqual(mail.mailbox, { host: 'imap.example.com', port: 993, user: 'support@example.com', folder: 'INBOX' })
    assert.equal(mail.everyMinutes, 5)
    await refused(() => inbox.put('maya', mail.id, { mailbox: { host: 'imap example', user: 'x' } }), /server as a name/)
    await refused(() => inbox.put('maya', mail.id, { mailbox: { host: 'imap.example.com', user: 'x', port: 70000 } }), /port/)
    await refused(() => inbox.put('maya', mail.id, { mailbox: { host: 'imap.example.com', user: '' } }), /signs in/)

    const texts = (await inbox.put('maya', undefined, { kind: 'sms', name: 'Texts', hearing: 'asked', number: '+1 (555) 010-0123' })).listener
    assert.equal(texts.number, '+15550100123')
    assert.equal(texts.everyMinutes, 2)
    await refused(() => inbox.put('maya', texts.id, { number: '555 0100' }), /starting with \+/)
  })

  it('keep what the source said about itself when it’s changed', async () => {
    const { inbox } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat' })
    await inbox.say(listener.id, { account: 'Acme on Slack', site: 'https://acme.slack.com', failing: 'Slack doesn’t take the bot token.' })
    const changed = (await inbox.put('maya', listener.id, { name: 'Chat' })).listener
    assert.deepEqual([changed.account, changed.site, changed.failing], ['Acme on Slack', 'https://acme.slack.com', undefined])
  })
})

describe('a source’s keys', () => {
  it('are sealed, set a few at a time, said only by name, and gone with the listener', async () => {
    const { inbox, kv, hub } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat' })
    assert.deepEqual(await inbox.setKeys(listener.id, { signingSecret: ' s3cret ', botToken: 'xoxb-1' }), ['botToken', 'signingSecret'])
    assert.deepEqual(await inbox.setKeys(listener.id, { botToken: '' }), ['signingSecret'])
    assert.deepEqual(await inbox.keys(listener.id), { signingSecret: 's3cret' })
    const stored = await kv.get(`listener-keys:${listener.id}`)
    assert.ok(stored && !stored.includes('s3cret'), 'kept sealed')
    assert.ok(!JSON.stringify(hub.state).includes('s3cret'), 'never in the state')
    await refused(() => inbox.setKeys(listener.id, { password: 'x' }), /no key called password/)
    await refused(() => inbox.setKeys(listener.id, { signingSecret: 'x'.repeat(4001) }), /longer/)
    const post = (await inbox.put('maya', undefined, { kind: 'post', name: 'Hook' })).listener
    await refused(() => inbox.setKeys(post.id, { a: 'b' }), /no keys/)
    await inbox.remove('maya', listener.id)
    assert.equal(await kv.get(`listener-keys:${listener.id}`), undefined)
  })

  it('aren’t opened with another hub’s secret', async () => {
    const { inbox, kv, hub } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat' })
    await inbox.setKeys(listener.id, { signingSecret: 'one' })
    const other = new Inbox({ hub, kv, sealer: new Sealer('another-secret'), member: () => false })
    assert.deepEqual(await other.keys(listener.id), {})
  })
})

describe('what a source says about a listener', () => {
  it('is written only when it changes', async () => {
    const { inbox, written } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'sms', name: 'Texts' })
    const writes = written
    await inbox.say(listener.id, { failing: 'Twilio doesn’t take the auth token.' })
    const after = writes()
    await inbox.say(listener.id, { failing: 'Twilio doesn’t take the auth token.' })
    assert.equal(writes(), after)
    assert.equal(inbox.listener(listener.id)!.failing, 'Twilio doesn’t take the auth token.')
    await inbox.say(listener.id, {})
    assert.equal(inbox.listener(listener.id)!.failing, undefined)
    await inbox.say(listener.id, { site: 'javascript:alert(1)' })
    assert.equal(inbox.listener(listener.id)!.site, undefined)
  })
})

describe('a thread', () => {
  const said = (id: string, thread: string, fields: Partial<Heard> = {}): Heard => ({ sourceId: id, thread, text: `Words of ${id}.`, sender: { name: 'Ana' }, at: '2026-12-05T08:30:00.000Z', ...fields })

  it('is one note while nobody has worked on it: what’s said in it later is added to the end', async () => {
    const { inbox, hub } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat', mode: 'on', from: 'binder' })
    const [first] = await inbox.take(listener.id, [said('1', 'C1:1', { place: '#support' })])
    assert.equal(first.did, 'noted')
    const note = () => hub.state.notes.find((n) => n.id === first.note)!
    assert.match(note().text, /^# Words of 1\.\n\n\*From Ana in #support through Team chat · 2026-12-05 08:30 UTC\*/)
    assert.equal(note().from!.thread, 'C1:1')
    const [second] = await inbox.take(listener.id, [said('2', 'C1:1', { sender: { name: 'Bo' } })])
    assert.deepEqual([second.did, second.note, second.line], ['added', first.note, 'Added to “Words of 1.”, the note of its thread.'])
    assert.match(note().text, /Words of 1\.\n\n---\n\n\*Bo · 2026-12-05 08:30 UTC\*\n\nWords of 2\.\n$/)
    assert.equal(hub.state.notes.filter((n) => n.from?.listener === listener.id).length, 1)
    await refused(() => inbox.undo('maya', second.id), /joined the note of its thread/)
    // Another thread is another note.
    assert.equal((await inbox.take(listener.id, [said('3', 'C1:3')]))[0].did, 'noted')
  })

  it('starts a note of its own once someone has worked on the first, and says what it would do in Watch', async () => {
    const { inbox, hub } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat', mode: 'on' })
    const [first] = await inbox.take(listener.id, [said('1', 'C1:1')])
    const note = hub.state.notes.find((n) => n.id === first.note)!
    await hub.record({ kind: 'user', login: 'maya' }, { type: 'note.put', note: { ...note, text: `${note.text}\nMy thoughts.`, editors: ['maya'] } })
    const [second] = await inbox.take(listener.id, [said('2', 'C1:1')])
    assert.equal(second.did, 'noted')
    assert.notEqual(second.note, first.note)
    await inbox.put('maya', listener.id, { mode: 'watch' })
    const [third] = await inbox.take(listener.id, [said('3', 'C1:1')])
    assert.deepEqual([third.did, third.line], ['would-note', 'Would add it to “Words of 2.”, the note of its thread.'])
  })

  it('is as strong as the weakest thing in it, and waits to be let through again when words from outside join it', async () => {
    const { inbox, hub } = await setUp()
    const { listener } = await inbox.put('maya', undefined, { kind: 'slack', name: 'Team chat', mode: 'on', from: 'binder' })
    const [first] = await inbox.take(listener.id, [said('1', 'C1:1')])
    const note = () => hub.state.notes.find((n) => n.id === first.note)!
    assert.equal(note().from!.strength, 'heard')
    await inbox.take(listener.id, [said('2', 'C1:1', { sender: { name: 'Alert bot', bot: true } })])
    assert.equal(note().from!.strength, 'outside')
    await inbox.pass('maya', first.note!)
    assert.ok(note().from!.passed)
    await inbox.take(listener.id, [said('3', 'C1:1', { sender: { name: 'Alert bot', bot: true } })])
    assert.equal(note().from!.passed, undefined)
    assert.deepEqual([weakest('asked', 'heard'), weakest('heard', 'asked'), weakest('asked', 'asked'), weakest('heard', 'outside')], ['heard', 'heard', 'asked', 'outside'])
  })
})

describe('the sources a hub asks', () => {
  const take = async <T>(kind: 'sms' | 'email', source: Source, work: () => Promise<T>) => {
    const was = sources[kind]
    sources[kind] = source
    try {
      return await work()
    } finally {
      if (was) sources[kind] = was
      else delete sources[kind]
    }
  }

  it('are read when they’re due, from where each got to: the first read only says where it starts', async () => {
    const { inbox, kv, hub, later, now } = await setUp()
    const asked: (string | undefined)[] = []
    let next: Heard[] = [{ sourceId: 'old', text: 'Already there.' }]
    await take('sms', {
      async look(_visit, cursor) {
        asked.push(cursor)
        return { heard: next, cursor: String(asked.length) }
      },
    }, async () => {
      const { listener } = await inbox.put('maya', undefined, { kind: 'sms', name: 'Texts', hearing: 'asked', mode: 'on', number: '+15550100123' })
      const askers = new Askers({ inbox, kv, now })
      const settle = () => new Promise((done) => setTimeout(done, 5))
      await askers.tick(); await settle()
      assert.deepEqual(asked, [undefined])
      assert.equal(hub.state.notes.filter((n) => n.from).length, 0, 'what was there before anyone listened is left alone')
      await askers.tick(); await settle()
      assert.equal(asked.length, 1, 'not again before it’s due')
      later(2 * 60_000)
      next = [{ sourceId: 'new', text: 'Can you call me back?', sender: { address: '+15550100999' } }]
      await askers.tick(); await settle()
      assert.deepEqual(asked, [undefined, '1'])
      assert.deepEqual(hub.state.notes.filter((n) => n.from).map((n) => n.title), ['Can you call me back?'])
      later(2 * 60_000)
      await take('sms', { async look() { throw new Error('Twilio doesn’t take the auth token.') } }, async () => { await askers.tick(); await settle() })
      assert.equal(inbox.listener(listener.id)!.failing, 'Twilio doesn’t take the auth token.')
      askers.stop()
    })
  })

  it('keep a line open while a listener asks, open it again when its keys change, and close it when it stops', async () => {
    const { inbox, kv, now } = await setUp()
    const opened: string[] = []
    const closed: string[] = []
    let hearOn: ((heard: Heard[]) => Promise<unknown>) | undefined
    await take('email', {
      open(visit, hear) {
        opened.push(visit.keys.password ?? '')
        hearOn = hear
        return { close: () => closed.push(visit.keys.password ?? '') }
      },
    }, async () => {
      const { listener } = await inbox.put('maya', undefined, { kind: 'email', name: 'Mail', hearing: 'asked', mode: 'on', mailbox: { host: 'imap.example.com', user: 'support@example.com' } })
      await inbox.setKeys(listener.id, { password: 'one' })
      const askers = new Askers({ inbox, kv, now })
      await askers.tick()
      await askers.tick()
      assert.deepEqual(opened, ['one'])
      assert.equal((await hearOn!([{ sourceId: 'm1', text: 'Hello.' }]) as unknown[]).length, 1)
      await inbox.setKeys(listener.id, { password: 'two' })
      await askers.tick()
      assert.deepEqual([opened, closed], [['one', 'two'], ['one']])
      await inbox.put('maya', listener.id, { mode: 'off' })
      await askers.tick()
      assert.deepEqual(closed, ['one', 'two'])
      askers.stop()
    })
  })
})
