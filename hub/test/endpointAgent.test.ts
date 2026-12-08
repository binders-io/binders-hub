import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Actions } from '../src/actions.ts'
import { GitHubConnection } from '../src/githubConnection.ts'
import { Sealer } from '../src/secrets.ts'
import { Hub } from '../src/hub.ts'
import { MemoryKV } from '../src/kv.ts'
import { MemoryLog } from '../src/log.ts'
import { BrainSettingsStore } from '../src/brain/settings.ts'
import { EndpointAgents, endpointRules, whatsWrongWithEndpoint } from '../src/agent/endpoint.ts'
import type { LoopTurn, Step, StepModel, ToolSpec } from '../../shared/agent.ts'
import type { AgentEndpoint } from '../../shared/work.ts'
import { note, seed, until } from './helpers.ts'

const call = (id: string, name: string, input: unknown = {}) => ({ id, name, input })
const says = (text: string): Step => ({ text, calls: [], stop: 'end' })
const wants = (...calls: ReturnType<typeof call>[]): Step => ({ text: '', calls, stop: 'tools' })
const everything = { cards: true, chats: true, debriefs: true, challenges: true }
const foundry: AgentEndpoint = { kind: 'openai', baseUrl: 'https://acme.openai.azure.com/openai/v1', model: 'gpt-deploy', takes: everything }

/** A model that plays a script once for each piece of work it's given, and keeps what it was asked. */
function scripted() {
  const asked: { system: string; turns: LoopTurn[]; tools: ToolSpec[]; effort?: string }[] = []
  let play: (turns: LoopTurn[], n: number) => Step = () => says('Nothing to do.')
  let n = 0
  const model: StepModel = {
    label: 'scripted',
    step: async (input) => {
      asked.push({ system: input.system, turns: structuredClone(input.turns), tools: input.tools, ...(input.effort ? { effort: input.effort } : {}) })
      // A new piece of work starts with one turn: the count begins again.
      if (input.turns.length === 1) n = 0
      const step = play(input.turns, n++)
      // Someone watching gets its words as they're written, in two pieces.
      if (input.onDelta && step.text) for (const piece of [step.text.slice(0, 5), step.text.slice(5)]) input.onDelta({ kind: 'text', text: piece })
      return step
    },
  }
  return { model, asked, plays: (next: typeof play) => { play = next } }
}

async function setUp(endpoint: AgentEndpoint = foundry, options: { steps?: number } = {}) {
  const hub = new Hub(new MemoryLog())
  await hub.start(seed())
  const kv = new MemoryKV()
  const sealer = new Sealer('test-secret')
  const actions = new Actions(hub, new GitHubConnection(new MemoryKV(), sealer, { webUrl: 'http://unused', apiUrl: 'http://unused' }, {}))
  const settings = await new BrainSettingsStore(new MemoryKV(), sealer, {}).load()
  const script = scripted()
  const endpoints = new EndpointAgents({ hub, actions, kv, sealer, brain: settings, model: () => script.model, waitSeconds: 1, againMs: 10, limits: options.steps ? { steps: options.steps } : {} })
  const agent = await actions.putAgent('ana', { name: 'Foundry', provider: 'other', repos: [], binders: [], skills: [], runsOn: 'This hub', endpoint })
  endpoints.start()
  const cardNow = (id: string) => hub.state.cards.find((c) => c.id === id)!
  return { hub, kv, actions, endpoints, agent, cardNow, ...script, close: () => endpoints.stop() }
}

