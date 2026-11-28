import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { defaultRunner, nextFor, partsMost, shownStage, workModeOf, type Agent, type Card, type Proposal } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'
import { personServer, type PersonPlace } from '../src/mcpPerson.ts'
import type { BrainSettingsStore } from '../src/brain/settings.ts'
import { note, seed } from './helpers.ts'

// A note is one card: what Distill finds in it are that card's parts, worked together and, where its agents keep one, in
// one shared tree. A note that's a list of separate jobs keeps a card per item.

const at = '2026-11-20T12:00:00.000Z'
const you = { kind: 'user' as const, login: 'you' }
const make = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, name: id, provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: at, runner: { ...defaultRunner }, runnerSeen: { version: '0.20.0', parallel: 3, at }, ...extra })
const text = '# Flags\n\nThe flag catalog.\nThe client that reads it.\nThe admin page.\n'
const proposal = (id: string, quote: string, extra: Partial<Proposal> = {}): Proposal => ({ id, binderId: 'b1', noteId: 'n2', title: `Do ${quote}`, quote, brief: `Brief for ${quote}`, doneWhen: `Done: ${quote}`, size: 'M', by: 'a1', state: 'new', since: at, ...extra })

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const close of closers) await close()
})

async function setUp(agents: Agent[] = [make('a1'), make('a2')]) {
  const hub = new Hub(new MemoryLog())
  await hub.start([
    ...seed(),
    ...agents.map((agent) => ({ type: 'agent.put' as const, agent })),
    { type: 'note.put', note: note('n2', 'Flags', { text }) },
    { type: 'proposal.put', proposal: proposal('p1', 'The flag catalog.', { size: 'S', meantFor: 'a1' }) },
    { type: 'proposal.put', proposal: proposal('p2', 'The client that reads it.', { size: 'L' }) },
    { type: 'proposal.put', proposal: proposal('p3', 'The admin page.', { meantFor: 'a2' }) },
  ])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  actions.watchSwarm()
  return { hub, actions }
}

const cardOf = (hub: Hub, id: string): Card => hub.state.cards.find((c) => c.id === id)!

describe('a note’s reading, accepted', () => {
  it('is one card, with each proposal a part keeping its own words, done-when, size and agent', async () => {
    const { hub, actions } = await setUp()
    const [card, ...parts] = await actions.acceptReading(you, 'n2')
    assert.equal(card.title, 'Flags')
    assert.equal(card.noteId, 'n2')
    assert.equal(card.quote, undefined)
    assert.equal(cardOf(hub, card.id).stage, 'ready')
    assert.equal(cardOf(hub, card.id).sharedTree, true)
    assert.deepEqual(cardOf(hub, card.id).waitsFor, parts.map((p) => p.id))
    assert.deepEqual(parts.map((p) => [p.title, p.quote, p.doneWhen, p.size, p.meantFor, p.parent]), [
      ['Do The flag catalog.', 'The flag catalog.', 'Done: The flag catalog.', 'S', 'a1', card.id],
      ['Do The client that reads it.', 'The client that reads it.', 'Done: The client that reads it.', 'L', undefined, card.id],
      ['Do The admin page.', 'The admin page.', 'Done: The admin page.', 'M', 'a2', card.id],
    ])
    assert.match(parts[0].brief, /part 1 of 3 of “Flags”/)
    // The note marks each part's words, and each proposal knows its part.
    assert.deepEqual(hub.state.notes.find((n) => n.id === 'n2')?.work?.map((w) => w.itemId).sort(), parts.map((p) => p.id).sort())
    assert.deepEqual(hub.state.proposals.map((p) => [p.state, p.cardId]), parts.map((p) => ['accepted', p.id]))
    // The whole is never offered; its parts are.
    for (const agent of hub.state.agents) assert.notEqual(nextFor(hub.state, agent)?.id, card.id)
    assert.equal(nextFor(hub.state, hub.state.agents[0])?.parent, card.id)
  })

  it('is never in Ready without its parts, however the board is read meanwhile', async () => {
    const { hub, actions } = await setUp()
    const seen: string[] = []
    hub.on('entries', () => {
      const card = hub.state.cards.find((c) => !c.parent)
      if (card) seen.push(`${card.stage}:${hub.state.cards.filter((c) => c.parent === card.id).length}`)
    })
    await actions.acceptReading(you, 'n2')
    assert.ok(seen.every((s) => !s.startsWith('ready:') || s === 'ready:3'), seen.join(' '))
    assert.equal(seen.at(-1), 'ready:3')
  })

  it('works its parts on branches of their own when one is for an agent that keeps no shared tree', async () => {
    const { hub, actions } = await setUp([make('a1'), make('a2', { runner: { ...defaultRunner, tool: 'codex' } })])
    const [card] = await actions.acceptReading(you, 'n2')
    assert.equal(cardOf(hub, card.id).sharedTree, undefined)
  })

  it('makes one proposal a card of its own, and takes only the ones given', async () => {
    const { hub, actions } = await setUp()
    const [only] = await actions.acceptReading(you, 'n2', { ids: ['p2'] })
    assert.equal(only.parent, undefined)
    assert.equal(only.quote, 'The client that reads it.')
    assert.equal(hub.state.cards.filter((c) => c.parent).length, 0)
    assert.deepEqual(hub.state.proposals.filter((p) => p.state === 'new').map((p) => p.id), ['p1', 'p3'])
  })

  it(`refuses more than ${partsMost} parts: that note is more than one change`, async () => {
    const { hub, actions } = await setUp()
    for (let i = 0; i < partsMost; i++) await hub.record({ kind: 'hub' }, { type: 'proposal.put', proposal: proposal(`x${i}`, 'The flag catalog.', { title: `Extra ${i}` }) })
    await assert.rejects(actions.acceptReading(you, 'n2'), /more than one card holds/)
    assert.equal(hub.state.cards.length, 0)
    assert.ok(hub.state.proposals.every((p) => p.state === 'new'))
  })
})

