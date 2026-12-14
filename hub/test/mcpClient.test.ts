import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { nextFor, type Agent, type Card } from '../../shared/work.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { personServer, type PersonPlace } from '../src/mcpPerson.ts'
import { Scheduler } from '../src/scheduler.ts'
import type { BrainSettingsStore } from '../src/brain/settings.ts'
import { seed } from './helpers.ts'

// A card meant for an MCP client that isn't an agent on the hub, by the name it goes by, as on the Mac app's board:
// someone's own MCP connection, naming itself so, takes it, works it and finishes it, and no agent of the hub's does.

const at = '2026-11-20T12:00:00.000Z'
const agent: Agent = { id: 'a1', name: 'Builder', provider: 'claude', owner: 'you', repos: [], binders: [], skills: [], createdAt: at }
const card = (id: string, extra: Partial<Card> = {}): Card => ({ id, binderId: 'b1', title: `Card ${id}`, brief: '', doneWhen: '', size: 'M', stage: 'ready', createdAt: at, createdBy: 'you', updatedAt: at, waitsFor: [], activity: [], ...extra })

const closers: (() => Promise<void>)[] = []
after(async () => {
  for (const close of closers) await close()
})

async function setUp() {
  const hub = new Hub(new MemoryLog())
  await hub.start([...seed(), { type: 'agent.put', agent }, { type: 'card.put', card: card('c1') }, { type: 'card.put', card: card('c2') }, { type: 'card.put', card: card('c3', { meantFor: 'a1' }) }])
  const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
  const place: PersonPlace = { id: 'acme', name: 'Acme', role: 'owner', hub, actions }
  const connect = async (login: string) => {
    const server = personServer([place], { login, name: login }, { settings: {} as BrainSettingsStore, url: (space, kind, id) => `http://hub.test/${space}/${kind}/${id}` })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(far)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(near)
    closers.push(() => client.close())
    return async (name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean }
      return { error: !!result.isError, text: result.content[0].text }
    }
  }
  return { hub, actions, call: await connect('you'), connect }
}

const of = (hub: Hub, id: string) => hub.state.cards.find((c) => c.id === id)!

describe('a card for an MCP client, by name', () => {
  it('is meant for the name, left alone by the hub’s agents, and taken by someone’s own connection naming itself so', async () => {
    const { hub, actions, call } = await setUp()
    assert.match((await call('assign_task', { id: 'c1', mcp_client: '  Cursor ' })).text, /meant for Cursor, an MCP client/)
    assert.equal(of(hub, 'c1').meantForName, 'Cursor')
    // No agent of the hub's is offered it, or can take it.
    assert.notEqual(nextFor(hub.state, agent)?.id, 'c1')
    await assert.rejects(actions.claim('a1', 'c1'))
    // Found by its name, taken by it and not by another.
    const listed = JSON.parse((await call('list_tasks', { for: 'cursor' })).text) as { id: string; meant_for: string; meant_for_mcp_client: boolean }[]
    assert.deepEqual(listed.map((c) => [c.id, c.meant_for, c.meant_for_mcp_client]), [['c1', 'Cursor', true]])
    assert.match((await call('claim_task', { id: 'c1', agent: 'Codex' })).text, /meant for Cursor/)
    const taken = await call('claim_task', { id: 'c1', agent: 'cursor' })
    assert.equal(taken.error, false, taken.text)
    assert.deepEqual([of(hub, 'c1').stage, of(hub, 'c1').heldBy, of(hub, 'c1').agentId], ['working', { login: 'you', as: 'cursor' }, undefined])
    assert.match(of(hub, 'c1').activity.at(-1)!.text, /@you took it, through cursor/)
  })

  it('is worked, finished and given back through the client that holds it, and nobody else’s', async () => {
    const { hub, call, connect } = await setUp()
    await call('claim_task', { id: 'c2', agent: 'Cursor' })
    // A card meant for no one is anyone's to take; one meant for an agent on the hub is that agent's.
    assert.match((await call('claim_task', { id: 'c3', agent: 'Cursor' })).text, /meant for Builder on the hub/)
    await call('update_task', { id: 'c2', agent: 'Cursor', doing: 'Writing the tests', progress: 0.4 })
    assert.deepEqual([of(hub, 'c2').doing, of(hub, 'c2').progress], ['Writing the tests', 0.4])
    // Someone else, even as the same name, doesn't hold it.
    const other = await connect('other')
    assert.match((await other('update_task', { id: 'c2', agent: 'Cursor', doing: 'Mine now' })).text, /don’t hold that card/)
    assert.match((await other('claim_task', { id: 'c2', agent: 'Cursor' })).text, /Someone else took that card first|isn’t ready/)
    await call('complete_task', { id: 'c2', agent: 'Cursor', summary: 'Tests written.' })
    assert.equal(of(hub, 'c2').stage, 'live')
    assert.match(of(hub, 'c2').activity.at(-1)!.text, /Tests written\.\n\n\(through Cursor\)/)
    // Given back: in Ready again, for the name it was meant for.
    await call('assign_task', { id: 'c1', mcp_client: 'Cursor' })
    await call('claim_task', { id: 'c1', agent: 'Cursor' })
    await call('release_task', { id: 'c1', agent: 'Cursor', why: 'Not today.' })
    assert.deepEqual([of(hub, 'c1').stage, of(hub, 'c1').heldBy, of(hub, 'c1').meantForName], ['ready', undefined, 'Cursor'])
  })

  it('goes back on the board after half an hour with nothing said on it, and to an agent when a person gives it to one', async () => {
    const { hub, actions, call } = await setUp()
    await call('claim_task', { id: 'c1', agent: 'Cursor' })
    const later = new Date(Date.parse(of(hub, 'c1').activity.at(-1)!.at) + 31 * 60_000)
    await new Scheduler(hub, actions, { now: () => later }).tick()
    assert.deepEqual([of(hub, 'c1').stage, of(hub, 'c1').heldBy], ['ready', undefined])
    assert.match(of(hub, 'c1').activity.at(-1)!.text, /Nothing was heard from Cursor for 30 minutes/)
    await call('assign_task', { id: 'c1', mcp_client: 'Cursor' })
    await call('assign_task', { id: 'c1', agent: 'Builder' })
    assert.deepEqual([of(hub, 'c1').meantFor, of(hub, 'c1').meantForName], ['a1', undefined])
    assert.equal(nextFor(hub.state, agent)?.id !== undefined, true)
  })
})

describe('a person’s MCP client on the Network', () => {
  it('is available as soon as it is heard from, by the name it registered with, and once however often it calls', async () => {
    const { hub } = await setUp()
    const heard: number[] = []
    hub.on('presence', () => heard.push(1))
    hub.clientSeen('Maya', 'Claude Code')
    hub.clientSeen('maya', 'claude code')
    assert.equal(heard.length, 1)
    const here = hub.presence()['client:maya:claude code']
    assert.deepEqual(here?.client, { login: 'Maya', as: 'Claude Code' })
    assert.equal(here?.listening, false)
    // An agent of the hub's isn't one, and a call with no name isn't heard.
    hub.clientSeen('maya', '  ')
    assert.deepEqual(Object.keys(hub.presence()).filter((id) => id.startsWith('client:')), ['client:maya:claude code'])
  })
})
