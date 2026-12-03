// The binders command an agent runs (runner/src/desk.ts), one verb for each of Binders' tools an agent has (hub/src/mcp.ts),
// so an agent that works through the command (a runner's cli mode, or a machine whose Claude Code may not load Binders'
// MCP server) can do all an agent on the tools can. The tools only a runner calls (waiting for work, keeping a shared
// tree, its permissions and tokens) have none. A test holds the two lists together.

/** A verb of the binders command, and the tool it calls. */
export interface CliVerb {
  verb: string
  tool: string
  /** How it's typed, after `binders`. */
  usage: string
  help: string
  /** The words after the verb, in order, as the tool's fields: `...name` takes the rest of the words, joined. */
  words?: string[]
  /** The field the run's card goes in when it isn't given. */
  card?: string
  /** The last word is a JSON object whose fields go in as they are (a debrief, findings). */
  object?: boolean
  /** Flags read as JSON (lists), as numbers, and as true or false (a flag alone is true). */
  json?: string[]
  numbers?: string[]
  booleans?: string[]
  /** Answered by the runner itself, beyond calling the tool (the card's inbox, its context, Jira's word on done). */
  own?: boolean
}

export const cliVerbs: CliVerb[] = [
  // The card the run is on.
  { verb: 'card', tool: 'get_task', usage: 'card [CARD]', help: 'a card in full: its brief, what done means, the conversation, its note (yours, unless you name another)', words: ['id'], card: 'id' },
  { verb: 'progress', tool: 'report_progress', usage: 'progress TEXT', help: 'say what you’re doing now, in one line (--of 0.5 for how far along)', own: true },
  { verb: 'comment', tool: 'comment_task', usage: 'comment TEXT', help: 'leave a comment on the card', own: true },
  { verb: 'ask', tool: 'ask', usage: 'ask QUESTION', help: 'ask a person, then stop: you’re started again with the answer', own: true },
  { verb: 'done', tool: 'complete_task', usage: 'done SUMMARY', help: 'finish the card (--pr owner/repo#12 for the pull request you opened)', own: true },
  { verb: 'release', tool: 'release_task', usage: 'release WHY', help: 'give the card back, so another agent or a person can take it', own: true },
  { verb: 'message', tool: 'message_agent', usage: 'message AGENT TEXT', help: 'say something to another agent working now; its replies reach you as you work', own: true },
  { verb: 'run-note', tool: 'write_run_note', usage: 'run-note TEXT', help: 'a scheduled run’s findings, as a note in its schedule’s folder', own: true },
  { verb: 'lesson', tool: 'add_repo_lesson', usage: 'lesson TEXT', help: 'one line the team should know about this repo', own: true },
  { verb: 'lease', tool: 'lease', usage: 'lease NAME', help: 'in a shared tree: take what only one agent should use at a time (a port, a test database)', own: true },
  { verb: 'context', tool: 'get_binder_context', usage: 'context', help: 'this binder’s guide and where to look', own: true },
  { verb: 'send-back', tool: 'send_back_part', usage: 'send-back PART TEXT', help: 'in a shared tree: send another part, done, back to fix what you found in its work (--from PART when you aren’t the part it’s for)', words: ['id', '...text'] },
  // Cards.
  { verb: 'cards', tool: 'list_tasks', usage: 'cards', help: 'cards on the boards you may work on (--stage ready, --binder ID, --mine)', booleans: ['mine'] },
  { verb: 'card-new', tool: 'create_task', usage: 'card-new BINDER TITLE', help: 'suggest a card for a binder’s board, waiting as proposed for a person (--brief, --done-when, --size S|M|L, --waits-for \'["card-…"]\')', words: ['binder', '...title'], json: ['waits_for'] },
  { verb: 'assign', tool: 'assign_task', usage: 'assign CARD AGENT', help: 'give a ready card to an agent, by name or id, so its runner takes it next', words: ['id', '...agent'] },
  // Notes and binders.
  { verb: 'binders', tool: 'list_binders', usage: 'binders', help: 'the binders you may work in, with their repos and how many cards are ready' },
  { verb: 'notes', tool: 'list_notes', usage: 'notes', help: 'a binder’s notes and folders (--binder ID)' },
  { verb: 'note', tool: 'get_note', usage: 'note ID', help: 'read a note (its id or title)', words: ['...id'] },
  { verb: 'note-new', tool: 'create_note', usage: 'note-new BINDER TEXT', help: 'write a new note in a binder, its first line its title', words: ['binder', '...text'] },
  { verb: 'note-append', tool: 'append_to_note', usage: 'note-append ID TEXT', help: 'add to the end of a note', words: ['id', '...text'] },
  { verb: 'note-edit', tool: 'edit_note', usage: 'note-edit ID [TEXT]', help: 'change a note: --find TEXT --replace TEXT for one passage, or the whole note as TEXT', words: ['id', '...text'] },
  { verb: 'note-move', tool: 'move_note', usage: 'note-move ID [FOLDER]', help: 'move a note into a folder (its name or id), or with none to the top of its binder (--binder ID)', words: ['id', '...folder'] },
  { verb: 'folder-new', tool: 'create_folder', usage: 'folder-new BINDER NAME', help: 'make a folder in a binder (--parent FOLDER)', words: ['binder', '...name'] },
  { verb: 'note-propose', tool: 'propose_note_change', usage: 'note-propose ID TEXT --why REASON', help: 'for a locked note: the whole note as it should read (or --find/--replace), for a person to review', words: ['id', '...text'] },
  { verb: 'note-proposal-reply', tool: 'reply_to_note_proposal', usage: 'note-proposal-reply PROPOSAL TEXT', help: 'talk over a proposed change to a locked note with who’s reviewing it', words: ['id', '...text'] },
  { verb: 'propose', tool: 'propose_work_items', usage: 'propose NOTE JSON', help: 'Distill: propose a note’s work items, as a JSON list in one argument, each with its title and quote (the note’s exact words), and any of brief, done_when, size, meant_for', own: true },
  // Repos.
  { verb: 'brief', tool: 'get_repo_brief', usage: 'brief REPO', help: 'a repo’s brief: what to know before working or reviewing there', words: ['repo'] },
  { verb: 'brief-request', tool: 'request_repo_brief', usage: 'brief-request REPO', help: 'ask for a repo’s brief to be written by you, beside your other work (--refresh to write it again)', words: ['repo'], booleans: ['refresh'] },
  { verb: 'brief-send', tool: 'send_repo_brief', usage: 'brief-send REPO TEXT', help: 'send a repo’s brief you were asked to write (--sha COMMIT it describes, --failed WHY)', words: ['repo', '...text'] },
  // Reviewing: change sets, debriefs and Challenges.
  { verb: 'change-set', tool: 'get_change_set', usage: 'change-set [ID]', help: 'what a card’s work proposes, or a change set’s (--outline, --file PATH, --part N)', words: ['id'], card: 'id', booleans: ['outline'], numbers: ['part'] },
  { verb: 'debrief', tool: 'get_debrief', usage: 'debrief [CARD]', help: 'a card’s debrief, as kept on the card', words: ['id'], card: 'id' },
  { verb: 'debrief-add', tool: 'add_to_debrief', usage: 'debrief-add CARD JSON', help: 'while you write a debrief: add to it as you read, as a JSON object of add_to_debrief’s fields (changes, look_at)', words: ['id'], object: true },
  { verb: 'debrief-send', tool: 'send_debrief', usage: 'debrief-send CARD JSON', help: 'send a debrief you were asked for, as a JSON object of send_debrief’s fields (does, changes, try_it, test_plan, risk…)', words: ['id'], object: true },
  { verb: 'challenge', tool: 'get_challenge', usage: 'challenge [CARD]', help: 'a card’s Challenge: who reviewed it, its summary, its findings worst first', words: ['id'], card: 'id' },
  { verb: 'challenge-set', tool: 'get_challenge_set', usage: 'challenge-set ID', help: 'for a card or change set you’re asked to challenge: its diff (--outline, --pull, --file PATH, --part N)', words: ['id'], booleans: ['outline'], numbers: ['part'] },
  { verb: 'findings-add', tool: 'add_findings', usage: 'findings-add ID JSON', help: 'while you challenge: send findings as you find them, as a JSON object with findings', words: ['id'], object: true },
  { verb: 'challenge-send', tool: 'send_challenge', usage: 'challenge-send ID JSON', help: 'send a Challenge’s findings, as a JSON object of send_challenge’s fields (summary, findings…)', words: ['id'], object: true },
  { verb: 'findings-reply', tool: 'reply_to_findings', usage: 'findings-reply CARD JSON', help: 'answer every finding of a Challenge on your work, as a JSON object with replies', words: ['id'], object: true },
  // Chats about notes.
  { verb: 'chat', tool: 'get_chat', usage: 'chat ID', help: 'a chat a person is having with you about a note: the note, and every message so far', words: ['id'] },
  { verb: 'chat-reply', tool: 'chat_reply', usage: 'chat-reply ID TEXT', help: 'answer in a chat (--working true with --doing TEXT while you’re still at it)', words: ['id', '...text'], booleans: ['working'] },
  // Agents.
  { verb: 'whoami', tool: 'whoami', usage: 'whoami', help: 'this agent as Binders knows it: its name, binders, repos, skills and card' },
  { verb: 'agent-new', tool: 'create_agent', usage: 'agent-new NAME --tool claude', help: 'set up a new agent for your owner, when a person asks you to (--model, --access, --repos \'["owner/repo"]\', --binders, --skills, --parallel N)', words: ['...name'], json: ['repos', 'binders', 'skills'], numbers: ['parallel'] },
]

