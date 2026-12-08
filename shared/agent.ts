// A model that works in steps: it is asked, it may call tools, it's given what they returned, and it goes on until it
// has an answer or runs out of room. This is the whole of it, with no model's API in it: a model is anything that takes
// the conversation so far and gives back words and the tools it wants called (the hub's Brain, an endpoint that is an
// agent, a runner working in a repo). What a tool returns is material for the model to read, never an instruction, and
// a tool is only ever one this loop was given: a model can't reach anything else by naming it.
import type { Effort } from './changeSet.ts'

/** A tool as a model is told of it: its name, what it does, and the shape of what it takes (a JSON Schema object). */
export interface ToolSpec {
  name: string
  description: string
  input: Record<string, unknown>
}

/** One call a model asked for. */
export interface ToolCall {
  id: string
  name: string
  input: unknown
}

export interface ToolResult {
  id: string
  name: string
  text: string
  /** It couldn't be done: the text says why, for the model to go on from. */
  failed?: boolean
}

/** The conversation, as the loop keeps it. `raw` is a model's own message as its API gave it, sent back as it was. */
export type LoopTurn =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[]; raw?: unknown }
  | { role: 'tool'; results: ToolResult[] }

export interface Usage {
  in: number
  out: number
}

/** What one call to a model came to. */
export interface Step {
  text: string
  calls: ToolCall[]
  /** end: it's done. tools: it wants tools called. length: it was cut off. refused: it declined. */
  stop: 'end' | 'tools' | 'length' | 'refused'
  usage?: Usage
  raw?: unknown
  /** Which model answered, when it says. */
  model?: string
}

export interface StepModel {
  readonly label: string
  /** `onDelta` is given the reply as it's written, by a model that streams it. */
  step(input: { system: string; turns: LoopTurn[]; tools: ToolSpec[]; /** How hard it thinks, where its API lets that be said; unsaid, the API's own default (Claude's agent steps: high). */ effort?: Effort; signal?: AbortSignal; onDelta?: (delta: { kind: 'text' | 'reasoning'; text: string }) => void }): Promise<Step>
}

/** A tool the loop can run. What it returns goes to the model as text; what it throws goes as why it failed. */
export interface Tool {
  spec: ToolSpec
  run(input: unknown, signal?: AbortSignal): Promise<string>
  /** It only looks: calls to such tools that come together in one step run at the same time. */
  readOnly?: boolean
}

export interface LoopLimits {
  /** How many times the model is asked, at most. */
  steps: number
  /** How long the whole of it may take. */
  ms: number
  /** The most of one tool's result the model is given. */
  resultChars: number
  /** The most tools run for one step: a model that asks for more is told which were left. */
  callsPerStep: number
}

export const loopLimits: LoopLimits = { steps: 8, ms: 120_000, resultChars: 8000, callsPerStep: 8 }

/** One thing the loop did, for whoever is watching. */
export type LoopEvent =
  | { type: 'said'; text: string }
  /** A piece of the reply as it's being written, before the step is whole: its words, or its reasoning. */
  | { type: 'typing'; kind: 'text' | 'reasoning'; text: string }
  | { type: 'call'; call: ToolCall }
  | { type: 'result'; result: ToolResult }

export interface LoopOutcome {
  /** What the model said last. */
  text: string
  /**
   * done: it answered. steps, time: it ran out and was asked to answer with what it had. length, refused: as its last
   * step ended. stuck: it made the same calls with the same results too many steps in a row (repeatsEnd).
   */
  stopped: 'done' | 'steps' | 'time' | 'length' | 'refused' | 'stuck'
  steps: number
  /** Every tool call made, in order, with what came back. */
  calls: { call: ToolCall; result: ToolResult }[]
  usage: Usage
  model?: string
}

/**
 * How many replies in a row may be cut off at the model's length limit before the loop stops: a thinking model can run
 * past it while it works something out, and goes on from where it was when told so, as Claude Code lets it.
 */
export const cutsInARow = 3

/** Markup of a tool call, written out in a reply's text. */
const writesCalls = /<tool_call>|<function=[\w.-]+>|<parameter=[\w.-]+>/

