import type { CliVerb } from './agentCli.ts'

// The binders command a person runs in their own terminal (runner/src/personCli.ts): one verb for each of Binders'
// tools a person has (hub/src/mcpPerson.ts), as an MCP client signed in to the hub as them (binders login). A test holds
// the two lists together. Its verbs keep clear of the ones that keep this machine's agents (add, join, list, logs,
// start, stop, restart, remove), so a card's are card-….

export const personVerbs: CliVerb[] = [
  { verb: 'whoami', tool: 'whoami', usage: 'whoami', help: 'who you are signed in as, and the binders you can open' },
  { verb: 'binders', tool: 'list_binders', usage: 'binders', help: 'your binders, with their repos and how many cards are ready' },
  { verb: 'context', tool: 'get_binder_context', usage: 'context', help: 'a binder’s guide and where to look (--of BINDER or REPO)' },
  { verb: 'ask', tool: 'ask', usage: 'ask QUESTION', help: 'an answer from the binders’ notes and cards, citing them (--binder ID)', words: ['...question'] },
  { verb: 'capture', tool: 'capture', usage: 'capture TEXT --kind dictation', help: 'put a dictation, conversation or meeting transcript in a binder as a note (--kind dictation|conversation|meeting, --title, --folder, --binder)', words: ['...text'] },
  // Notes.
  { verb: 'notes', tool: 'list_notes', usage: 'notes', help: 'a binder’s notes and folders (--binder ID)' },
  { verb: 'note', tool: 'get_note', usage: 'note ID', help: 'a note in full (its id or title), with the work still waiting from it', words: ['...id'] },
  { verb: 'note-new', tool: 'create_note', usage: 'note-new BINDER TEXT', help: 'write a new note in a binder, its first line its title', words: ['binder', '...text'] },
  { verb: 'note-append', tool: 'append_to_note', usage: 'note-append ID TEXT', help: 'add to the end of a note', words: ['id', '...text'] },
  { verb: 'note-edit', tool: 'edit_note', usage: 'note-edit ID [TEXT]', help: 'change a note: --find TEXT --replace TEXT for one passage, or the whole note as TEXT', words: ['id', '...text'] },
  { verb: 'note-move', tool: 'move_note', usage: 'note-move ID [FOLDER]', help: 'move a note into a folder (its name or id), or with none to the top of its binder (--binder ID)', words: ['id', '...folder'] },
  { verb: 'note-set', tool: 'set_note_change_set', usage: 'note-set ID NAME', help: 'name the change set a note’s work goes in (--binder ID)', words: ['id', '...name'] },
  { verb: 'folder-new', tool: 'create_folder', usage: 'folder-new BINDER NAME', help: 'make a folder in a binder (--parent FOLDER)', words: ['binder', '...name'] },
  { verb: 'note-propose', tool: 'propose_note_change', usage: 'note-propose ID TEXT --why REASON', help: 'for a locked note: the whole note as it should read (or --find/--replace), for its owner to review', words: ['id', '...text'] },
  { verb: 'note-proposal-reply', tool: 'reply_to_note_proposal', usage: 'note-proposal-reply PROPOSAL TEXT', help: 'talk over a proposed change to a locked note', words: ['id', '...text'] },
  // Distill: a note's work, proposed and accepted.
  { verb: 'propose', tool: 'propose_work_items', usage: 'propose NOTE --items JSON', help: 'propose a note’s work items, as a JSON list of {title, quote, brief, done_when, size, meant_for}', words: ['note'], json: ['items'] },
  { verb: 'accept', tool: 'accept_proposals', usage: 'accept NOTE', help: 'accept the work waiting from a note, as its one card with each proposal a part (--ids \'["…"]\', --own-cards, --base BRANCH)', words: ['note'], json: ['ids'], booleans: ['own_cards'] },
  { verb: 'dismiss', tool: 'dismiss_proposals', usage: 'dismiss NOTE', help: 'dismiss the work waiting from a note (--ids \'["…"]\' for some of it)', words: ['note'], json: ['ids'] },
  // Cards.
  { verb: 'cards', tool: 'list_tasks', usage: 'cards', help: 'cards on your boards (--binder ID, --stage ready|working|blocked|review|done, --for NAME)' },
  { verb: 'card', tool: 'get_task', usage: 'card CARD', help: 'a card in full: its brief, done when, the note’s words, its plan and conversation', words: ['id'] },
  { verb: 'card-new', tool: 'create_task', usage: 'card-new BINDER TITLE', help: 'put a card on a board, ready for an agent (--brief, --done-when, --size S|M|L, --note ID, --quote, --base BRANCH, --held, --waits-for \'["card-…"]\')', words: ['binder', '...title'], json: ['waits_for'], booleans: ['held'] },
  { verb: 'card-link', tool: 'link_task', usage: 'card-link CARD NOTE', help: 'tie a card to the note it comes from (--quote the note’s words)', words: ['id', 'note'] },
  { verb: 'comment', tool: 'comment_task', usage: 'comment CARD TEXT', help: 'say something on a card: an answer, when its agent asked', words: ['id', '...text'] },
  { verb: 'agents', tool: 'list_agents', usage: 'agents', help: 'the agents that work in a binder, by name (--binder ID)' },
  { verb: 'assign', tool: 'assign_task', usage: 'assign CARD [AGENT]', help: 'give a ready card to an agent by name (--mcp-client NAME for a client of yours)', words: ['id', '...agent'] },
  { verb: 'card-claim', tool: 'claim_task', usage: 'card-claim CARD', help: 'take a card meant for you, or for no one, to work it yourself', words: ['id'] },
  { verb: 'card-update', tool: 'update_task', usage: 'card-update CARD', help: 'on a card you hold: --doing TEXT, --progress 0.5, --note TEXT', words: ['id'], numbers: ['progress'] },
  { verb: 'card-done', tool: 'complete_task', usage: 'card-done CARD SUMMARY', help: 'finish a card you hold (--pull-request owner/repo#12)', words: ['id', '...summary'] },
  { verb: 'card-release', tool: 'release_task', usage: 'card-release CARD [WHY]', help: 'give back a card you hold', words: ['id', '...why'] },
  { verb: 'card-stop', tool: 'stop_task', usage: 'card-stop CARD', help: 'end the work on a card and keep it from being picked up', words: ['id'] },
  { verb: 'card-split', tool: 'split_task', usage: 'card-split CARD --parts JSON', help: 'split a card into parts for a swarm, as a JSON list of {title, brief, agent} (--shared-tree for one tree)', words: ['id'], json: ['parts'], booleans: ['shared_tree'] },
  { verb: 'card-delete', tool: 'delete_task', usage: 'card-delete CARD', help: 'put a card in the binder’s trash', words: ['id'] },
  // What a card's work proposes, and what was said of it.
  { verb: 'change-set', tool: 'get_change_set', usage: 'change-set ID', help: 'what a card’s work proposes, or a change set’s (--outline, --file PATH, --part N)', words: ['id'], booleans: ['outline'], numbers: ['part'] },
  { verb: 'debrief', tool: 'get_debrief', usage: 'debrief CARD', help: 'how a card’s work was explained', words: ['id'] },
  { verb: 'challenge-set', tool: 'get_challenge_set', usage: 'challenge-set ID', help: 'the diff a Challenge of a card or change set reads (--outline, --file PATH, --part N)', words: ['id'], booleans: ['outline'], numbers: ['part'] },
  { verb: 'challenge', tool: 'get_challenge', usage: 'challenge CARD', help: 'what a second agent found wrong with a card’s work', words: ['id'] },
  // Repos.
  { verb: 'brief', tool: 'get_repo_brief', usage: 'brief REPO', help: 'a repo’s brief: what to know before working or reviewing there', words: ['repo'] },
  { verb: 'lesson', tool: 'add_repo_lesson', usage: 'lesson REPO TEXT', help: 'one line the next agent in a repo should know', words: ['repo', '...text'] },
]

export const personVerb = (verb: string) => personVerbs.find((v) => v.verb === verb)

/** The person's commands, one line each, for binders help. */
export function personHelp() {
  const width = 34
  return personVerbs.map((v) => {
    const usage = `binders ${v.usage}`
    return usage.length < width - 1 ? `  ${usage.padEnd(width)}${v.help}` : `  ${usage}\n  ${' '.repeat(width)}${v.help}`
  }).join('\n')
}