describe('the branch a note’s work goes to', () => {
  it('is set on the note, carried by the cards made from it and by those still waiting, and given to agents', async () => {
    const { hub, actions } = await setUp()
    const waiting = await actions.createCard(you, { binderId: 'b1', title: 'Made before', noteId: 'n2' })
    await assert.rejects(actions.setNoteBase('you', 'n2', 'bad..name'), /isn’t a branch’s name/)
    await actions.setNoteBase('you', 'n2', 'v0.19')
    assert.equal(hub.state.cards.find((c) => c.id === waiting.id)?.base, 'v0.19')
    const [card, ...parts] = await actions.acceptReading(you, 'n2')
    assert.deepEqual([card.base, ...parts.map((p) => p.base)], ['v0.19', 'v0.19', 'v0.19', 'v0.19'])
    const byHand = await actions.createCard(you, { binderId: 'b1', title: 'Elsewhere', base: 'release/2' })
    const [part] = await actions.splitCard('you', byHand.id, [{ title: 'A' }, { title: 'B' }])
    assert.equal(part.base, 'release/2')
    // Cleared: back to each repo's default branch, for what's still waiting.
    const more = await actions.createCard(you, { binderId: 'b1', title: 'Later', noteId: 'n2' })
    await actions.setNoteBase('you', 'n2', null)
    assert.equal(hub.state.cards.find((c) => c.id === more.id)?.base, undefined)
  })
})