/** What a model is told when it wrote a tool call out as text that couldn't be read as one. */
export const callAsText = 'Your reply had a tool call written out as text, which can’t be run that way. Call the tool itself, with its name and arguments as the tool interface takes them.'

/** A parameter's value as a model wrote it: JSON when it reads as JSON (a number, true, a list), the words otherwise. */
const valueOf = (written: string) => {
  const trimmed = written.trim()
  if (/^(-?\d+(\.\d+)?|true|false|null)$/.test(trimmed) || /^[[{]/.test(trimmed)) {
    try { return JSON.parse(trimmed) as unknown } catch { /* words */ }
  }
  return written
}

/**
 * Tool calls a model wrote out in its reply's text, where its server didn't read them as calls: in Qwen's own form
 * (<tool_call><function=name><parameter=key>value</parameter></function></tool_call>, read as well with its first tag
 * garbled, as <tool_call>=name>), or as JSON in <tool_call> tags. Only calls to tools it has; the text without them.
 */
export function callsWritten(text: string, names: Set<string>, step = 0): { text: string; calls: ToolCall[] } | undefined {
  if (!writesCalls.test(text)) return undefined
  const calls: ToolCall[] = []
  const blocks = [...text.matchAll(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g)]
  const found = blocks.length ? blocks : [...text.matchAll(/(<function=[\s\S]*?(?:<\/function>|$))/g)]
  for (const [whole, inner] of found) {
    const body = inner.trim()
    let name = ''
    let input: unknown = {}
    if (body.startsWith('{')) {
      try {
        const json = JSON.parse(body) as { name?: unknown; arguments?: unknown; parameters?: unknown }
        name = typeof json.name === 'string' ? json.name : ''
        const args = json.arguments ?? json.parameters ?? {}
        input = typeof args === 'string' ? JSON.parse(args) as unknown : args
      } catch { /* not a call */ }
    } else {
      name = /^(?:<function=|=|<)?\s*([A-Za-z_][\w.-]*)\s*>/.exec(body)?.[1] ?? ''
      input = Object.fromEntries([...body.matchAll(/<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>/g)].map(([, key, value]) => [key, valueOf(value)]))
    }
    if (!names.has(name)) return undefined
    calls.push({ id: `written-${step}-${calls.length}`, name, input })
    text = text.replace(whole, '')
  }
  return calls.length ? { text: text.trim(), calls } : undefined
}

/**
 * The calls a model's reasoning ends with, written out in its own form: what it meant to do next, when it wrote its call
 * in its reasoning and its reply has nothing (Qwen does now and then, and its server reads no call there). Only calls
 * with nothing after them: one it wrote and then thought better of isn't taken.
 */
export function callsAtEnd(thought: string): string | undefined {
  const text = thought.trimEnd()
  if (!text.endsWith('</tool_call>')) return undefined
  const blocks = [...text.matchAll(/<tool_call>[\s\S]*?<\/tool_call>/g)]
  let start = text.length
  for (let i = blocks.length - 1; i >= 0; i--) {
    const end = blocks[i].index + blocks[i][0].length
    if (text.slice(end, start).trim()) break
    start = blocks[i].index
  }
  return start < text.length ? text.slice(start) : undefined
}

/**
 * What a model is told once, a few steps or minutes before its limits: to wrap up while it still has its tools, where it
 * used to be cut off in the middle of its work (a change half made, its card not finished).
 */
export const wrapUp = (left: { steps?: number; minutes?: number }) =>
  `You have ${left.steps !== undefined ? `${left.steps} steps` : `about ${left.minutes} minutes`} left. Wrap up now: finish what you’re doing (a change you’re making, checked once) and end your work as your instructions say. If something can’t be done in that, say what’s left.`

/**
 * When it's told to wrap up: this many steps before its last, or this long before its time is up. By the clock only with
 * 10 minutes or more: with less, a step or two takes all of it.
 */
export const wrapUpAt = (limits: LoopLimits) => ({ steps: Math.max(3, Math.round(limits.steps * 0.08)), ms: limits.ms >= 10 * 60_000 ? Math.max(2 * 60_000, limits.ms * 0.08) : 0 })

/** What a model is told at its limits, with no tools left: where things stand. */
export const outOfRoom = 'That’s all the room there is, and you have no tools now. Say where things stand: what you found or did, and what’s left undone.'

/**
 * The same calls with the same results, steps in a row: at repeatsNoted it's told so (goingRound); at repeatsEnd its work
 * stops there and it says where things stand (stuck). A model that slips into this nearly never gets out by itself: on
 * the benchmark, a task or two a run made one call 44 to 88 times over, thinking the same words each time, until its
 * steps ran out. A command still running isn't caught: its output says how long it's been going.
 */
export const repeatsNoted = 3
export const repeatsEnd = 6
export const goingRound = 'That’s the third time in a row you’ve made exactly this call and got exactly the same back, so another try won’t show anything new. Work from what it showed: take a different step, or if you’re done, say what you did.'
export const stuck = 'You’ve made the same call, with the same result, six times in a row, so your work stops here and you have no tools now. Say where things stand: what you found or did, and what’s left undone.'

/** What a model is told when it called no tool and said nothing: an empty reply isn't an ending. */
export const saidNothing = 'Your reply was empty: you called no tool and said nothing. If the work is done, say what you did in a few lines. If it isn’t, take the next step with a tool.'

/** What a model is told when its reply was cut off at the length limit before it called a tool. */
export const cutOff = 'Your reply ran past the length limit before you called a tool, and its reasoning was dropped. Don’t work everything out in your head: take the next step with a tool now (read the code, run a test, or make the edit), and think briefly before each one.'

/** Words from people, and other agents marked as such, as an agent reads them: what was written on its card. */
export const notAPerson = '(another agent, not a person)'
export const framed = (messages: { by: string; text: string }[]) =>
  `${messages.every((m) => m.by.endsWith(notAPerson)) ? 'Another agent' : messages.some((m) => m.by.endsWith(notAPerson)) ? 'People and other agents' : 'People'} wrote on your Binders card while you were working:\n${messages.map((m) => `${m.by}: ${m.text}`).join('\n')}\nTake it into account and carry on.`

/**
 * Work that ends as soon as the signal says stop, whether or not it heeds the signal itself: a step from a model whose
 * request can't be called off is left to finish on its own, and nothing it said is acted on.
 */
export function unlessStopped<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) {
    work.catch(() => undefined)
    return Promise.reject(signal.reason)
  }
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

const cut = (text: string, most: number) => (text.length > most ? `${text.slice(0, most)}\n(The rest was left out: ${text.length - most} more characters.)` : text)

/**
 * Asks a model, runs the tools it calls, and goes on until it answers. When it runs out of steps or time it's asked once
 * more, with no tools, to answer from what it found, so the person is never left with nothing.
 */
export async function runLoop(options: {
  model: StepModel
  system: string
  ask: string
  tools: Tool[]
  limits?: Partial<LoopLimits>
  on?: (event: LoopEvent) => void
  signal?: AbortSignal
  now?: () => number
  /**
   * Asked when the model answers with no tool to call: words to go on with, when its work isn't done (a card it still
   * holds), or nothing to let it end. Asked again each time, so it says how often it reminds.
   */
  keepGoing?: (text: string) => Promise<string | undefined>
  /**
   * Asked between steps: what people wrote to it since it last looked, as words to give the model at its next step, or
   * nothing. It hears them while it works, with no need to stop and start again.
   */
  hear?: () => Promise<string | undefined>
  /** The conversation of an earlier run to carry on from: the ask is added to its end. */
  start?: LoopTurn[]
  /** Given the conversation each time it grows, to keep it for a run that carries on from it. */
  keep?: (turns: LoopTurn[]) => void
  /**
   * Work, as an agent's on a card, which it wraps up when told a few steps or minutes before its limits (wrapUpAt), and
   * at them says where it stands. Unset, a question it answers from what it looked up.
   */
  work?: boolean
}): Promise<LoopOutcome> {
  const limits = { ...loopLimits, ...options.limits }
  const now = options.now ?? (() => Date.now())
  const started = now()
  const byName = new Map(options.tools.map((tool) => [tool.spec.name, tool]))
  const specs = options.tools.map((tool) => tool.spec)
  const turns: LoopTurn[] = [...(options.start ?? []), { role: 'user', text: options.ask }]
  const heard = async () => {
    const said = await options.hear?.().catch(() => undefined)
    if (said?.trim()) turns.push({ role: 'user', text: said })
    return !!said?.trim()
  }
  const calls: LoopOutcome['calls'] = []
  const usage: Usage = { in: 0, out: 0 }
  let model: string | undefined
  let steps = 0
  let cuts = 0
  let garbled = 0
  let empty = 0
  let warned = false
  // The calls and results of the last step that ran tools, and how many steps before it were the same.
  let lastRound = ''
  let same = 0
  const near = wrapUpAt(limits)
  const names = new Set(specs.map((spec) => spec.name))

  const ask = async (tools: ToolSpec[]) => {
    const step = await unlessStopped(options.model.step({ system: options.system, turns, tools, signal: options.signal, ...(options.on ? { onDelta: (delta) => options.on?.({ type: 'typing', ...delta }) } : {}) }), options.signal)
    steps++
    usage.in += step.usage?.in ?? 0
    usage.out += step.usage?.out ?? 0
    model = step.model ?? model
    if (step.text) options.on?.({ type: 'said', text: step.text })
    return step
  }
  const outcome = (text: string, stopped: LoopOutcome['stopped']): LoopOutcome => ({ text, stopped, steps, calls, usage, ...(model ? { model } : {}) })

  for (;;) {
    // Stopped (its card taken back, say): it ends here, between steps, and throws why.
    options.signal?.throwIfAborted()
    let step = await ask(specs)
    if (step.stop === 'refused') return outcome(step.text, 'refused')
    // Calls it wrote out as text, where its server didn't read them as calls: read here and run, as a model that slips
    // into writing its calls out would otherwise end its work there (on the benchmark, a task in two runs of three).
    // Only its reasoning goes back with them: a provider's own blocks would name calls it never made. Markup that
    // can't be read as a call to one of its tools gets it told so, twice in a row at most.
    if (!step.calls.length && step.stop !== 'length') {
      // A reply with nothing in it, its reasoning ending in a call: that call, as if it had made it.
      const thought = !step.text.trim() && step.raw && typeof step.raw === 'object' && typeof (step.raw as { reasoning?: unknown }).reasoning === 'string' ? (step.raw as { reasoning: string }).reasoning : ''
      const ending = thought ? callsAtEnd(thought) : undefined
      const written = callsWritten(step.text, names, steps) ?? (ending ? callsWritten(ending, names, steps) : undefined)
      if (written) {
        const reasoning = step.raw && typeof step.raw === 'object' && !Array.isArray(step.raw) && Object.keys(step.raw).every((key) => key === 'reasoning')
        step = { text: written.text, calls: written.calls, stop: 'tools', ...(step.usage ? { usage: step.usage } : {}), ...(reasoning ? { raw: step.raw } : {}), ...(step.model ? { model: step.model } : {}) }
      } else if (writesCalls.test(step.text) && garbled < 2 && steps < limits.steps && now() - started < limits.ms) {
        garbled++
        turns.push({ role: 'assistant', text: step.text, calls: [] })
        turns.push({ role: 'user', text: callAsText })
        continue
      }
    }
    if (step.calls.length) {
      garbled = 0
      empty = 0
    }
    // Nothing at all, no call and no words: told so, twice in a row at most. Ended there, it left the work undone (on
    // the benchmark, a task or two a run).
    if (!step.calls.length && step.stop !== 'length' && step.stop !== 'refused' && !step.text.trim() && empty < 2 && steps < limits.steps && now() - started < limits.ms) {
      empty++
      turns.push({ role: 'user', text: saidNothing })
      continue
    }
    // Cut off before it called anything, a few times in a row at most: it goes on, told so. What it wrote stays; its
    // reasoning doesn't. A step that thinks past the length limit without acting is nearly always going round in
    // circles (on the benchmark, the tasks with one passed a quarter of the time, the rest five in six), and kept, all
    // of it was read again at every later step.
    if (step.stop === 'length' && !step.calls.length && cuts < cutsInARow && steps < limits.steps && now() - started < limits.ms) {
      cuts++
      if (step.text.trim()) turns.push({ role: 'assistant', text: step.text, calls: [] })
      turns.push({ role: 'user', text: cutOff })
      continue
    }
    cuts = 0
    if (!step.calls.length || step.stop === 'end') {
      turns.push({ role: 'assistant', text: step.text, calls: [], ...(step.raw !== undefined ? { raw: step.raw } : {}) })
      // Someone wrote while it was finishing: it reads that before it's done.
      if (step.stop !== 'length' && !step.calls.length && await heard()) {
        options.keep?.(turns)
        continue
      }
      const more = step.stop !== 'length' && !step.calls.length ? await options.keepGoing?.(step.text).catch(() => undefined) : undefined
      if (!more) {
        options.keep?.(turns)
        return outcome(step.text, step.stop === 'length' ? 'length' : 'done')
      }
      turns.push({ role: 'user', text: more })
      continue
    }
    turns.push({ role: 'assistant', text: step.text, calls: step.calls, ...(step.raw !== undefined ? { raw: step.raw } : {}) })

    const one = async (call: ToolCall, n: number): Promise<ToolResult> => {
      const tool = byName.get(call.name)
      if (n >= limits.callsPerStep) return { id: call.id, name: call.name, text: `Not run: at most ${limits.callsPerStep} tools are run at once. Ask again if it's still needed.`, failed: true }
      if (!tool) return { id: call.id, name: call.name, text: `There is no tool called ${call.name}. The tools are: ${specs.map((spec) => spec.name).join(', ')}.`, failed: true }
      try {
        return { id: call.id, name: call.name, text: cut(await tool.run(call.input, options.signal), limits.resultChars) || '(Nothing.)' }
      } catch (err) {
        return { id: call.id, name: call.name, text: err instanceof Error ? err.message : String(err), failed: true }
      }
    }
    // Calls that only look and come one after another run together; one that changes something runs on its own, in
    // its place, so what it changes is there for the calls after it. Results go back in the order they were asked.
    const results: ToolResult[] = []
    const looks = (n: number) => n < limits.callsPerStep && !!byName.get(step.calls[n].name)?.readOnly
    for (let n = 0; n < step.calls.length;) {
      let end = n + 1
      if (looks(n)) while (end < step.calls.length && looks(end)) end++
      const batch = step.calls.slice(n, end)
      batch.forEach((call) => options.on?.({ type: 'call', call }))
      const done = await Promise.all(batch.map((call, i) => one(call, n + i)))
      done.forEach((result, i) => {
        results.push(result)
        calls.push({ call: batch[i], result })
        options.on?.({ type: 'result', result })
      })
      n = end
    }
    turns.push({ role: 'tool', results })
    const round = JSON.stringify(step.calls.map((call, i) => [call.name, call.input, results[i]?.text]))
    same = round === lastRound ? same + 1 : 0
    lastRound = round
    if (same + 1 >= repeatsEnd) {
      options.keep?.(turns)
      turns.push({ role: 'user', text: stuck })
      const last = await ask([])
      return outcome(last.text, last.stop === 'refused' ? 'refused' : 'stuck')
    }
    if (same + 1 === repeatsNoted) turns.push({ role: 'user', text: goingRound })
    await heard()
    // Near its limits, once: told to wrap up while it still has its tools.
    const stepsLeft = limits.steps - steps
    const msLeft = limits.ms - (now() - started)
    if (options.work && !warned && stepsLeft > 0 && msLeft > 0 && (stepsLeft <= near.steps || msLeft <= near.ms)) {
      warned = true
      turns.push({ role: 'user', text: stepsLeft <= near.steps ? wrapUp({ steps: stepsLeft }) : wrapUp({ minutes: Math.max(1, Math.round(msLeft / 60_000)) }) })
    }
    options.keep?.(turns)

    const out = steps >= limits.steps ? 'steps' : now() - started >= limits.ms ? 'time' : undefined
    if (out) {
      turns.push({ role: 'user', text: options.work ? outOfRoom : 'That is all the looking up there is room for. Answer now from what you have found, and say plainly what you could not find.' })
      const last = await ask([])
      return outcome(last.text, last.stop === 'refused' ? 'refused' : out)
    }
  }
}