describe('an agent that is a model, run by the hub', () => {
  it('takes a card given to it by name, does it through the hub’s tools, and finishes it', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a welcome note', brief: 'A short note welcoming new people.', stage: 'ready', meantFor: set.agent.id })
      set.plays((_turns, n) => [
        wants(call('c1', 'claim_task', { id: card.id })),
        wants(call('c2', 'create_note', { binder: 'b1', text: '# Welcome\n\nGlad you’re here.\n' })),
        wants(call('c3', 'complete_task', { id: card.id, summary: 'Wrote the note “Welcome”.' })),
        says('Done.'),
      ][n] ?? says('Done.'))
      await until(() => set.cardNow(card.id).stage === 'live')
      assert.ok(set.hub.state.notes.some((n) => n.title === 'Welcome'), 'the note it wrote is there')
      assert.equal(set.cardNow(card.id).activity.some((a) => a.kind === 'completed' && /Wrote the note/.test(a.text ?? '')), true)
      const [first] = set.asked
      assert.ok(first.system.includes(endpointRules))
      assert.match(first.system, /wait_for_work \(or list_tasks\) finds a card/, 'told what every agent is told')
      const offered = (first.turns[0] as Extract<LoopTurn, { role: 'user' }>).text
      assert.match(offered, /^This card is meant for you\. Take it with claim_task/)
      assert.ok(offered.includes(card.id))
      const names = first.tools.map((tool) => tool.name)
      for (const tool of ['claim_task', 'get_note', 'create_note', 'propose_work_items', 'complete_task', 'release_task', 'chat_reply', 'send_debrief', 'send_challenge']) assert.ok(names.includes(tool), tool)
      for (const tool of ['wait_for_work', 'repo_token', 'create_agent', 'report_diff', 'ask_permission', 'assign_task', 'message_agent']) assert.ok(!names.includes(tool), `not given ${tool}`)
    } finally {
      await set.close()
    }
  })

  it('shows what its model writes on the card it’s working as it comes, each reply whole once its step is', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a welcome note', brief: 'A short note.', stage: 'ready', meantFor: set.agent.id })
      const heard: { card: string; kind: string; text: string }[] = []
      set.hub.on('typing', (now) => heard.push(now))
      set.plays((_turns, n) => [
        wants(call('c1', 'claim_task', { id: card.id })),
        { text: 'Writing the welcome note.', calls: [call('c2', 'create_note', { binder: 'b1', text: '# Welcome\n' })], stop: 'tools' } as Step,
        wants(call('c3', 'complete_task', { id: card.id, summary: 'Wrote it.' })),
        says('Done.'),
      ][n] ?? says('Done.'))
      await until(() => set.cardNow(card.id).stage === 'live')
      await until(() => heard.some((t) => t.text === 'Done.'))
      assert.ok(heard.every((t) => t.card === card.id))
      const whole = heard.filter((t) => t.text).map((t) => t.text)
      assert.ok(whole.includes('Writing the welcome note.'), JSON.stringify(heard))
      assert.ok(!whole.some((t) => t.startsWith('Writing the welcome note.Done')), 'each reply starts afresh')
      assert.deepEqual(heard.at(-1), { card: card.id, kind: 'text', text: '' })
    } finally {
      await set.close()
    }
  })

  it('stops when a person stops its card, even in the middle of a step whose model doesn’t heed it, and leaves the card where they put it', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a welcome note', brief: 'A short note.', stage: 'ready', meantFor: set.agent.id })
      let asked = 0
      let thinking = false
      let finish: (step: Step) => void = () => {}
      // A model whose request can't be called off: its step ends when it ends, whatever the agent's signal says.
      set.model.step = async () => {
        asked++
        if (asked === 1) return wants(call('c1', 'claim_task', { id: card.id }))
        thinking = true
        return new Promise<Step>((done) => { finish = done })
      }
      await until(() => thinking && set.cardNow(card.id).stage === 'working')
      await set.actions.stopCard('ana', card.id)
      assert.equal(set.cardNow(card.id).stage, 'proposed')
      // What the step comes back with, after the card was stopped, isn't acted on.
      finish(wants(call('c2', 'complete_task', { id: card.id, summary: 'Wrote it.' })))
      await new Promise((go) => setTimeout(go, 300))
      assert.equal(set.cardNow(card.id).stage, 'proposed')
      assert.equal(set.cardNow(card.id).activity.some((a) => a.kind === 'completed' || a.kind === 'released'), false, 'neither finished nor given back by the agent')
      assert.equal(asked, 2, 'its model isn’t asked again')
    } finally {
      await set.close()
    }
  })

  it('reads what a person writes on its card while it works, at its next step', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a welcome note', brief: 'A short note.', stage: 'ready', meantFor: set.agent.id })
      const seen: LoopTurn[][] = []
      let reading = false
      let go: () => void = () => {}
      const gate = new Promise<void>((done) => { go = done })
      set.model.step = async (input) => {
        seen.push(structuredClone(input.turns))
        const n = seen.length
        if (n === 1) return wants(call('c1', 'claim_task', { id: card.id }))
        if (n === 2) {
          reading = true
          await gate
          return wants(call('c2', 'create_note', { binder: 'b1', text: '# Welcome\n' }))
        }
        if (n === 3) return wants(call('c3', 'complete_task', { id: card.id, summary: 'Wrote it, in the brand green.' }))
        return says('Done.')
      }
      await until(() => reading)
      await set.actions.comment('ana', card.id, 'Use the brand green for the heading.')
      go()
      await until(() => set.cardNow(card.id).stage === 'live')
      const told = seen[2].at(-1) as Extract<LoopTurn, { role: 'user' }>
      assert.equal(told.role, 'user')
      assert.equal(told.text, 'People wrote on your Binders card while you were working:\nana: Use the brand green for the heading.\nTake it into account and carry on.')
      assert.equal(seen.slice(3).some((turns) => turns.filter((t) => t.role === 'user' && t.text.startsWith('People wrote')).length > 1), false, 'told once')
    } finally {
      await set.close()
    }
  })

  it('distills a note when a folder’s rule names it: reads the note, proposes its work items, and finishes', async () => {
    const set = await setUp()
    try {
      await set.actions.setFolderRule('ana', 'f1', { distill: true, agentId: set.agent.id, quietMinutes: 1 })
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'note.put', note: note('plan', 'Annual plans', { folderId: 'f1', editedAt: new Date().toISOString(), text: '# Annual plans\n\nShow the saving on the receipt. Email a reminder 30 days before renewal.\n' }) })
      set.plays((turns, n) => {
        const id = /"id":\s*"([^"]+)"/.exec((turns[0] as Extract<LoopTurn, { role: 'user' }>).text)?.[1] ?? ''
        return [
          wants(call('c1', 'claim_task', { id })),
          wants(call('c2', 'get_note', { id: 'plan' })),
          wants(call('c3', 'propose_work_items', { note: 'plan', items: [{ title: 'Show the saving on the receipt', quote: 'Show the saving on the receipt.', size: 'S' }, { title: 'Renewal reminder', quote: 'Email a reminder 30 days before renewal.', size: 'M' }] })),
          wants(call('c4', 'complete_task', { id, summary: 'Proposed two work items.' })),
          says('Done.'),
        ][n] ?? says('Done.')
      })
      await set.actions.distillDue(new Date(Date.now() + 3 * 60_000))
      await until(() => set.hub.state.proposals.filter((p) => p.noteId === 'plan').length === 2)
      assert.deepEqual(set.hub.state.proposals.filter((p) => p.noteId === 'plan').map((p) => [p.title, p.size, p.by]), [['Show the saving on the receipt', 'S', set.agent.id], ['Renewal reminder', 'M', set.agent.id]])
      await until(() => set.hub.state.cards.some((c) => c.distillRule && c.stage === 'live'))
      // What it read came back to it as material: the note's words were in a tool's result, not in its instructions.
      const read = set.asked.flatMap((a) => a.turns.flatMap((turn) => (turn.role === 'tool' ? turn.results.map((r) => r.text) : []))).join('\n')
      assert.match(read, /Show the saving on the receipt/)
    } finally {
      await set.close()
    }
  })

  it('leaves a card that’s open to anyone alone: it has no machine, and such a card is usually code', async () => {
    const set = await setUp()
    try {
      const open = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Fix the login page', stage: 'ready' })
      const mine = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Tidy the notes', stage: 'ready', meantFor: set.agent.id })
      set.plays((turns, n) => {
        const id = /"id":\s*"([^"]+)"/.exec((turns[0] as Extract<LoopTurn, { role: 'user' }>).text)?.[1] ?? ''
        return [wants(call('c1', 'claim_task', { id })), wants(call('c2', 'complete_task', { id, summary: 'Tidied.' })), says('Done.')][n] ?? says('Done.')
      })
      await until(() => set.cardNow(mine.id).stage === 'live')
      assert.equal(set.cardNow(open.id).stage, 'ready')
      assert.equal(set.cardNow(open.id).agentId, undefined)
      assert.equal(set.asked.every((a) => !(a.turns[0] as Extract<LoopTurn, { role: 'user' }>).text.includes(open.id)), true, 'it was never shown to the model')
    } finally {
      await set.close()
    }
  })

  it('takes a card that was open to anyone when it was made, once a person gives it to it by name', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Sum up the week', stage: 'ready' })
      set.plays((turns, n) => {
        const id = /"id":\s*"([^"]+)"/.exec((turns[0] as Extract<LoopTurn, { role: 'user' }>).text)?.[1] ?? ''
        return [wants(call('c1', 'claim_task', { id })), wants(call('c2', 'complete_task', { id, summary: 'Summed up.' })), says('Done.')][n] ?? says('Done.')
      })
      // Open to anyone: it waits past it, more than once, and its model is never shown it.
      await new Promise((done) => setTimeout(done, 1300))
      assert.equal(set.asked.length, 0)
      // Given to it by name, as the board does it: what it passed over before is its to take now.
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'card.update', id: card.id, fields: { meantFor: set.agent.id, stage: 'ready', agentId: undefined }, activity: { at: new Date().toISOString(), by: 'ana', kind: 'moved', text: 'Gave it to Foundry' } })
      await until(() => set.cardNow(card.id).stage === 'live')
    } finally {
      await set.close()
    }
  })

  it('doesn’t take a card again that its model left where it was, until a person gives it to it again', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Fix the login page', stage: 'ready', meantFor: set.agent.id })
      // A model that only talks: the card stays ready, meant for it, and held by nobody.
      set.plays(() => says('That needs an agent with a machine.'))
      await until(() => set.asked.length === 1)
      await new Promise((done) => setTimeout(done, 1500))
      assert.equal(set.asked.length, 1, 'asked once, not over and over')
      assert.deepEqual([set.cardNow(card.id).stage, set.cardNow(card.id).agentId], ['ready', undefined])
      // A person gives it the card again: tried again, once.
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'card.update', id: card.id, fields: { meantFor: set.agent.id, stage: 'ready', agentId: undefined }, activity: { at: new Date(Date.now() + 1000).toISOString(), by: 'ana', kind: 'moved', text: 'Gave it to Foundry' } })
      await until(() => set.asked.length === 2)
      await new Promise((done) => setTimeout(done, 1500))
      assert.equal(set.asked.length, 2)
    } finally {
      await set.close()
    }
  })

  it('puts a card back, saying why, when it runs out of room or stops half way', async () => {
    const set = await setUp(foundry, { steps: 2 })
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Rewrite every note', stage: 'ready', meantFor: set.agent.id })
      set.plays((_turns, n) => (n === 0 ? wants(call('c1', 'claim_task', { id: card.id })) : n === 1 ? wants(call('c2', 'list_notes', {})) : says('Still going.')))
      await until(() => set.cardNow(card.id).activity.some((a) => /ran out of room/.test(a.text ?? '')))
      assert.equal(set.cardNow(card.id).agentId, undefined, 'nobody holds it')
      assert.notEqual(set.cardNow(card.id).stage, 'working')
      // It isn't taken again by the same run: a person has it from here.
      const asked = set.asked.length
      await new Promise((done) => setTimeout(done, 1500))
      assert.equal(set.asked.length, asked)
    } finally {
      await set.close()
    }
  })

  it('leaves a card it asked a person about waiting for the answer', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Name the release', stage: 'ready', meantFor: set.agent.id })
      set.plays((_turns, n) => [wants(call('c1', 'claim_task', { id: card.id })), wants(call('c2', 'ask', { id: card.id, question: 'Which name: Aurora or Borealis?' })), says('Asked.')][n] ?? says('Asked.'))
      await until(() => !!set.cardNow(card.id).needsYou)
      assert.equal(set.cardNow(card.id).needsYou, 'Which name: Aurora or Borealis?')
      assert.equal(set.cardNow(card.id).agentId, set.agent.id, 'it still holds the card')
    } finally {
      await set.close()
    }
  })

  it('writes its Log on the card as it works: what it says, the tools it used with what came back, and what its run took', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Sum up the first note', stage: 'ready', meantFor: set.agent.id })
      let n = 0
      set.model.step = async () => {
        n++
        if (n === 1) return { ...wants(call('c1', 'claim_task', { id: card.id })), usage: { in: 100, out: 10 } }
        if (n === 2) return { text: 'Reading the note first.', calls: [call('c2', 'get_note', { id: 'n1' }), call('c3', 'get_note', { id: 'nowhere' })], stop: 'tools', usage: { in: 200, out: 20 } }
        if (n === 3) return { ...wants(call('c4', 'complete_task', { id: card.id, summary: 'Summed it up.' })), usage: { in: 300, out: 30 } }
        return { ...says('Summed it up.'), usage: { in: 400, out: 40 } }
      }
      await until(() => set.cardNow(card.id).activity.some((a) => a.kind === 'ran'))
      const log = set.cardNow(card.id).activity.filter((a) => a.by === set.agent.id && ['said', 'step', 'ran'].includes(a.kind)).map((a) => [a.kind, a.tool ?? '', a.text, a.result ?? ''])
      assert.deepEqual(log.map(([kind, tool, text]) => [kind, tool, text]), [
        ['said', '', 'Reading the note first.'],
        ['step', 'binders:get_note', 'n1'],
        ['step', 'binders:get_note', 'nowhere'],
        ['said', '', 'Summed it up.'],
        ['ran', '', 'A run ended: 1,100 tokens · 1 min'],
      ])
      assert.match(log[1][3], /First note/, 'what came back')
      assert.match(log[2][3], /^Failed: /)
      assert.equal(set.cardNow(card.id).tokens, 1100)
    } finally {
      await set.close()
    }
  })

  it('writes a debrief as hard as the person asked it to think, and works a card at its model’s own', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Add a health check', stage: 'review' })
      set.plays((_turns, n) => n === 0 ? wants(call('d1', 'send_debrief', { id: card.id, doing: 'Reading the Change Set' })) : says('Done.'))
      await set.actions.askDebrief('ana', card.id, set.agent.id, 'high')
      await until(() => set.asked.length >= 2)
      assert.deepEqual(set.asked.map((a) => a.effort), ['high', 'high'], 'every step of it')

      const before = set.asked.length
      set.plays(() => says('Nothing to do.'))
      await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a note', stage: 'ready', meantFor: set.agent.id })
      await until(() => set.asked.length > before)
      assert.equal(set.asked[before].effort, undefined)
    } finally {
      await set.close()
    }
  })

  it('carries on from where it was when a person answers its question, with what it read and did so far', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Name the release', stage: 'ready', meantFor: set.agent.id })
      const seen: LoopTurn[][] = []
      set.model.step = async (input) => {
        seen.push(structuredClone(input.turns))
        return [
          wants(call('c1', 'claim_task', { id: card.id })),
          wants(call('c2', 'get_note', { id: 'n1' })),
          wants(call('c3', 'ask', { id: card.id, question: 'Which name: Aurora or Borealis?' })),
          says('Asked.'),
          wants(call('c4', 'complete_task', { id: card.id, summary: 'Named it Aurora.' })),
          says('Done.'),
        ][seen.length - 1] ?? says('Done.')
      }
      await until(() => !!set.cardNow(card.id).needsYou)
      await set.actions.comment('ana', card.id, 'Aurora.')
      await until(() => set.cardNow(card.id).stage === 'live')
      // The step after the answer: the conversation it had, then the card again and what to do with it.
      const after = seen[4]
      const said = (turn: LoopTurn | undefined) => (turn?.role === 'user' ? turn.text : '')
      assert.match(said(after[0]), /^This card is meant for you/, 'its first ask, as it was')
      assert.deepEqual(after.filter((t) => t.role === 'assistant').flatMap((t) => (t.role === 'assistant' ? t.calls.map((c) => c.name) : [])), ['claim_task', 'get_note', 'ask'], 'what it did before it asked')
      assert.ok(after.some((t) => t.role === 'tool' && t.results.some((r) => r.name === 'get_note' && /First note/.test(r.text))), 'what it read')
      assert.match(said(after.at(-1)), /^This card is back with you/)
      assert.match(said(after.at(-1)), /Aurora\./, 'the card as it is now, with the answer')
    } finally {
      await set.close()
    }
  })

  it('carries on after a person stops it and gives it the card again', async () => {
    const set = await setUp()
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Write a welcome note', brief: 'A short note.', stage: 'ready', meantFor: set.agent.id })
      const seen: LoopTurn[][] = []
      let thinking = false
      set.model.step = async (input) => {
        seen.push(structuredClone(input.turns))
        if (seen.length === 1) return wants(call('c1', 'claim_task', { id: card.id }))
        if (seen.length === 2) return wants(call('c2', 'get_note', { id: 'n1' }))
        if (seen.length === 3) {
          thinking = true
          // Stopped here: this step's answer is never acted on.
          await new Promise((go) => setTimeout(go, 200))
          return wants(call('c3', 'complete_task', { id: card.id, summary: 'Wrote it.' }))
        }
        if (input.turns.at(-1)?.role === 'user' && seen.length === 4) return wants(call('c4', 'claim_task', { id: card.id }))
        if (seen.length === 5) return wants(call('c5', 'complete_task', { id: card.id, summary: 'Wrote it.' }))
        return says('Done.')
      }
      await until(() => thinking)
      await set.actions.stopCard('ana', card.id)
      await new Promise((go) => setTimeout(go, 300))
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'card.update', id: card.id, fields: { stage: 'ready', meantFor: set.agent.id }, activity: { at: new Date().toISOString(), by: 'ana', kind: 'moved', text: 'Gave it to Foundry: Ready' } })
      await until(() => set.cardNow(card.id).stage === 'live')
      const back = seen[3]
      assert.ok(back.length > 1, 'not a fresh start')
      assert.deepEqual(back.flatMap((t) => (t.role === 'assistant' ? t.calls.map((c) => c.name) : [])), ['claim_task', 'get_note'], 'its last whole step is where it carries on from')
      assert.match((back.at(-1) as Extract<LoopTurn, { role: 'user' }>).text, /^This card is back with you/)
    } finally {
      await set.close()
    }
  })

  it('sends a long conversation cut to fit, and cuts it in one go so its start stays the same from step to step', async () => {
    const set = await setUp(foundry, { steps: 40 })
    try {
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'note.put', note: note('big', 'Big note', { text: `# Big note\n\n${'All work and no play. '.repeat(4000)}` }) })
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Read the big note', stage: 'ready', meantFor: set.agent.id })
      const sizes: number[] = []
      const starts: string[] = []
      set.model.step = async (input) => {
        sizes.push(JSON.stringify(input.turns).length)
        // Its start, once there's more than its first few steps.
        if (input.turns.length >= 8) starts.push(JSON.stringify(input.turns.slice(0, 6)))
        const n = sizes.length
        if (n === 1) return wants(call('c1', 'claim_task', { id: card.id }))
        // By id and by title in turn: the same call with the same result over and over would be stopped (repeatsEnd).
        if (n <= 26) return wants(call(`r${n}`, 'get_note', { id: n % 2 ? 'big' : 'Big note' }))
        if (n === 27) return wants(call('c2', 'complete_task', { id: card.id, summary: 'Read it.' }))
        return says('Done.')
      }
      await until(() => set.cardNow(card.id).stage === 'live')
      assert.ok(Math.max(...sizes) < 480_000, `at most ${Math.max(...sizes)} characters sent`)
      const changed = starts.slice(1).filter((start, i) => start !== starts[i]).length
      assert.ok(changed <= 1, `its start changed at ${changed} of ${starts.length} steps`)
    } finally {
      await set.close()
    }
  })

  it('takes none of what it was set not to take', async () => {
    const set = await setUp({ ...foundry, takes: { ...everything, cards: false } })
    try {
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Tidy the notes', stage: 'ready', meantFor: set.agent.id })
      await new Promise((done) => setTimeout(done, 1500))
      assert.equal(set.cardNow(card.id).stage, 'ready')
      assert.equal(set.asked.length, 0)
    } finally {
      await set.close()
    }
  })

  it('stops when it’s revoked, and starts for one added while the hub runs', async () => {
    const set = await setUp()
    try {
      await set.hub.record({ kind: 'user', login: 'ana' }, { type: 'agent.revoke', id: set.agent.id })
      const gone = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'For the one that left', stage: 'ready', meantFor: set.agent.id })
      const later = await set.actions.putAgent('ana', { name: 'Second', provider: 'other', repos: [], binders: [], skills: [], endpoint: foundry })
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'For the new one', stage: 'ready', meantFor: later.id })
      set.plays((_turns, n) => [wants(call('c1', 'claim_task', { id: card.id })), wants(call('c2', 'complete_task', { id: card.id, summary: 'Done.' })), says('Done.')][n] ?? says('Done.'))
      await until(() => set.cardNow(card.id).stage === 'live')
      assert.equal(set.cardNow(gone.id).stage, 'ready')
    } finally {
      await set.close()
    }
  })
})