describe('how a note’s work goes on the board', () => {
  it('is one card unless the note, or its folder’s rule, says a card per item', async () => {
    const { hub, actions } = await setUp()
    const n2 = () => hub.state.notes.find((n) => n.id === 'n2')!
    assert.equal(workModeOf(hub.state, n2()), 'one-card')
    await hub.record(you, { type: 'note.move', id: 'n2', binderId: 'b1', folderId: 'f1' })
    await actions.setFolderRule('you', 'f1', { workMode: 'card-per-item' })
    assert.equal(workModeOf(hub.state, n2()), 'card-per-item')
    await actions.setNoteWorkMode('you', 'n2', 'one-card')
    assert.equal(workModeOf(hub.state, n2()), 'one-card')
    await actions.setNoteWorkMode('you', 'n2', null)
    assert.equal(workModeOf(hub.state, n2()), 'card-per-item')
  })

  it('shows a card with parts where its parts are', () => {
    const part = (stage: Card['stage'], extra: Partial<Card> = {}) => ({ stage, ...extra })
    assert.equal(shownStage({ stage: 'ready' }, []), 'ready')
    assert.equal(shownStage({ stage: 'ready' }, [part('ready'), part('working')]), 'working')
    assert.equal(shownStage({ stage: 'ready' }, [part('working'), part('blocked')]), 'blocked')
    assert.equal(shownStage({ stage: 'ready' }, [part('working'), part('working', { needsYou: 'Which one?' })]), 'blocked')
    assert.equal(shownStage({ stage: 'ready' }, [part('live'), part('review')]), 'review')
    assert.equal(shownStage({ stage: 'ready', sharedTree: true }, [part('live'), part('live')]), 'working', 'being shipped')
    assert.equal(shownStage({ stage: 'review', sharedTree: true }, [part('live'), part('live')]), 'review')
  })
})

describe('MCP', () => {
  it('a person accepts a note’s proposals as its one card, or a card each', async () => {
    const { hub, actions } = await setUp()
    const place: PersonPlace = { id: 'acme', name: 'Acme', role: 'owner', hub, actions }
    const server = personServer([place], { login: 'you', name: 'You' }, { settings: {} as BrainSettingsStore, url: (space, kind, id) => `http://hub.test/${space}/${kind}/${id}` })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(far)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(near)
    closers.push(() => client.close())
    const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0].text)
    const own = await call('accept_proposals', { note: 'n2', ids: ['p1', 'p2'], own_cards: true })
    assert.deepEqual(own.cards.map((c: { title: string }) => c.title), ['Do The flag catalog.', 'Do The client that reads it.'])
    assert.equal(hub.state.cards.some((c) => c.parent), false)
    await hub.record({ kind: 'hub' }, { type: 'proposal.put', proposal: proposal('p4', 'The flag catalog.', { title: 'Another' }) })
    const one = await call('accept_proposals', { note: 'n2' })
    assert.equal(one.card.title, 'Flags')
    assert.deepEqual(one.parts.map((p: { title: string }) => p.title), ['Do The admin page.', 'Another'])
    assert.equal(one.shared_tree, true)
  })

  it('a person ties a card made by hand to the note it came from, and its parts with it', async () => {
    const { hub, actions } = await setUp()
    const place: PersonPlace = { id: 'acme', name: 'Acme', role: 'owner', hub, actions }
    const server = personServer([place], { login: 'you', name: 'You' }, { settings: {} as BrainSettingsStore, url: (space, kind, id) => `http://hub.test/${space}/${kind}/${id}` })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(far)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(near)
    closers.push(() => client.close())
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { error: !!result.isError, text: result.content[0].text }
    }
    const made = JSON.parse((await call('create_task', { binder: 'b1', title: 'The catalog', note: 'Flags', quote: 'The flag catalog.' })).text) as { id: string }
    const card = hub.state.cards.find((c) => c.id === made.id)!
    assert.deepEqual([card.noteId, card.quote], ['n2', 'The flag catalog.'])
    assert.ok(hub.state.notes.find((n) => n.id === 'n2')?.work?.some((w) => w.itemId === made.id))
    assert.match((await call('create_task', { binder: 'b1', title: 'X', note: 'Flags', quote: 'Not in it.' })).text, /word for word/)
    // One made without its note, split, then tied to it: it and its parts are the note's.
    const loose = await actions.createCard(you, { binderId: 'b1', title: 'Flags, by hand', stage: 'proposed' })
    await actions.splitCard('you', loose.id, [{ title: 'A' }, { title: 'B' }])
    const linked = await call('link_task', { id: loose.id, note: 'n2' })
    assert.equal(linked.error, false, linked.text)
    assert.ok(hub.state.cards.filter((c) => c.id === loose.id || c.parent === loose.id).every((c) => c.noteId === 'n2'))
    assert.match(hub.state.cards.find((c) => c.id === loose.id)!.activity.at(-1)!.text, /From the note “Flags”/)
  })

  it('Distill says which kind of note it is, and when a reading is more than one change', async () => {
    const { hub, actions } = await setUp()
    const server = mcpServer(hub, actions, 'a1', { issueToken: async () => 'unused', publicUrl: 'http://hub.test' })
    const [ours, theirs] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'a1', version: '1' })
    await Promise.all([server.connect(theirs), client.connect(ours)])
    closers.push(() => client.close())
    const longer = Array.from({ length: 9 }, (_, i) => `Step ${i}.`)
    await hub.record(you, { type: 'note.put', note: note('n2', 'Flags', { text: `${text}${longer.join('\n')}\n` }) })
    const said = ((await client.callTool({ name: 'propose_work_items', arguments: { note: 'n2', items: longer.map((quote) => ({ title: quote, quote })) } })) as { content: { text: string }[] }).content[0].text
    const answer = JSON.parse(said)
    assert.equal(answer.proposed, 9, said)
    // The earlier reading, an hour and more before, was replaced: these nine are what's waiting.
    assert.equal(answer.replaced_from_before, 3)
    assert.equal(answer.work_mode, 'one-card')
    assert.match(answer.note, /9 parts are waiting/)
  })
})

