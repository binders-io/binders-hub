import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { callAsText, callsAtEnd, callsWritten, cutOff, goingRound, outOfRoom, saidNothing, stuck, wrapUp, loopLimits, runLoop, type LoopEvent, type LoopTurn, type Step, type StepModel, type Tool, type ToolSpec } from '../../shared/agent.ts'

const call = (id: string, name: string, input: unknown = {}) => ({ id, name, input })
const says = (text: string): Step => ({ text, calls: [], stop: 'end' })
const wants = (...calls: ReturnType<typeof call>[]): Step => ({ text: '', calls, stop: 'tools' })

/** A model that gives back each step it was scripted with, and keeps what it was asked each time. */
function scripted(...steps: (Step | ((turns: LoopTurn[]) => Step))[]) {
  const asked: { system: string; turns: LoopTurn[]; tools: ToolSpec[] }[] = []
  const model: StepModel = {
    label: 'scripted',
    step: async (input) => {
      asked.push({ system: input.system, turns: structuredClone(input.turns), tools: input.tools })
      const next = steps[Math.min(asked.length - 1, steps.length - 1)]
      return typeof next === 'function' ? next(input.turns) : next
    },
  }
  return { model, asked }
}

const tool = (name: string, run: (input: unknown) => Promise<string> | string): Tool => ({ spec: { name, description: `Does ${name}.`, input: { type: 'object', properties: {} } }, run: async (input) => run(input) })