describe('an endpoint, as a person gives it', () => {
  it('is the hub’s own model, an OpenAI-style server, or Claude, and nothing else', () => {
    assert.equal(whatsWrongWithEndpoint({ kind: 'brain' }), undefined)
    assert.equal(whatsWrongWithEndpoint(foundry), undefined)
    assert.equal(whatsWrongWithEndpoint({ kind: 'anthropic', model: 'claude-opus-5-5' }), undefined, 'Anthropic’s own address needs no address')
    assert.equal(whatsWrongWithEndpoint({ kind: 'anthropic', model: 'my-claude', baseUrl: 'https://acme.services.ai.azure.com/anthropic' }), undefined)
    assert.match(whatsWrongWithEndpoint({ kind: 'webhook' as never })!, /Say what it is/)
    assert.match(whatsWrongWithEndpoint({ kind: 'openai', baseUrl: 'https://acme.openai.azure.com/openai/v1' })!, /which model, or which deployment/)
    assert.match(whatsWrongWithEndpoint({ kind: 'openai', model: 'gpt' })!, /isn’t a web address/)
  })

  it('is over https when it’s out on the internet, and on the hub’s own machine or network only for a hub admin', () => {
    assert.match(whatsWrongWithEndpoint({ kind: 'openai', model: 'm', baseUrl: 'http://acme.openai.azure.com/openai/v1' })!, /https/)
    for (const address of ['https://127.0.0.1:8080/v1', 'http://127.0.0.1:8000', 'https://169.254.169.254/v1', 'http://10.0.0.5:1234/v1']) {
      assert.match(whatsWrongWithEndpoint({ kind: 'openai', model: 'm', baseUrl: address })!, /own machine or network, which only a hub admin/, address)
      assert.equal(whatsWrongWithEndpoint({ kind: 'openai', model: 'm', baseUrl: address }, { ownNetwork: true }), undefined, address)
    }
    assert.match(whatsWrongWithEndpoint({ kind: 'anthropic', model: 'm', baseUrl: 'https://10.0.0.5/anthropic' })!, /own machine or network/)
    // A hub admin's word covers the hub's own network, never plain http out on the internet.
    assert.match(whatsWrongWithEndpoint({ kind: 'openai', model: 'm', baseUrl: 'http://models.example.com/v1' }, { ownNetwork: true })!, /https/)
    assert.match(whatsWrongWithEndpoint({ kind: 'openai', model: 'm', baseUrl: 'http://user:pass@127.0.0.1:8000' }, { ownNetwork: true })!, /name or password/)
  })
})