// A note that holds several changes, each written up in a note it links to (a release and its features' specs), is read
// change by change: what's proposed from each linked note is that note's one card, and what the note holds itself is a
// card of its own each.
describe('a reading done change by change', () => {
  const release = '# Release\n\n- [[Spec A]]\n- [[Spec B]]\n- Fix the sign-up bug.\n'
  const specA = '# Spec A\n\nA models.\nA endpoints.\n'
  const specB = '# Spec B\n\nB models.\nB scanner.\nB screen.\n'
  const lines = (n: number) => Array.from({ length: n }, (_, i) => `Step ${i + 1}.`).join('\n')

  async function release13(extraA = '') {
    const hub = new Hub(new MemoryLog())
    await hub.start([
      ...seed(),
      { type: 'agent.put', agent: make('a1') },
      { type: 'agent.put', agent: make('a2') },
      { type: 'note.put', note: note('r1', 'Release', { text: release }) },
      { type: 'note.put', note: note('sa', 'Spec A', { text: specA + extraA }) },
      { type: 'note.put', note: note('sb', 'Spec B', { text: specB }) },
      { type: 'note.put', note: note('lone', 'Unlinked', { text: '# Unlinked\n\nNot linked.\n' }) },
    ])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    actions.watchSwarm()
    const { proposeWork } = await import('../src/proposals.ts')
    const propose = (items: Parameters<typeof proposeWork>[4]) => proposeWork(hub, you, 'you', hub.state.notes.find((n) => n.id === 'r1')!, items)
    return { hub, actions, propose }
  }

  it('makes one card per linked note, titled after it and tied to it, and a card of its own for what the note holds itself', async () => {
    const { hub, actions, propose } = await release13()
    const { added, skipped } = await propose([
      { title: 'A models', quote: 'A models.', from_note: 'Spec A', meant_for: 'a1' },
      { title: 'A endpoints', quote: 'A endpoints.', from_note: 'spec a' },
      { title: 'B models', quote: 'B models.', from_note: 'sb' },
      { title: 'B scanner', quote: 'B scanner.', from_note: 'Spec B' },
      { title: 'B screen', quote: 'B screen.', from_note: 'Spec B', meant_for: 'a2' },
      { title: 'The sign-up bug', quote: 'Fix the sign-up bug.' },
    ])
    assert.equal(added.length, 6)
    assert.deepEqual(skipped, [])
    assert.deepEqual(hub.state.proposals.filter((p) => p.state === 'new').map((p) => [p.noteId, p.fromNoteId]), [
      ['r1', 'sa'], ['r1', 'sa'], ['r1', 'sb'], ['r1', 'sb'], ['r1', 'sb'], ['r1', undefined],
    ])
    const made = await actions.acceptReading(you, 'r1')
    const tops = made.filter((c) => !c.parent)
    assert.deepEqual(tops.map((c) => [c.title, c.noteId]), [['Spec A', 'sa'], ['Spec B', 'sb'], ['The sign-up bug', 'r1']])
    const partsOf = (id: string) => made.filter((c) => c.parent === id)
    assert.deepEqual(partsOf(tops[0].id).map((p) => [p.quote, p.noteId, p.meantFor]), [['A models.', 'sa', 'a1'], ['A endpoints.', 'sa', undefined]])
    assert.deepEqual(partsOf(tops[1].id).map((p) => [p.quote, p.noteId, p.meantFor]), [['B models.', 'sb', undefined], ['B scanner.', 'sb', undefined], ['B screen.', 'sb', 'a2']])
    assert.equal(partsOf(tops[2].id).length, 0)
    assert.equal(cardOf(hub, tops[0].id).sharedTree, true)
    assert.match(partsOf(tops[1].id)[0].brief, /part 1 of 3 of “Spec B”/)
    // Each linked note shows its own card's parts; the release note shows what it holds itself.
    const work = (id: string) => (hub.state.notes.find((n) => n.id === id)!.work ?? []).map((w) => w.quote)
    assert.deepEqual(work('sa'), ['A models.', 'A endpoints.'])
    assert.deepEqual(work('sb'), ['B models.', 'B scanner.', 'B screen.'])
    assert.deepEqual(work('r1'), ['Fix the sign-up bug.'])
    assert.ok(hub.state.proposals.every((p) => p.state === 'accepted' && p.cardId))
  })

  it('takes words only from a note the read note links to, word for word, and only once', async () => {
    const { propose } = await release13()
    const first = await propose([
      { title: 'Not linked', quote: 'Not linked.', from_note: 'Unlinked' },
      { title: 'Not its words', quote: 'B models.', from_note: 'Spec A' },
      { title: 'A models', quote: 'A models.', from_note: 'Spec A' },
    ])
    assert.equal(first.added.length, 1)
    assert.deepEqual(first.skipped, [
      'Not linked: from_note “Unlinked” isn’t a note this one links to',
      'Not its words: its quote isn’t in “Spec A” word for word',
    ])
    const again = await propose([{ title: 'A models again', quote: 'A models.', from_note: 'Spec A' }])
    assert.deepEqual(again.skipped, ['A models again: already proposed or on the board'])
  })

  it('refuses a change with more parts than a card holds, naming its note, and takes nothing', async () => {
    const { hub, actions, propose } = await release13(`${lines(partsMost + 1)}\n`)
    await propose(Array.from({ length: partsMost + 1 }, (_, i) => ({ title: `Step ${i + 1}`, quote: `Step ${i + 1}.`, from_note: 'Spec A' })))
    await assert.rejects(actions.acceptReading(you, 'r1'), /13 parts from “Spec A” are more than one card holds \(12\)/)
    assert.ok(hub.state.proposals.every((p) => p.state === 'new'))
  })

  it('gives each change’s card the release note’s target branch when its own note has none', async () => {
    const { hub, actions, propose } = await release13()
    await actions.setNoteBase('you', 'r1', 'release/1.2')
    await propose([
      { title: 'A models', quote: 'A models.', from_note: 'Spec A' },
      { title: 'A endpoints', quote: 'A endpoints.', from_note: 'Spec A' },
      { title: 'B models', quote: 'B models.', from_note: 'Spec B' },
    ])
    const [card, ...rest] = await actions.acceptReading(you, 'r1')
    const parts = rest.filter((c) => c.parent === card.id)
    const alone = rest.find((c) => !c.parent)!
    assert.equal(cardOf(hub, card.id).base, 'release/1.2')
    assert.deepEqual(parts.map((p) => p.base), ['release/1.2', 'release/1.2'])
    // A change with one item is a card of its own, on the same branch.
    assert.deepEqual([alone.title, alone.noteId, cardOf(hub, alone.id).base], ['B models', 'sb', 'release/1.2'])
  })
})
