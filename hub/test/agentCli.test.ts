import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { cliArgs, cliVerb, cliVerbs, runnerOnlyTools } from '../../shared/agentCli.ts'
import { Actions } from '../src/actions.ts'
import { Hub } from '../src/hub.ts'
import { MemoryLog } from '../src/log.ts'
import { mcpServer } from '../src/mcp.ts'

// The binders command an agent runs has a verb for each of Binders' tools an agent has (shared/agentCli.ts), so an agent
// that works through the command can do what one on the tools can.

const registered = [...readFileSync(new URL('../src/mcp.ts', import.meta.url), 'utf8').matchAll(/registerTool\('([a-z_]+)'/g)].map((m) => m[1])

describe('the binders command', () => {
  it('has a verb for every tool an agent has, and only the runner’s own tools have none', () => {
    const covered = new Set([...cliVerbs.map((v) => v.tool), ...runnerOnlyTools])
    assert.deepEqual(registered.filter((tool) => !covered.has(tool)), [], 'a tool with no binders verb: add one to shared/agentCli.ts, or to runnerOnlyTools if only a runner calls it')
    assert.deepEqual(cliVerbs.map((v) => v.tool).filter((tool) => !registered.includes(tool)), [], 'a verb for a tool the hub doesn’t have')
    assert.deepEqual(runnerOnlyTools.filter((tool) => !registered.includes(tool)), [])
    assert.equal(new Set(cliVerbs.map((v) => v.verb)).size, cliVerbs.length, 'each verb once')
  })

  it('reads words, flags, JSON and numbers as the tool’s fields', () => {
    assert.deepEqual(cliArgs(cliVerb('card-new')!, ['b1', 'Fix', 'the', 'login', '--done-when', 'It signs in.', '--waits-for', '["card-1"]']), { binder: 'b1', title: 'Fix the login', done_when: 'It signs in.', waits_for: ['card-1'] })
    assert.deepEqual(cliArgs(cliVerb('cards')!, ['--stage', 'ready', '--mine']), { stage: 'ready', mine: true })
    assert.deepEqual(cliArgs(cliVerb('cards')!, ['--mine', 'false']), { mine: false })
    assert.deepEqual(cliArgs(cliVerb('change-set')!, ['--part', '2', '--outline']), { part: 2, outline: true })
    assert.deepEqual(cliArgs(cliVerb('note-move')!, ['n1']), { id: 'n1' }, 'no folder: the top of its binder')
    assert.deepEqual(cliArgs(cliVerb('debrief-send')!, ['card-1', '{"does": "Adds flags.", "risk": "low"}']), { id: 'card-1', does: 'Adds flags.', risk: 'low' })
    assert.throws(() => cliArgs(cliVerb('debrief-send')!, ['card-1', 'not json']), /JSON object/)
    assert.throws(() => cliArgs(cliVerb('debrief-send')!, ['card-1']), /JSON object/)
    assert.throws(() => cliArgs(cliVerb('card-new')!, ['b1', 'T', '--waits-for', 'card-1']), /takes JSON/)
    assert.throws(() => cliArgs(cliVerb('change-set')!, ['--part', 'two']), /takes a number/)
    assert.throws(() => cliArgs(cliVerb('cards')!, ['extra']), /binders cards takes no words/)
    assert.throws(() => cliArgs(cliVerb('card-new')!, ['b1', 'T', '--brief']), /needs a value/)
  })

  it('calls each tool with fields it takes', async () => {
    const hub = new Hub(new MemoryLog())
    await hub.start([
      { type: 'binder.put', binder: { id: 'b1', name: 'Server' } },
      { type: 'agent.put', agent: { id: 'a1', name: 'Builder', owner: 'sam', provider: 'claude', repos: [], binders: ['b1'], skills: [], createdAt: 'then' } as never },
      { type: 'note.put', note: { id: 'n1', title: 'Plan', binderId: 'b1', editedAt: 'now', editors: [], text: '# Plan\n\nAdd a health check.' } },
    ])
    const client = new Client({ name: 'a1', version: '1' })
    const [ours, theirs] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcpServer(hub, new Actions(hub, { forRepo: async () => undefined } as never), 'a1', { issueToken: async () => 'unused', publicUrl: 'http://hub.test' }).connect(theirs), client.connect(ours)])
    const run = async (verb: string, argv: string[]) => {
      const entry = cliVerb(verb)!
      const result = (await client.callTool({ name: entry.tool, arguments: cliArgs(entry, argv) })) as { content: { text: string }[]; isError?: boolean }
      return { text: result.content[0].text, error: !!result.isError }
    }
    try {
      const made = await run('card-new', ['b1', 'Add', 'a', 'health', 'check', '--brief', 'GET /health.', '--size', 'S'])
      assert.equal(made.error, false, made.text)
      assert.equal(hub.state.cards[0].title, 'Add a health check')
      for (const [verb, argv] of [['binders', []], ['cards', ['--binder', 'b1']], ['notes', ['--binder', 'b1']], ['note', ['n1']], ['whoami', []], ['note-new', ['b1', '# Ideas']], ['folder-new', ['b1', 'Specs']], ['note-append', ['n1', 'And', 'a', 'readiness', 'check.']]] as [string, string[]][]) {
        const said = await run(verb, argv)
        assert.equal(said.error, false, `${verb}: ${said.text}`)
      }
      assert.match(hub.state.notes.find((n) => n.id === 'n1')!.text, /And a readiness check\./)
      assert.ok(hub.state.notes.some((n) => n.text.startsWith('# Ideas')))
    } finally {
      await client.close()
    }
  })
})