describe('an agent’s key', () => {
  it('is kept sealed in the Binder’s own store, and never in the state', async () => {
    const set = await setUp()
    try {
      await set.endpoints.setKey(set.agent.id, '  az-key-123  ')
      assert.equal(await set.endpoints.keyFor(set.agent.id), 'az-key-123')
      const kept = await set.kv.get(`endpoint-key:${set.agent.id}`)
      assert.ok(kept && !kept.includes('az-key-123'), 'sealed, not as it was typed')
      assert.ok(!JSON.stringify(set.hub.state).includes('az-key-123'))
      await set.endpoints.setKey(set.agent.id, undefined)
      assert.equal(await set.endpoints.keyFor(set.agent.id), undefined)
    } finally {
      await set.close()
    }
  })
})

describe('an agent on a machine that has a model', () => {
  it('is left to its runner: the hub lends it its model, and takes none of its work', async () => {
    const set = await setUp()
    try {
      const onMachine = await set.actions.putAgent('ana', { name: 'On a machine', provider: 'other', repos: [], binders: [], skills: [], runner: { tool: 'binders', access: 'full', timeoutMinutes: 60, worktrees: true }, endpoint: foundry })
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Fix the header', stage: 'ready', meantFor: onMachine.id })
      set.plays(() => says('Nothing to do.'))
      await new Promise((done) => setTimeout(done, 400))
      assert.equal(set.cardNow(card.id).stage, 'ready', 'still waiting for its runner')
      assert.equal(set.asked.length, 0, 'its model was asked nothing')
    } finally {
      await set.close()
    }
  })

  it('is the model it was again when its machine on this hub is taken away: its runner goes with it', async () => {
    const set = await setUp()
    try {
      const on = await set.actions.putAgent('ana', { ...set.agent, sandbox: true, runner: { tool: 'binders', access: 'full', timeoutMinutes: 60, worktrees: true } }, set.agent.id)
      assert.equal(on.runner?.tool, 'binders')
      // Left out, a runner is kept, as any other edit keeps it.
      assert.equal((await set.actions.putAgent('ana', { name: on.name, skills: ['go'] }, on.id)).runner?.tool, 'binders')
      const off = await set.actions.putAgent('ana', { ...on, sandbox: false, runner: null } as never, on.id)
      assert.equal(off.runner, undefined)
      assert.equal(off.sandbox, undefined)
      assert.ok(off.endpoint, 'its model stays')
    } finally {
      await set.close()
    }
  })

  it('leaves the work to the machine this hub keeps for it', async () => {
    const set = await setUp()
    try {
      const onHub = await set.actions.putAgent('ana', { name: 'On the hub', provider: 'other', repos: [], binders: [], skills: [], runner: { tool: 'binders', access: 'full', timeoutMinutes: 60, worktrees: true }, endpoint: foundry, sandbox: true })
      const card = await set.actions.createCard({ kind: 'user', login: 'ana' }, { binderId: 'b1', title: 'Fix the header', stage: 'ready', meantFor: onHub.id })
      set.plays(() => says('Nothing to do.'))
      await new Promise((done) => setTimeout(done, 400))
      assert.equal(set.cardNow(card.id).stage, 'ready', 'still waiting for its machine’s runner')
      assert.equal(set.asked.length, 0, 'its model was asked nothing by the hub itself')
    } finally {
      await set.close()
    }
  })
})