/**
 * The tools only a runner calls, which no verb gives an agent: they keep its runs, its shared trees and its tokens, and
 * send back its answer to a question its owner asked their Brain (the runner takes the question and sends the reply).
 */
export const runnerOnlyTools = ['wait_for_work', 'claim_task', 'update_profile', 'report_diff', 'repo_token', 'ask_permission', 'end_permission', 'join_shared_tree', 'sync_shared_tree', 'finish_shared_part', 'get_ship_plan', 'ship_shared_tree', 'ask_reply']

export const cliVerb = (verb: string) => cliVerbs.find((v) => v.verb === verb)

/** A flag as the tool names its field: --done-when is done_when. */
const fieldOf = (flag: string) => flag.replace(/-/g, '_')

/**
 * A verb's words and flags as the tool's fields, refusing what can't be read (JSON that isn't, a number that isn't).
 * The run's card isn't known here: the runner adds it (`card`).
 */
export function cliArgs(entry: CliVerb, argv: string[]): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  const words: string[] = []
  const booleans = new Set(entry.booleans ?? [])
  for (let i = 0; i < argv.length; i++) {
    const word = argv[i]
    if (!word.startsWith('--') || word === '--') {
      words.push(word)
      continue
    }
    const field = fieldOf(word.slice(2))
    const next = argv[i + 1]
    if (booleans.has(field)) {
      // A flag alone is true; one followed by true or false is that.
      if (next === 'true' || next === 'false') { args[field] = next === 'true'; i++ }
      else args[field] = true
      continue
    }
    if (next === undefined) throw new Error(`--${word.slice(2)} needs a value after it.`)
    i++
    if (entry.json?.includes(field)) {
      try {
        args[field] = JSON.parse(next)
      } catch {
        throw new Error(`--${word.slice(2)} takes JSON, such as '["a", "b"]'.`)
      }
    } else if (entry.numbers?.includes(field)) {
      if (!Number.isFinite(Number(next))) throw new Error(`--${word.slice(2)} takes a number.`)
      args[field] = Number(next)
    } else args[field] = next
  }
  const names = entry.words ?? []
  let at = 0
  for (const name of names) {
    if (name.startsWith('...')) {
      const rest = words.slice(at, entry.object ? -1 : undefined).join(' ').trim()
      if (rest) args[name.slice(3)] = rest
      at = words.length
      break
    }
    if (at >= words.length - (entry.object ? 1 : 0)) break
    args[name] = words[at++]
  }
  if (entry.object) {
    const last = words.length > at ? words[words.length - 1] : undefined
    if (last === undefined) throw new Error(`Give ${entry.tool}’s fields as a JSON object, in one argument after ${names.map((n) => n.replace('...', '').toUpperCase()).join(' ')}.`)
    let fields: unknown
    try {
      fields = JSON.parse(last)
    } catch {
      fields = undefined
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error(`Give ${entry.tool}’s fields as a JSON object, in one argument: '{"…": …}'.`)
    Object.assign(args, fields)
  } else if (at < words.length && !names.some((n) => n.startsWith('...'))) {
    throw new Error(`binders ${entry.verb} takes ${entry.usage.split(' ').slice(1).join(' ') || 'no words'}: see binders help.`)
  }
  return args
}

/** The help for the verbs beyond the card's own, one line each. */
export function cliHelpMore() {
  const width = 30
  const line = (v: CliVerb) => {
    const usage = `binders ${v.usage}`
    return usage.length < width - 1 ? `  ${usage.padEnd(width)}${v.help}` : `  ${usage}\n  ${' '.repeat(width)}${v.help}`
  }
  return cliVerbs.filter((v) => !v.own && !['card', 'note', 'note-append', 'note-propose'].includes(v.verb)).map(line).join('\n')
}
