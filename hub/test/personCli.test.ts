import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { cliArgs } from '../../shared/agentCli.ts'
import { personVerb, personVerbs } from '../../shared/personCli.ts'
import { subcommands } from '../../runner/src/daemon.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { personServer, type PersonPlace } from '../src/mcpPerson.ts'
import type { BrainSettingsStore } from '../src/brain/settings.ts'
import { seed } from './helpers.ts'

// The binders command a person runs has a verb for each of Binders' tools a person has (shared/personCli.ts).

const registered = [...readFileSync(new URL('../src/mcpPerson.ts', import.meta.url), 'utf8').matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1])

describe('the binders command, for a person', () => {
  it('has a verb for every tool a person has, none taken from the commands that keep this machine’s agents', () => {
    const covered = new Set(personVerbs.map((v) => v.tool))
    assert.deepEqual(registered.filter((tool) => !covered.has(tool)), [], 'a person tool with no binders verb: add one to shared/personCli.ts')
    assert.deepEqual(personVerbs.map((v) => v.tool).filter((tool) => !registered.includes(tool)), [])
    assert.equal(new Set(personVerbs.map((v) => v.verb)).size, personVerbs.length)
    const machine = new Set([...subcommands, 'help', 'agent', 'work', 'sandbox', 'brain', 'login', 'logout'])
    assert.deepEqual(personVerbs.filter((v) => machine.has(v.verb)).map((v) => v.verb), [])
  })

  it('calls each tool with fields it takes', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([...seed(), { type: 'note.put', note: { id: 'n1', title: 'Plan', binderId: 'b1', editedAt: 'now', editors: [], text: '# Plan\n\nAdd a health check.' } }])
    const actions = new Actions(hub, { forRepo: async () => undefined, asUser: () => undefined } as never)
    const place: PersonPlace = { id: 'acme', name: 'Acme', role: 'owner', hub, actions }
    const server = personServer([place], { login: 'you', name: 'you' }, { settings: {} as BrainSettingsStore, url: (space, kind, id) => `http://hub.test/${space}/${kind}/${id}` })
    const [near, far] = InMemoryTransport.createLinkedPair()
    await server.connect(far)
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(near)
    const run = async (verb: string, argv: string[]) => {
      const entry = personVerb(verb)!
      const result = (await client.callTool({ name: entry.tool, arguments: cliArgs(entry, argv) })) as { content: { text: string }[]; isError?: boolean }
      return { text: result.content[0].text, error: !!result.isError }
    }
    try {
      const binder = hub.state.binders[0].id
      const made = await run('card-new', [binder, 'Add', 'a', 'health', 'check', '--held', '--size', 'S', '--note', 'n1'])
      assert.equal(made.error, false, made.text)
      const card = hub.state.cards.find((c) => c.title === 'Add a health check')!
      assert.equal(card.noteId, 'n1')
      for (const [verb, argv] of [['whoami', []], ['binders', []], ['cards', ['--stage', 'proposed']], ['card', [card.id]], ['notes', []], ['note', ['n1']], ['comment', [card.id, 'Start', 'with', 'GET', '/health.']], ['agents', []], ['note-append', ['n1', 'And', 'readiness.']]] as [string, string[]][]) {
        const said = await run(verb, argv)
        assert.equal(said.error, false, `${verb}: ${said.text}`)
      }
      assert.match(hub.state.cards.find((c) => c.id === card.id)!.activity.at(-1)!.text, /Start with GET \/health\./)
      assert.match(hub.state.notes.find((n) => n.id === 'n1')!.text, /And readiness\./)
    } finally {
      await client.close()
    }
  })
})