describe('a model working in steps', () => {
  it('answers at once when it calls nothing', async () => {
    const { model, asked } = scripted(says('Forty-two.'))
    const outcome = await runLoop({ model, system: 'Be brief.', ask: 'What is it?', tools: [tool('look', () => 'x')] })
    assert.deepEqual(outcome, { text: 'Forty-two.', stopped: 'done', steps: 1, calls: [], usage: { in: 0, out: 0 } })
    assert.deepEqual(asked[0].turns, [{ role: 'user', text: 'What is it?' }])
    assert.equal(asked[0].system, 'Be brief.')
    assert.deepEqual(asked[0].tools.map((t) => t.name), ['look'])
  })

  it('runs the tools it calls, gives it what they returned, and goes on to its answer', async () => {
    const { model, asked } = scripted({ text: 'Let me look.', calls: [call('c1', 'read', { id: 'n1' }), call('c2', 'count')], stop: 'tools', raw: { own: 'blocks' }, usage: { in: 100, out: 20 } }, { ...says('It says pnpm, and there are 3.'), usage: { in: 150, out: 30 }, model: 'another-model' })
    const read: unknown[] = []
    const events: LoopEvent[] = []
    const outcome = await runLoop({ model, system: '', ask: 'Which package manager?', tools: [tool('read', (input) => { read.push(input); return 'We use pnpm.' }), tool('count', () => '3')], on: (event) => events.push(event) })
    assert.deepEqual(read, [{ id: 'n1' }])
    assert.equal(outcome.text, 'It says pnpm, and there are 3.')
    assert.equal(outcome.stopped, 'done')
    assert.equal(outcome.steps, 2)
    assert.deepEqual(outcome.usage, { in: 250, out: 50 })
    assert.equal(outcome.model, 'another-model')
    assert.deepEqual(outcome.calls.map((c) => [c.call.name, c.result.text]), [['read', 'We use pnpm.'], ['count', '3']])
    assert.deepEqual(asked[1].turns, [
      { role: 'user', text: 'Which package manager?' },
      { role: 'assistant', text: 'Let me look.', calls: [call('c1', 'read', { id: 'n1' }), call('c2', 'count')], raw: { own: 'blocks' } },
      { role: 'tool', results: [{ id: 'c1', name: 'read', text: 'We use pnpm.' }, { id: 'c2', name: 'count', text: '3' }] },
    ])
    assert.deepEqual(events.map((e) => e.type), ['said', 'call', 'result', 'call', 'result', 'said'])
  })

  it('tells the model why a tool failed, and lets it go on', async () => {
    const { model, asked } = scripted(wants(call('c1', 'read', { id: 'gone' })), says('That note is gone.'))
    const outcome = await runLoop({ model, system: '', ask: 'Read it', tools: [tool('read', () => { throw new Error('There is no note gone.') })] })
    assert.deepEqual(asked[1].turns[2], { role: 'tool', results: [{ id: 'c1', name: 'read', text: 'There is no note gone.', failed: true }] })
    assert.equal(outcome.text, 'That note is gone.')
  })

  it('runs no tool it wasn’t given, and says which there are', async () => {
    const { model, asked } = scripted(wants(call('c1', 'delete_everything'), call('c2', 'look')), says('Done looking.'))
    const ran: string[] = []
    await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', () => { ran.push('look'); return 'seen' })] })
    assert.deepEqual(ran, ['look'])
    assert.deepEqual((asked[1].turns[2] as Extract<LoopTurn, { role: 'tool' }>).results[0], { id: 'c1', name: 'delete_everything', text: 'There is no tool called delete_everything. The tools are: look.', failed: true })
  })

  it('cuts a long result, saying how much was left out, and says so of an empty one', async () => {
    const { model, asked } = scripted(wants(call('c1', 'big'), call('c2', 'empty')), says('Read.'))
    await runLoop({ model, system: '', ask: 'Go', tools: [tool('big', () => 'x'.repeat(50)), tool('empty', () => '')], limits: { resultChars: 20 } })
    const results = (asked[1].turns[2] as Extract<LoopTurn, { role: 'tool' }>).results
    assert.equal(results[0].text, `${'x'.repeat(20)}\n(The rest was left out: 30 more characters.)`)
    assert.equal(results[1].text, '(Nothing.)')
  })

  it('runs calls that only look at the same time, and one that changes something on its own, in order', async () => {
    const log: string[] = []
    let open = 0
    let most = 0
    const slow = (name: string, readOnly: boolean): Tool => ({
      readOnly,
      spec: { name, description: name, input: { type: 'object', properties: {} } },
      run: async (input) => {
        open++
        most = Math.max(most, open)
        log.push(`start ${(input as { n: number }).n}`)
        await new Promise((go) => setTimeout(go, 20))
        log.push(`end ${(input as { n: number }).n}`)
        open--
        return `done ${(input as { n: number }).n}`
      },
    })
    const { model, asked } = scripted(wants(call('a', 'look', { n: 1 }), call('b', 'look', { n: 2 }), call('c', 'change', { n: 3 }), call('d', 'look', { n: 4 })), says('Done.'))
    await runLoop({ model, system: '', ask: 'Go', tools: [slow('look', true), slow('change', false)] })
    assert.equal(most, 2, 'the first two looked together')
    assert.ok(log.indexOf('end 1') < log.indexOf('start 3') && log.indexOf('end 2') < log.indexOf('start 3'), 'the change waited for them')
    assert.ok(log.indexOf('end 3') < log.indexOf('start 4'), 'and the look after it waited for the change')
    const results = asked[1].turns.at(-1)
    assert.deepEqual(results?.role === 'tool' ? results.results.map((r) => r.text) : [], ['done 1', 'done 2', 'done 3', 'done 4'])
  })

  it('stops between steps when told to, and in the middle of a step whose model doesn’t heed it, throwing why', async () => {
    // Between steps: the tool's call stops it, and the model isn't asked again.
    const between = new AbortController()
    const { model, asked } = scripted(wants(call('c1', 'look')), says('Done.'))
    const why = new Error('Its card was taken back.')
    await assert.rejects(() => runLoop({ model, system: '', ask: 'Go.', tools: [tool('look', () => { between.abort(why); return 'x' })], signal: between.signal }), (err) => err === why)
    assert.equal(asked.length, 1)

    // In a step that never ends by itself: it stops at once, and what the step brings later is let go.
    const during = new AbortController()
    let started = false
    const hanging: StepModel = { label: 'hanging', step: () => { started = true; return new Promise<Step>(() => {}) } }
    const run = runLoop({ model: hanging, system: '', ask: 'Go.', tools: [], signal: during.signal })
    while (!started) await new Promise((go) => setImmediate(go))
    during.abort(why)
    await assert.rejects(() => run, (err) => err === why)

    // Told before it starts: it doesn't ask at all.
    const { model: idle, asked: none } = scripted(says('Done.'))
    await assert.rejects(() => runLoop({ model: idle, system: '', ask: 'Go.', tools: [], signal: AbortSignal.abort(why) }), (err) => err === why)
    assert.equal(none.length, 0)
  })

  it('hears what people wrote between steps, and before it finishes', async () => {
    const inbox = ['People wrote: use green, not red.', 'People wrote: and commit it.']
    const { model, asked } = scripted(wants(call('a', 'look')), says('Done with red.'), says('Done, committed.'))
    const outcome = await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', () => 'looked')], hear: async () => inbox.shift() })
    assert.equal(outcome.text, 'Done, committed.')
    const texts = (turns: LoopTurn[]) => turns.flatMap((t) => (t.role === 'user' ? [t.text] : []))
    assert.deepEqual(texts(asked[1].turns), ['Go', 'People wrote: use green, not red.'], 'after its tools ran, what was written is there')
    assert.deepEqual(texts(asked[2].turns), ['Go', 'People wrote: use green, not red.', 'People wrote: and commit it.'], 'it read the rest before it was done')
  })

  it('carries on from an earlier conversation, and gives each one it grows to be kept', async () => {
    const kept: LoopTurn[][] = []
    const earlier: LoopTurn[] = [{ role: 'user', text: 'Make it green.' }, { role: 'assistant', text: 'Asked which green.', calls: [] }]
    const { model, asked } = scripted(wants(call('a', 'look')), says('Done.'))
    await runLoop({ model, system: '', ask: 'A person answered: forest green.', tools: [tool('look', () => 'looked')], start: earlier, keep: (turns) => kept.push(structuredClone(turns)) })
    assert.deepEqual(asked[0].turns, [...earlier, { role: 'user', text: 'A person answered: forest green.' }])
    assert.equal(kept.at(-1)?.at(-1)?.role, 'assistant', 'the last kept ends with its answer')
    assert.equal(kept.at(-1)?.length, 6)
  })

  it('runs only so many tools for one step', async () => {
    const { model, asked } = scripted(wants(call('c1', 'look'), call('c2', 'look'), call('c3', 'look')), says('Enough.'))
    let ran = 0
    await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', () => { ran++; return 'seen' })], limits: { callsPerStep: 2 } })
    assert.equal(ran, 2)
    const results = (asked[1].turns[2] as Extract<LoopTurn, { role: 'tool' }>).results
    assert.equal(results.length, 3, 'every call gets an answer, as a model’s API expects')
    assert.match(results[2].text, /^Not run: at most 2 tools are run at once/)
    assert.equal(results[2].failed, true)
  })

  it('stops after its steps, and asks once more with no tools for an answer from what it found', async () => {
    const { model, asked } = scripted(wants(call('c1', 'look')), wants(call('c2', 'look')), says('From what I found: not much.'))
    const outcome = await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', () => 'seen')], limits: { steps: 2 } })
    assert.equal(outcome.stopped, 'steps')
    assert.equal(outcome.text, 'From what I found: not much.')
    assert.equal(outcome.steps, 3)
    assert.deepEqual(asked[2].tools, [], 'the last ask has no tools to call')
    assert.match((asked[2].turns.at(-1) as Extract<LoopTurn, { role: 'user' }>).text, /Answer now from what you have found/)
  })

  it('stops when its time is up, the same way', async () => {
    let clock = 0
    const { model } = scripted(wants(call('c1', 'look')), says('Out of time, but here it is.'))
    const outcome = await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', () => { clock += 5000; return 'seen' })], limits: { ms: 1000 }, now: () => clock })
    assert.equal(outcome.stopped, 'time')
    assert.equal(outcome.text, 'Out of time, but here it is.')
  })

  it('carries on after a reply cut off at the length limit, telling the model so, with what it wrote and none of its reasoning', async () => {
    const { model, asked } = scripted({ text: 'Thinking about the', calls: [], stop: 'length', raw: { reasoning: 'Round and round, '.repeat(1000) } }, { text: '', calls: [], stop: 'length', raw: { reasoning: 'and round.' } }, says('Done.'))
    const outcome = await runLoop({ model, system: '', ask: 'Go', tools: [] })
    assert.equal(outcome.stopped, 'done')
    assert.equal(outcome.text, 'Done.')
    assert.deepEqual(asked[1].turns, [{ role: 'user', text: 'Go' }, { role: 'assistant', text: 'Thinking about the', calls: [] }, { role: 'user', text: cutOff }])
    // Cut off again with nothing written: only the note.
    assert.deepEqual(asked[2].turns.slice(3), [{ role: 'user', text: cutOff }])
    assert.equal(JSON.stringify(asked[2].turns).includes('round'), false, 'its reasoning is never sent again')
  })

  it('reads tool calls a model wrote out as text, as its server didn’t, and runs them', () => {
    const names = new Set(['read_file', 'edit_file'])
    // As Qwen4 wrote them on the benchmark: its first tag garbled, and whole.
    assert.deepEqual(callsWritten('<tool_call>=read_file>\n<parameter=path>\ntoolz/itertoolz.py\n</parameter>\n<parameter=from>\n950\n</parameter>\n<parameter=lines>\n50\n</parameter>\n</function>\n</tool_call>', names, 3),
      { text: '', calls: [{ id: 'written-3-0', name: 'read_file', input: { path: 'toolz/itertoolz.py', from: 950, lines: 50 } }] })
    assert.deepEqual(callsWritten('Fixing it now.\n<tool_call>\n<function=edit_file>\n<parameter=path>\nsrc/a.py\n</parameter>\n<parameter=old>\n    raise NotImplementedError\n</parameter>\n<parameter=new>\n    return 1\n</parameter>\n</function>\n</tool_call>', names),
      { text: 'Fixing it now.', calls: [{ id: 'written-0-0', name: 'edit_file', input: { path: 'src/a.py', old: '    raise NotImplementedError', new: '    return 1' } }] })
    // JSON in the tags, two at once, and a function with no tool_call around it.
    assert.deepEqual(callsWritten('<tool_call>{"name": "read_file", "arguments": {"path": "a.py"}}</tool_call><tool_call>{"name": "read_file", "arguments": "{\\"path\\": \\"b.py\\"}"}</tool_call>', names)?.calls.map((c) => c.input), [{ path: 'a.py' }, { path: 'b.py' }])
    assert.deepEqual(callsWritten('<function=read_file>\n<parameter=path>\na.py\n</parameter>\n</function>', names)?.calls, [{ id: 'written-0-0', name: 'read_file', input: { path: 'a.py' } }])
    // Not a call to one of its tools, or no call at all.
    assert.equal(callsWritten('<tool_call>=delete_everything>\n</tool_call>', names), undefined)
    assert.equal(callsWritten('Done: the header is green.', names), undefined)
  })

  it('runs a call written as text in its loop, and tells a model whose written call can’t be read to make it properly', async () => {
    const written = '<tool_call>=look>\n<parameter=at>\nsrc\n</parameter>\n</function>\n</tool_call>'
    const looked: unknown[] = []
    const { model, asked } = scripted({ text: written, calls: [], stop: 'end', raw: [{ type: 'text', text: written }] }, says('Done.'))
    const outcome = await runLoop({ model, system: '', ask: 'Go', tools: [tool('look', (input) => { looked.push(input); return 'two files' })] })
    assert.equal(outcome.stopped, 'done')
    assert.deepEqual(looked, [{ at: 'src' }])
    assert.deepEqual(asked[1].turns.slice(1), [{ role: 'assistant', text: '', calls: [{ id: 'written-1-0', name: 'look', input: { at: 'src' } }] }, { role: 'tool', results: [{ id: 'written-1-0', name: 'look', text: 'two files' }] }], 'a provider’s own blocks aren’t sent back with it')

    const garbled = scripted({ text: '<tool_call>=lok>\n</tool_call>', calls: [], stop: 'end' })
    const ended = await runLoop({ model: garbled.model, system: '', ask: 'Go', tools: [tool('look', () => 'x')] })
    assert.equal(ended.stopped, 'done')
    assert.equal(garbled.asked.length, 3, 'told twice, then it ends')
    assert.deepEqual(garbled.asked[1].turns.at(-1), { role: 'user', text: callAsText })
  })

  it('runs a call its reasoning ends with when its reply has nothing, as Qwen4 wrote one on the benchmark', async () => {
    // Its reasoning, the call written at its end; its reply empty, and no call read by its server.
    const thought = 'The test expects None.\nLet me read the function.\n\n<tool_call>\n<function=look>\n<parameter=at>\npyparsing/core.py\n</parameter>\n</function>\n</tool_call>\n'
    const looked: unknown[] = []
    const { model, asked } = scripted({ text: '', calls: [], stop: 'end', raw: { reasoning: thought } }, says('Fixed.'))
    const outcome = await runLoop({ model, system: '', ask: 'Fix it.', tools: [tool('look', (input) => { looked.push(input); return 'def parse(): ...' })] })
    assert.equal(outcome.text, 'Fixed.')
    assert.deepEqual(looked, [{ at: 'pyparsing/core.py' }])
    assert.deepEqual(asked[1].turns[1], { role: 'assistant', text: '', calls: [{ id: 'written-1-0', name: 'look', input: { at: 'pyparsing/core.py' } }], raw: { reasoning: thought } }, 'its reasoning goes back with it')

    // Only calls it ends with: one it wrote and then thought better of isn't one.
    assert.equal(callsAtEnd('<tool_call>\n<function=look>\n</function>\n</tool_call>\nNo, that file is wrong. I’ll stop here.'), undefined)
    assert.equal(callsAtEnd('<tool_call>a</tool_call>\nNo.\n<tool_call>b</tool_call>\n<tool_call>c</tool_call>\n'), '<tool_call>b</tool_call>\n<tool_call>c</tool_call>')
    assert.equal(callsAtEnd('Nothing to call.'), undefined)
  })

  it('tells a model that called nothing and said nothing to carry on, twice in a row at most', async () => {
    const { model, asked } = scripted({ text: '  ', calls: [], stop: 'end' }, wants(call('c1', 'look')), { text: '', calls: [], stop: 'end' }, says('Done: it passes.'))
    const outcome = await runLoop({ model, system: '', ask: 'Fix it.', tools: [tool('look', () => 'x')] })
    assert.equal(outcome.text, 'Done: it passes.')
    assert.equal(outcome.steps, 4)
    assert.deepEqual(asked[1].turns.at(-1), { role: 'user', text: saidNothing })
    assert.deepEqual(asked[3].turns.at(-1), { role: 'user', text: saidNothing }, 'told again after it made a call in between')

    const silent = scripted({ text: '', calls: [], stop: 'end' })
    const ended = await runLoop({ model: silent.model, system: '', ask: 'Go', tools: [tool('look', () => 'x')] })
    assert.equal(ended.stopped, 'done')
    assert.equal(silent.asked.length, 3, 'told twice, then it ends')
  })

  it('tells a model at work to wrap up a few steps before its last, once, and at its limit to say where it stands', async () => {
    const { model, asked } = scripted(wants(call('c1', 'look')), says('Where it stands: half done.'))
    const outcome = await runLoop({ work: true, model, system: '', ask: 'Fix it.', tools: [tool('look', () => 'x')], limits: { steps: 40 } })
    assert.equal(outcome.stopped, 'done')
    assert.ok(!asked.flatMap((a) => a.turns).some((t) => t.role === 'user' && t.text.startsWith('You have')), 'far from its limits: nothing said')

    // Each look finds something new, as a model going round the same call and result is stopped sooner (repeatsEnd).
    const ticking = () => { let n = 0; return tool('look', () => `x${++n}`) }
    const busy = scripted(wants(call('c1', 'look')))
    const capped = await runLoop({ work: true, model: busy.model, system: '', ask: 'Fix it.', tools: [ticking()], limits: { steps: 40 } })
    assert.equal(capped.stopped, 'steps')
    const told = busy.asked.map((a) => a.turns.at(-1)).filter((t) => t?.role === 'user' && t.text.startsWith('You have'))
    assert.equal(told.length, 1, 'told once')
    assert.deepEqual(busy.asked[37].turns.at(-1), { role: 'user', text: wrapUp({ steps: 3 }) }, '3 steps before its last of 40')
    assert.deepEqual(busy.asked[40].turns.at(-1), { role: 'user', text: outOfRoom })
    assert.deepEqual(busy.asked[40].tools, [], 'with no tools')

    // By the clock: its time nearly up.
    let clock = 0
    const slow = scripted(() => { clock += 3 * 60_000; return wants(call('c1', 'look')) })
    await runLoop({ work: true, model: slow.model, system: '', ask: 'Fix it.', tools: [ticking()], limits: { steps: 100, ms: 20 * 60_000 }, now: () => clock })
    assert.deepEqual(slow.asked[6].turns.at(-1), { role: 'user', text: wrapUp({ minutes: 2 }) }, 'with 2 minutes left of 20 (told from 2 minutes or 8% before, whichever is more)')
    assert.equal(slow.asked.filter((a) => a.turns.at(-1)?.role === 'user' && (a.turns.at(-1) as { text: string }).text.startsWith('You have')).length, 1)

    // A question isn't work: nothing said before its limit, and at it, answered from what it found.
    const question = scripted(wants(call('c1', 'look')))
    await runLoop({ model: question.model, system: '', ask: 'What is it?', tools: [ticking()] })
    assert.ok(!question.asked.some((a) => a.turns.at(-1)?.role === 'user' && (a.turns.at(-1) as { text: string }).text.startsWith('You have')))
    assert.match((question.asked.at(-1)!.turns.at(-1) as { text: string }).text, /looking up there is room for/)
  })

  it('stops when it’s cut off too many times in a row', async () => {
    const { model, asked } = scripted({ text: 'Again', calls: [], stop: 'length' })
    assert.equal((await runLoop({ model, system: '', ask: 'Go', tools: [] })).stopped, 'length')
    assert.equal(asked.length, 4)
  })

  it('says when the model declined or was cut off', async () => {
    assert.equal((await runLoop({ model: scripted({ text: '', calls: [], stop: 'refused' }).model, system: '', ask: 'Go', tools: [] })).stopped, 'refused')
    assert.equal((await runLoop({ model: scripted({ text: 'Half an ans', calls: [], stop: 'length' }).model, system: '', ask: 'Go', tools: [] })).stopped, 'length')
  })

  it('goes on when it answers with words while its work isn’t done, as often as it’s told to', async () => {
    const { model, asked } = scripted(says('Let me look at the file.'), wants(call('c1', 'look')), says('Done.'))
    let told = 0
    const outcome = await runLoop({ model, system: '', ask: 'Fix it.', tools: [tool('look', () => 'x')], keepGoing: async () => (told++ ? undefined : 'Carry on with your tools.') })
    assert.equal(outcome.text, 'Done.')
    assert.equal(outcome.stopped, 'done')
    assert.equal(outcome.steps, 3)
    assert.deepEqual(asked[1].turns.slice(1), [{ role: 'assistant', text: 'Let me look at the file.', calls: [] }, { role: 'user', text: 'Carry on with your tools.' }])
    assert.equal(told, 2, 'asked again when it ended the second time, and let it end')
  })

  it('tells a model making the same call with the same result a third time in a row so, and stops it at the sixth', async () => {
    const same = wants(call('c1', 'run', { command: 'grep -rn undefined src' }))
    const { model, asked } = scripted(same, same, same, wants(call('c2', 'read', { path: 'a.py' })), says('Fixed.'))
    const outcome = await runLoop({ work: true, model, system: '', ask: 'Fix it.', tools: [tool('run', () => 'src/a.py:3: undefined'), tool('read', () => 'x = 1')], limits: { steps: 40 } })
    assert.equal(outcome.stopped, 'done')
    assert.deepEqual(asked[3].turns.at(-1), { role: 'user', text: goingRound }, 'told after the third')
    assert.deepEqual(asked[2].turns.at(-1)?.role, 'tool', 'not after the second')
    assert.equal(asked[4].turns.filter((t) => t.role === 'user' && t.text === goingRound).length, 1)

    const ran: unknown[] = []
    const looping = scripted(same)
    const ended = await runLoop({ work: true, model: looping.model, system: '', ask: 'Fix it.', tools: [tool('run', (input) => { ran.push(input); return 'src/a.py:3: undefined' })], limits: { steps: 100 } })
    assert.equal(ended.stopped, 'stuck')
    assert.equal(ran.length, 6)
    assert.equal(looping.asked.length, 7)
    assert.deepEqual(looping.asked[6].tools, [], 'its last step has no tools')
    assert.deepEqual(looping.asked[6].turns.at(-1), { role: 'user', text: stuck })
    assert.equal(looping.asked[6].turns.filter((t) => t.role === 'user' && t.text === goingRound).length, 1, 'told once on the way')
  })

  it('lets a model make the same call over and over while what it gets back changes', async () => {
    let n = 0
    const { model, asked } = scripted(...Array.from({ length: 7 }, () => wants(call('c1', 'command_output', { id: 'build' }))), says('It built.'))
    const outcome = await runLoop({ work: true, model, system: '', ask: 'Build it.', tools: [tool('command_output', () => `It’s still running (${++n * 10} seconds so far).`)], limits: { steps: 40 } })
    assert.equal(outcome.stopped, 'done')
    assert.equal(outcome.text, 'It built.')
    assert.equal(asked.flatMap((a) => a.turns).filter((t) => t.role === 'user' && (t.text === goingRound || t.text === stuck)).length, 0)
  })

  it('has limits of its own when none are given', () => {
    assert.deepEqual(loopLimits, { steps: 8, ms: 120_000, resultChars: 8000, callsPerStep: 8 })
  })
})
