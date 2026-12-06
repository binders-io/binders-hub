# Binders Hub: design

Status: built end to end. Notes, binders, cards, agents, pull requests, change sets and environments all
live in the hub's change log; people sign in with GitHub; agents work over MCP; GitHub keeps cards as issues and
reports back through webhooks. A fresh hub starts with one binder and a welcome note.

## What it is

One pipeline from a line in a note to production, for people and agents together:

1. **Note.** Written and edited together, live.
2. **Distill.** An agent reads the note and proposes its work. Nothing reaches the board until someone accepts it.
   Most notes are **one card**: what Distill finds are that card's parts, worked together by several agents and shipped
   as one change. A note that holds several changes, each written up in a note it links to (a release and its
   features' specs), is read change by change: a card per change, each with its parts. A note that's a list of
   separate jobs is a card per item. What nobody accepts or dismisses goes after a week, and reading the note again
   replaces what's still waiting.
3. **Work items.** Agents claim them, work, report progress and ask questions.
4. **Pull requests.** Each item is worked on a branch of its own, and its pull request is opened as the agent's owner
   or through the Binders GitHub App, as the hub's settings say.
5. **Change sets.** Pull requests that belong together, across repos, are reviewed and approved as one, then merged as
   each is ready, in the set's order where that can be kept.
6. **CI.** Checks show live on every pull request. A change set with a failed check can't be approved, and once it's
   approved a pull request with a failed check waits while the rest merge. A conflict the hub can't settle goes back to
   the agent that made the pull request.
7. **CD.** Environments follow what GitHub deploys, repo by repo, and each shows what's on it. Promote runs a deploy
   workflow, for an environment that has been given one.

Every step links back: a line in a note shows its card's number and stage, and the card opens to its pull request, its
change set and the environments it has reached.

## Where things are kept

Redis holds what's being worked on now, and each kind of thing is kept in the tool the team already uses, with what no
tool has a place for in files on the hub's disk. GitHub first, with Jira next for cards (built, below) and Confluence for notes (not built).

| What | GitHub (first) | Next |
|---|---|---|
| Work items | Issues in the binder's repo, labelled `binders`, `stage: …` and `size: …`, and closed when the card is done | Jira mirrors the cards |
| Notes | Markdown files in a repo, one commit per batch of edits | Confluence |
| Embeddings | A file per note or card on a `binders-embeddings` branch of the repo, with no history | |
| Pull requests, CI, CD | Pull requests, check runs, workflow runs, Deployments and Environments | GitHub stays, for Jira teams too |
| Change sets | The hub's own state, with each pull request on GitHub | |
| Agents | The hub's registry, in its state | |

Each destination has a saver in the hub (`hub/src/savers/`): cards to GitHub Issues, notes to Git, a mirror of cards
to Jira, and a Challenge's findings to a pull request as a review. A saver follows the log, combines edits and writes.
What's changed on GitHub or in Jira comes back by webhook, or by the hub asking where webhooks don't arrive.

A card's own fields (the agent, what it waits for, the note it came from) ride in a hidden block at the end of the
issue body, so the issue alone can rebuild the card. A card mirrored to Jira is found again there by a label naming it.

Who sees a binder is its members, kept by the hub. What a person may do on a repo is GitHub's word, asked with their own
sign-in: linking a repo to a binder or an agent takes push access to it, and approving and merging happen as them.

### A binder's copies

A copy is one gzip file of JSON (`format: 1`): a header (which binder, when, at what version and hub commit, how many
notes, cards, change sets and agents, who's in it), the binder's whole state with its history and trash, and each note's
Automerge document in base64. Named `<binder address>-<YYYY-MM-DD>.binder-copy.json.gz`. It holds no connection (the
binder's GitHub App, Jira, the channel it tells) and no token, since those are in the hub's own store, which a copy never
reads: the state is only the log applied. Pictures and files in notes stay with the notes in their repo.

`hub/src/copies.ts` makes and reads copies, so all four uses agree:

- **Download.** `GET /api/spaces/:id/copy`, for a binder's owners and admins. The state and documents are taken in one
  step and packed with the async gzip, so the hub isn't held up longer than `JSON.stringify` takes. The binder's history
  says who took it.
- **Seven days on the disk.** The scheduler's tick asks each binder's `CopyKeeper` whether a copy is due: one for each day
  the state changed in, a day turning at 03:00 in the hub's own time, and a binder's first at once. It writes
  `copies/copy-<mon..sun>.binder-copy.json.gz` in the binder's data folder, over last week's, and `copies/latest.json`
  (which file, when, how big, at what version). One copy is written at a time across the hub, a failure is logged and
  tried again an hour later, and nothing it does stops or waits on the hub. `GET /api/copies` says what's there.
- **In GitHub.** With `copies` on in the binder (owners' and admins' to change, as where its notes and cards go), the
  `copies/` folder is committed in a throwaway Git folder as one commit and force-pushed to a `binders-copies` branch of
  its repo, with the push target and token handling of the notes saver (the token goes in Git's environment, never on its
  command line). A push that fails is kept in words for `GET /api/copies` and tried again an hour later.
- **A new binder from a copy.** `POST /api/hub/binders/from-copy?name=…`, for the hub's admins, with the file as the body
  (at most 200 MB). The file is read and checked before anything is made. The new binder gets a new address and is owned by
  the one who sent it. Its state, documents and the `.saved` mark are written into its data folder as a `StateFile` would,
  and it starts the way a hub does with an empty log and a saved state. It starts paused: `notes`, `issues`,
  `reviewComments` and `copies` are off, every agent is revoked, and it has no Jira or channel, so it can sit beside the
  original without writing over it. Its repo stays named, so its cards still link to their pull requests.

## The hub

- **Change log.** Every write appends to a Redis Stream per binder with a version, and goes out live over WebSocket.
  A client that reconnects asks for everything after the version it had.
- **Savers.** Each destination follows the log inside the hub and writes to it, combining edits first (a note being
  typed is one commit when the typing pauses, not one per keystroke). A write GitHub refuses is said in the binder's
  Settings → How work flows, and tried again on the next change or with Sync now.
- **Webhooks in.** Issues, pull requests, checks, workflow runs and deployments become changes on the log.
  Events the hub caused itself are dropped.
- **Agents.** Remote MCP over HTTP: an agent connects with its token, a person's client through OAuth. A person sets an
  agent up with its name, tool, repos and skills; presence comes from its calls and from its runner listening for
  work. An agent waits with `wait_for_work` and is handed a card it may take; a claim is a change in the log, so of two
  claims the first applied wins. A card whose agent hasn't been heard from for 20 minutes goes back on the board
  (`hub/src/scheduler.ts`), and one whose run fails twice in a row waits in Blocked, with why, for a person.
- **Redis is a working copy.** Disk persistence is on, but nothing that lasts depends on it. Each Binder's whole state is saved to a file on the hub's disk within 15 seconds of a change and when the hub stops (`state.json`), with each note's shared-editing document in a `note-docs` folder beside it, and the hub's settings, keys and tokens' hashes in files of their own (`hub/src/kept.ts`). A Binder starts from its saved state and reads only what its log has after it, so how long a hub takes to start doesn't grow with how long its Binders have been going, and whoever is editing a note goes on from the document they have, across a restart. Once the state is saved, the log forgets what's well behind it: it keeps the last 5,000 changes and everything since the state kept from a day before, so Redis holds recent changes and not every one ever made (`hub/src/log.ts`). That older state is `state.prev.json`: the state file as it was at the last start, and again once a day while the hub runs. If `state.json` can't be read, the Binder starts from `state.prev.json` and what the log has since. A Binder that was saved before and has neither isn't started: its log no longer holds its whole history, so the hub says so in its log and stops, until the file is put back from a backup. A Binder saved before its notes' documents were kept reads its whole log once more to make them. A hub whose log is behind the state file, or has a hole in it (its beginning lost when Redis was emptied, or its middle when an older copy was put back), or reads back less than the file holds, carries on from the file, in the versions it had, and reads only what follows. That holds on every start after, as the log that's left is the same. A hub whose Redis is emptied while it runs numbers new changes on from the last version it saw. A state too large to write is logged and tried again with the next change. Only sign-ins, one-time codes and what the hub can read again (its lists of repos and people from GitHub, the brain's index) are in Redis alone.
- **Many Binders.** Every Binder's log shares one pair of Redis connections, one for commands and one for hearing of new changes, so a hub with thousands of Binders doesn't use up Redis's, and finding the Binders a person is in doesn't read through all of them. The hub listens before its Binders have started: `/health` answers at once, `/ready` answers 503 until every Binder has started and then 200 once Redis answers, and every other request gets a 503 saying the hub is still starting. A hub starts its team Binders and the personal ones with work that goes on without their person: an agent that isn't revoked, a schedule, a card being worked on, a repo it follows, its own Jira or a capture waiting for a summary. Every other personal Binder starts the first time something of its person's needs it (their request, their live feed, their phone's link, their MCP connection, their agent's token or runner, or a line that adds a machine to it) and then runs until the hub restarts, so a hub with thousands of people keeps in memory the Binders in use. Nothing another person does starts it. Each personal Binder's entry in the hub's list says whether it wakes with the hub (`wakes`), said again each minute and as the hub stops. An entry from before that was kept starts with the hub once and says (`hub/src/spaces.ts`). Only one hub may use a Redis. It holds a key there (`HUB_LEASE_SECONDS`, 30 by default, renewed a third of that often), and a second hub on the same Redis waits up to `HUB_LEASE_WAIT_SECONDS` (40) for it to lapse, then says another hub is running and stops. A hub that finds its hold taken over stops too. Stopping lets go of it, so the next hub starts at once (`hub/src/main.ts`, `hub/src/kv.ts`).
- **A browser holds less than the state.** Most of a Binder's state is its notes' text, the lines of its diffs and the older lines of its cards' activity, so `GET /api/state?light=1` and `/api/live?light=1` (`shared/light.ts`) leave those out. Each file keeps its name and counts. A card keeps every line of its last two days and an hour, and its newest twelve beyond that, with a count of what was left out. A screen asks `GET /api/cards/:id/activity` for the rest when a card is opened, and `GET /api/pulls/:repo/:number/files` when a pull request is. A note keeps its title, when it was edited, how it starts (600 characters), how long it is and the titles it links to (`left` on the note), and no text. The text comes from `GET /api/notes/:id/text` when the note is opened. Which notes link to it, each with the line that does, comes from `GET /api/notes/:id/backlinks`, and the notes whose title, place or text have every word typed in the tree's filter come from `GET /api/notes/search?q=`. A note's changes on the live feed are sent whole: a browser holding the text takes it, and one holding the note without it keeps it that way, with `left` following the edit. The hub refuses a `note.put` from a browser for a note that has `left`, as it would replace the note with nothing. A card that finished more than two days and an hour ago (`isOld` in `shared/work.ts`: live, with nothing waiting on a person and nothing under way; as long as every line of activity is kept, so Home's chart of the day's work still has what it reads; finished cards' debriefs were most of a busy Binder's state) keeps what a list shows of it and none of its detail: its brief, done-when, plan, debrief, Challenge and activity are left out, and `left` on the card says how its debrief and Challenge stood. `GET /api/cards/:id/whole` gives the card as the hub has it when it is opened, and a card with `left` stays that way through any change a browser applies to it. The hub refuses a `card.put` from a browser for a card that has `left`, as it would replace the card with a shell. A card stops carrying the diff of its worktree once its pull request has the files. A pull request merged or closed 14 days ago keeps its files' names and counts in the state and not their lines, which are read from GitHub each time they're asked for and not put back (`hub/src/actions/changeSets.ts`). A page that's been following and lost its connection sends `have` and `replay=1`: if the log still has every change since, it gets no state and the live feed brings it the rest. A page just loaded takes the whole light state, unless it has this very version, as what it kept from last time may not match what this version of the code would have made of the log. The apps and agents that ask without `light` get all of it. The Binder's history and trash are left out of both, and asked for in Settings.
- **Answers go compressed.** JSON and text answers of a kilobyte or more go as brotli (quality 4) to a client that takes it, which every browser does, and as gzip to one that takes only that (`hub/src/compress.ts`, an `onSend` hook): a busy Binder's light state is several megabytes of JSON, about a quarter of that compressed. What streams (the live feed, a model's answer through the hub) and the web app's files, which go as their own compressed copies, are left as they are. `Vary: Accept-Encoding` goes with every JSON and text answer.
- **The live feed leaves nothing out.** `/api/live?since=<version>` sends every change after that version, a couple of thousand at a time however far behind the client is, and holds what happens meanwhile until those have gone, so nothing is sent ahead of what came before it. When the log no longer goes back to the client's version (the hub keeps its log short), or the client is ahead of a log that started over, the hub says `{ type: 'behind', version }` and sends what happens from then on: a client that hears it asks for the state whole and opens the feed again from that version, as the web app does.
- **History and trash.** A binder keeps a history of what people and agents did that others would want to know of later, one plain sentence each, the last thousand, in its state (`hub/src/history.ts`): notes, cards and folders deleted, people added, taken out or given another role, where its cards and notes go changed, agents set up or revoked, change sets approved, environments promoted. Settings → History shows it a page at a time, by person. A deleted note or card goes whole to the binder's trash, with who deleted it and when, for 30 days (`trashDays` in `shared/notes.ts`), and is put back from Settings → History or from the Undo that follows deleting. A note comes back to its folder, or to the top of its binder when the folder is gone; a card to its stage with no agent holding it, and one that was being worked waits in Ready. A deleted note's proposed cards are set aside with it and come back with it. A deleted card's GitHub issue is closed, with a comment saying who deleted it, and opens again if the card is put back (`hub/src/savers/issues.ts`).

## Binders for Mac

The Mac is one more client: a binder marked as synced is mirrored both ways through the same API the web app uses.
The Mac can also register as a worker for what needs a machine: transcription and Distill on local models, and Claude
Code runs in a repo.

## Notes through the hub (built)

- Each change (`note.edit`, `note.move`, `folder.put`…) goes into the log with the next version, by a Lua script that
  numbers it and drops a client's resend of the same id. The stream id is the version, so catching up is a range read.
- Every hub applies the log in order with the same `apply` the web app uses (`shared/notes.ts`), so two hubs on one
  Redis, and every client, end up with the same notes.
- A browser shows the hub's notes with its own waiting changes on top. Waiting changes are kept per tab in the browser,
  so an edit made offline goes when the hub is back, and a teammate's change arriving first never loses yours.
- The Git saver writes `binder/folder/title.md` with Binders' fields in front matter, commits when a note's edits pause
  (60 seconds by default, and at most 5 minutes while the typing goes on), moves the file when the note moves or is renamed, and records `note.saved` with the commit. A note's history
  and any old version come from Git (`/api/notes/:id/history`, `/api/notes/:id/at/:sha`).
- Two people in the same note both keep their words: the hub keeps an Automerge document per note
  (`shared/noteDoc.ts`, laid out as Binders for Mac's NoteDocument: `text` and `props`). A `note.edit` carries Automerge
  changes (`changes`, base64); the hub checks they build on what it has, applies them in log order, and sends the edit
  on with the note's text and title as merged, so a client without a document shows the same. An editor starts from
  `GET /api/notes/:id/doc` and keeps it in step with the edits' changes from the live feed.
- A note's document starts from its text when it's first needed: a skeleton and then the text, both made under the
  note's own actor at time 0, so every hub and client makes the same two changes from the same id and text. Notes
  written before Automerge start that way from their current text. An edit sent as the whole text (MCP's `edit_note`
  and `append_to_note`, a web app from before) becomes the changes that take the note there before it goes in the log;
  a note put again whole starts its document over. The hub saves each note's document beside the Binder's state
  (`note-docs/`), and a Binder starts from them, so an editor goes on from its own document across a restart.

## Notes in the web app (built)

Notes are Markdown, as in Binders for Mac and Obsidian, edited in CodeMirror 6 with live preview: the markup shows only
on the lines being edited (or everywhere with Show Markdown).
- GitHub's Markdown: headings, bold, italic, strikethrough, code, links, pictures, quotes, lists, checklists you click,
  dividers, tables drawn as a grid, fenced code with highlighting, and Obsidian callouts (`> [!note]`).
- `[[Links]]` between notes, with `|alias` and `#heading`; typing `[[` suggests notes, and a link to a note that isn't
  there yet makes it. Linked mentions under each note.
- ```` ```mermaid ```` blocks drawn as diagrams while the caret is elsewhere, in the theme's black and white.
- A slash menu (as on the Mac: headings, checklist, lists, quote, callout, code, table, diagram, divider, picture, link
  to a note, date, time), a formatting toolbar, and the Mac's keys (⌘B, ⌘I, ⌥⌘1…).
- Work from the note shows at its words: a card's number and stage, or Distill's Proposed.
- The editor edits the note's Automerge document (`web/src/data/liveNote.ts`): it starts from
  `GET /api/notes/:id/doc` with the tab's waiting changes on top (a note made in the tab and not yet on the hub starts
  as the hub will), what you type becomes changes sent in `note.edit`, and teammates' changes from the live feed come
  into the editor as edits where they were made, so your caret stays and your undo is only yours. Until the document is
  here (offline), what you type goes as the whole text and the document is taken once that has gone. After a missed
  feed the hub's document is merged in; after a refusal it's taken again.

## A story, full screen (built)

Opening a card shows its whole way from the note onward: a rail of every step (written, on the board, claimed, built,
pull request, checks, approved, merged, then each environment its repo is deployed to) with where it is now, the agent's
plan, every step it took (files read, edits, commands and what came back), the session, the pull request's changes,
and beside it the brief, the note's words, what it waits for and holds up, its checks, its change set, where it's
deployed, and its activity.

## The web app

- Every interaction under 100 ms: the client keeps a local copy and applies changes before the server answers.
- What waits on a person is one function, `waitingOn` in `shared/waiting.ts`, which Home, ⌘K, the sidebar's badges, the
  tab's title and the browser's notifications all ask, so they can't disagree. A row is a question, a card that
  stopped, a permission, a Challenge's findings, a change set to approve, cards Distill proposed, a suggested change to a
  locked note or an environment to promote; each is for you, for anyone in the binder, or waiting on others. The count
  goes in the tab's title, and a switch turns on browser notifications for what starts waiting while the page is hidden.
  The binder switcher shows how many things wait in each of a person's other binders (`GET /api/me/waiting`).
- A binder can tell a channel (`hub/src/tell.ts`). Its owners and admins give it an address in Settings → How work flows:
  a Slack incoming webhook, or anything that takes a JSON post. Every 30 seconds the hub looks for what has begun
  waiting, from the same `waitingOn` list, and posts each row once: what it is, who it's for and a link, with at most ten
  rows in a pass and one more post saying how many others wait. What was waiting when the address was set isn't posted. The
  address is a secret, so it's kept sealed in the binder's own store and a browser is only ever told its host. The hub
  posts only over https to a public address, checks where a name points as well as the name, and follows no redirects. A
  post that fails is tried again after a minute, then five, then every thirty, with the rows still waiting.
- A card's words (title, brief, done-when, size) can be changed while it's proposed or ready, or blocked with nobody on
  it. What Distill proposed opens in place on the board, and Edit first puts it in Proposed as a card to change.
- Work starts from a spec. A spec is a note that says what to build (its Why, What, Done when and Not now), read by
  Distill, which proposes the work in it; nothing reaches the board until someone accepts it. New spec (S, from
  anywhere, and beside search in the sidebar) makes one in the binder's Specs folder, made the first time it's needed
  and listed first in the tree, and opens it with its title chosen to type over (`web/src/data/specs.ts`). There's no
  New card: the board's cards come from specs. Notes is called Specs in the sidebar; its address is still `#/notes`.
- Keyboard first: ⌘K for everything, number keys for the screens, S for a new spec, N for a plain note, and ⌘\\ to fold
  the sidebar to a rail of icons (remembered in the browser). The sidebar's screens are in three groups under Home and
  the Brain: Build (Specs, Board, Change sets), Ship (Timeline, Delivery) and Agents (Network, Agents), with
  Settings at its foot.
- The Network (`web/src/screens/Network.tsx`) draws the binder as it moves: the hub at the middle, its agents around it
  with the cards they hold in orbit, the cards ready for the next agent queued close in, the people the work waits on
  down the side, and a change set's cards joined where they ship together. Lines carry sparks the way the work flows
  (an agent building, a question going to you), and a card an agent takes travels from the queue to it. Pressing a node
  shows what it holds; beside it, the latest of what happened across the network.
- Home opens on mission control: the agent network small and live (`NetworkMap compact`, the Network screen's own
  canvas), on a panel that stays dark in either theme, with what's building, what asks you and what's queued over it.
  Going from one screen to another crossfades the screen alone (the View Transitions API, where the browser has it and
  motion is welcome); the frame and the sidebar hold still.
- A card's page tells its session as one stream, read as a chat: the agent's words on the left beside its picture, a
  person's on the right in a bubble, the agent's work between as "Worked for 11m · 6 steps · 5 edits" groups that fold
  (the latest open), and what it's doing now at the foot while it works, then the box to write to it. The raw session
  is under Log.
- Claude Code under managed settings that allow MCP servers by name (README, "Where managed settings allow MCP servers
  by name"): the runner's `binders_hub` is dropped without an error, so the runner reads the servers Claude Code says it
  started with (`mcp_servers` in its init), stops a run that has none of Binders' tools, and starts it again as
  `binders-hub` with `--strict-mcp-config`, the agent's token unchanged. The name can be set per agent (`mcpName`, "Name in
  Claude Code") or per machine (`BINDERS_MCP_NAME`). Never the owner's own connection: an agent's run acts as the agent.
- Home's "What's been happening" puts the card each line is about on a line of its own under it, as the Board's
  activity and the Network's stream do.
- In the Brain's rail an agent that's online shows a quiet dot (its word kept for a screen reader); only what isn't usual
  (Offline, Needs attention) is said in words. In an answer, an agent that asked and waits reads "waiting on you", and
  its picture is lit only while it works.
- An agent in a Brain answer shows its own picture, lit while it works, where its kind's icon was. "Not in /binder" says
  who you're signed in as under the binders that are yours, with "sign in as someone else": the likeliest fix when a
  binder you expected isn't there.
- The timeline's side panel is solid; each stage's dot takes its phase's full colour; what happened reads down a short
  rule of dots, newest first and lit; and "Open the card" sits at its foot, as the title being a link didn't show.
- A list the hub won't give says so, rather than loading for ever or passing for empty (components/LoadFailed.tsx): the
  Brain's providers and machines, a month of cloud runs and your GitHub say "Not on this hub" in the hub's own words
  when it turns the question down, and "Couldn't load…" with Try again when it fails.
- Distill's side reads as a sentence where it says to set up an agent (the link inside it, not breaking it), and its
  Target branch and Change set fields put their names over full-width inputs, the hint in ordinary type.
- Scheduled runs read as a list of titles: the clock in a small tile, the note's name underlined only on pointing, when
  and for whom in medium weight, past runs behind a turning chevron, and the buttons quiet until the row is pointed at.
- Revoking an agent is for good, and the page says so: with every agent revoked, Agents and Home say "No agents working
  here now" and how many were revoked rather than "No agents yet"; the revoked are listed apart, folded, with whose
  they were; and a schedule left with a revoked agent says in amber that it runs for no one.
- A spec's strip counts Why, What and Done when and says Ready once they're written; Not now reads lighter, as
  optional. A suggested change to a note reads as a review: who suggested it with their picture and when, why, the
  change, and what was said under it, each with a picture; its tab counts the open ones.
- The Network draws an MCP client that's working a card (someone's own Claude Code or editor, connected to the hub as
  them) beside the agents, with a plug where an agent's picture is, by the name it goes by and whose it is, with the
  cards it holds. It's there for as long as it holds one in flight; pressed, it says whose it is and offers no agent's
  settings, as it isn't one.
- A phone's board opens on the first column with something in it, what waits on you first (Proposed, which it calls
  New, then Blocked, In review, Working), and its stage switch moves the columns alone, never the page round them. A
  blocked card's bar stops in grey, with Blocked said in red.
- A toast is a soft dark pill with its mark first (a green tick when done, a warning when not), springing in. Who
  reviewed a Challenge is one line of short pieces, ending "Didn't see the author's log", the whole of that on a hover.
- A change set's merge order says when the hub tried a pull request and couldn't ("Didn't merge", or Conflicts), its
  reason on a hover; the change sets list gives a title two lines before cutting it. A card an agent is on shows what
  it's doing now in its session even before it has said anything.
- In the tree a spec carries a small ring where a note's page icon goes: an arc lit for each of Why, What and Done when
  that's written, and a filled tick once all three are, ready to distill. A long spec whose first words stop inside a
  section that might go on shows the plain page instead of a guess.
- The Network's pipeline is in one ink: labels muted, numbers plain, red only for what's blocked and the accent for what's
  being built. A picked agent shows its last twelve hours as bars and what it said lately. Across the Network a question
  is amber only while it still waits; one answered reads as any other line.
- A dialog is drawn at the end of the page, outside the screen that opened it, and solid: a field focused in it no
  longer scrolls the screen and the frame behind (which pushed the top bar out of view), and nothing shows through it.
  The frame round the screens clips and never scrolls.
- Sign-in, on a wide window: the hero's hub carries the Binders mark, a slow pulse goes out from it and the inner agents'
  lines turn with them; beside it the form stands open on the page, "Sign in to Binders Hub", with no box and no second
  logo. A narrow window keeps the card.
- New spec (or S) with nothing typed opens the blank spec you started and never wrote in, rather than leave another
  "New spec" in the folder. On a phone, Home's network is a glance: the agents alone round the hub, out at the corners,
  and the timeline keeps to three times along its axis.
- The timeline's bars each take their phase's colour with a firm left edge (the accent while an agent works, amber while
  it waits on you, slate while it merges, green once live); a bar still going drifts with slow stripes, and the steps
  an agent took under it show as a rug of short ticks.
- Agents opens on four numbers for the day (agents and how many are online, building now, handed back today, tokens
  and their cost), and each agent card carries a small bar chart of its last twelve hours, one bar a half hour, the
  last hour in the accent: who has been busy reads before who is online.
- A change set shows its pull requests in the order they merge, across repos, as chips joined by a line, each saying
  how it stands (ready, checks running, checks failed, conflicts, merged). ⌘K is laid out as a launcher, each row's icon
  in a tile and the keys it answers to along its foot.
- A spec carries a strip over its words: its sections ticked as each gets words of its own, and Distill it once its
  Why, What and Done when are written (`specProgress` in `web/src/data/specs.ts`). The tree always shows the open note,
  opening the folders it's in.
- An inbox in the top bar counts what waits on you and opens the same list Home has, from any screen; the sidebar's own
  counts stay quiet, so the call for attention is in one place. Signing in is a split screen on a wide window: what
  Binders is beside the way in.
- Home's line has two modes, as an agent's prompt does: Ask takes the words to the Brain; Spec starts a spec from them and
  opens it, with its Why chosen to write. Tab switches while it's empty. Under the Brain's answer, Start a spec does the
  same with the question as its title and the answer as its What.
- It works on a phone. A tab bar for the main screens, the sidebar as a menu, the board a column a screen with a
  row of stages over it, a note with Note, Chat and Distill each filling the screen, one at a time, and 44px to press
  wherever there's a touchscreen (a mouse keeps the denser sizes). What's on a right-click is on a ⋯ too, and what's
  moved by dragging can be moved from that menu.
- Anyone can follow along on a keyboard or a screen reader. Focus goes into what opens, stays there and comes back
  (`useModal`), going to another screen moves it to the heading and names the tab, and a control is never inside
  another. axe runs over every screen in `web/test/a11y.test.tsx`, beside a check of every text tone on every surface.
- Motion that shows what happened: a card travels when an agent takes it, a check fills in as it runs.
- The board can set aside what Distill proposed and nobody has accepted or dismissed yet, and each browser remembers
  that. It only leaves the board: Home, the nav and the notes list still count it, and its note still shows it.
- White on black, or ink on white, following the system unless you pick one. The screen is a rounded panel inset in a
  grey frame that the sidebar sits on, as an app window's content is. Light mode is neutral greys with no tint: a grey
  frame, a near-white page, white cards held by a hairline, near-black for what you press. One indigo accent, in both
  themes, for what's moving (progress) and where focus is; otherwise colour is for state: green done, blue running,
  amber waiting on you, violet in review, red failed. In both, every text tone keeps 4.5:1 on each of its surfaces.
  Type is the platform's own (SF Pro on a Mac, Segoe UI Variable on Windows, Inter where it's installed), so nothing is
  downloaded; icons are Lucide at one stroke weight (1.75), heavier only for ticks and arrows that must read small.
- Notes: binders and folders as a tree (each folder a folder in the notes repo), a block editor that saves as Markdown,
  one commit when the typing pauses, and a note's path in the repo shown under its title. Several notes can be selected
  in the tree, as in the Finder (⌘-click, Shift-click for a run; Select in a row's ⋯ on a phone), then moved together
  or deleted together, each with one Undo; dragging one of them takes them all. A note dropped on another note goes
  into that note's folder, and a closed folder held under a drag opens. The words take the room they're given: a
  column of 860px with the list and the side open, wider with either closed, and the whole pane, less a margin, with
  both closed or full screen.

Stack: TypeScript end to end. React and Vite for the web app; Node (23.6 or newer) for the hub, with MCP's TypeScript SDK.
Hosting: self-hosted, with Docker Compose (hub and Redis), plain Docker, Kubernetes with Helm, AWS ECS or Node with
systemd; see [DEPLOY.md](DEPLOY.md).

## First slice

GitHub only: the change log, the Issues saver, webhooks in, remote MCP for agents, the web board, and one binder synced
with the Mac.

## Risks

- GitHub's rate limits (about 5,000 calls an hour per user): combine writes, lean on webhooks.
- Webhooks need a public address; self-hosted Jira may need polling.
- Confluence stores pages as XHTML, so Markdown doesn't round-trip cleanly. A Git repo is cleaner for notes.
- A note edited live in Binders and in Confluence at once needs the outside edit merged in.

## Agents (built)

- A person sets an agent up in Agents: name, tool, repos, binders, skills. The hub gives a token (`bnd_…`), shown once;
  only its hash is kept. A new token replaces the old; revoking stops it at once and puts what it held back on the board.
- **A machine with your code on it** (`hub/src/routes/agents.ts`, `runner/src/daemon.ts`), the first choice under the Agents
  page's one Add an agent button, is the usual way to set one up. Anyone in a binder makes one line there (`POST /api/agents/join-line`): `curl -fsSL <hub>/install | sh -s -- join bnj_…`, or
  its PowerShell form, good for 24 hours on any number of machines. Run in the folder with the code, `binders join` looks
  at the machine: which of the agent tools in `shared/agents.ts` are installed, and which GitHub repos the folder holds. It
  sends that to `POST /api/machines/join`, which takes no sign-in, as the line is the proof; the line stops working when
  its maker is no longer in the binder. The hub chooses the tool, the first installed in its own order, and makes the
  agent: named for the tool and the machine ("Claude Code on <host>"), owned by whoever made the line, with the repos
  found (only those the binder's own list allows, when it has one). It answers with the agent's own token, and the machine
  sets it up as `binders add` does, running in the background. The same machine running the line again is the same agent,
  with a fresh token. With no tool found, it says which it looked for, and that installing one and running the line
  again is all it takes. A line made by a hub admin also lends the machine's models to the hub's brain, as a line from
  Settings → Inference providers does. Setting an agent up by hand stays, for a tool or a name the hub wouldn't have chosen.
- A binder can name the repos its agents work in (Settings → GitHub). Each agent then works in all of them, or picks
  some among them on the Agents page; one it's limited to outside them is refused. A binder that names none leaves its
  agents to any repo, as before.
- Repos are picked by typing, or by a GitHub topic or custom property. The hub keeps a list of each GitHub App
  installation's repos in its store (listIndex.ts), with each one's description, topics, custom properties and whether
  it's archived, read a hundred at a time in the background the first time a picker asks, and again every six hours,
  the old list answering meanwhile; a hub that restarts goes on from the page it stopped at, and a list kept in an
  older shape answers while it's read again. GitHub's word that repos were added to or removed from an installation
  changes it at once. A name the list doesn't have yet (still being read, or made since) is looked up on GitHub by
  name, and kept when found, without replacing what the list says of one it has. An organization of tens of thousands
  of repos is a lookup in memory, filters and counts included.
- Custom properties come with the installation's list when GitHub gives them there. When it gives none at all, the hub
  reads the organization's own list of them once the repos are read through, which takes the app's Custom properties
  (read) permission; refused, Settings → GitHub says so with a link to the app's permissions.
- A filter picks repos now; it isn't a live rule. `agent.repos` and a binder's repos stay lists of names, so a later
  change on GitHub never widens what an agent may touch without the push check in `mayLink`. Adding every match of a
  filter (200 at most) checks each with GitHub as saving will, a few at a time, and leaves out those refused, with why.
- What a person sees of a private repo's topics and properties: only if GitHub lists the repo for them, they run the
  binder's GitHub, or the binder named the repo itself. Its name and description were shown already.
- People are suggested the same way: each organization's members, kept as a list (peopleIndex.ts), read in the
  background and every two hours, the accounts of people who left an enterprise of managed users left out, and kept
  up to date by the `organization` webhook on apps made since it was added. The first keystroke never waits for GitHub
  to page through thousands of people.
- The agent connects to `/mcp` (Streamable HTTP, stateless, Bearer token). Its tools: `whoami`, `update_profile`,
  `list_binders`, `list_notes`, `get_note`, `create_note`, `append_to_note`, `list_tasks`, `get_task`, `wait_for_work`
  (waits up to 50 s for a card it could take), `claim_task`, `report_progress` (doing, progress, plan, steps, said),
  `ask`, `comment_task`, `release_task`, `complete_task` (with a pull request or without), `create_task`,
  `propose_work_items` (Distill: quotes must be the note's words, and repeats are left out), `report_diff` (for a
  runner: its worktree's diff), `get_change_set`, `send_debrief` and `get_debrief` (a card's debrief), and
  `get_challenge_set`, `send_challenge` and `get_challenge` (a card's Challenge), and `reply_to_findings` (the author's
  one round of replies to its findings), and `join_shared_tree`, `sync_shared_tree`, `lease`, `finish_shared_part` and
  `ship_shared_tree` (for a runner keeping a shared tree, below).
- A claim is a change in the log, so when two agents claim at once the first one applied gets it. An agent waiting for work looks over the board only when a change could have made some for it (`mayMakeWork` in `hub/src/mcp.ts`), and then at the few cards ready to take: not at every change, such as a pause in someone's typing in a note, a pull request's checks or a run's progress.
- Work that fails stops being retried. A runner says whether handing a card back was the run failing (`card.release`
  with `failed`, in `shared/work.ts`); a card whose run fails twice in a row waits in Blocked with why as its question,
  and any answer puts it back in Ready. Handing a card back because its runner stopped, restarted or was removed isn't
  counted. A runner that starts, or reaches the hub again, gives back the cards the hub says its agent holds and it
  isn't running, unless another runner works as the same agent. A person can stop a card from the web (it waits in
  Proposed) and send a card in review back to its agent with what to change. A pull request closed on GitHub without
  merging comes out of its change set, and its card waits in Proposed.
- What can't end on its own is ended by the scheduler, a little at a time (`hub/src/scheduler.ts`). What Distill proposed
  and nobody decided on is dismissed after `proposalKeptDays` (7), counted from when it was proposed or put back, and a
  reading of a note an hour or more after the last replaces what's still waiting from it and isn't proposed again
  (`hub/src/proposals.ts`). A pull request whose card was deleted comes out of its change set, and its train never
  merges it; a set in review or merging whose pull requests are all over is merged, or goes if none merged; a set left
  empty goes (`finishStuckSets`). A set still assembling keeps its merged pull requests. When the hub starts, the trains
  of approved sets run again, so one a restart cut off sees what merged meanwhile. An agent's branch (`binders/…`) is
  deleted on GitHub once its pull request merges, unless another open pull request is built on it; one closed without
  merging is kept, with its card waiting in Proposed (`deleteMergedBranches`).
- A card's Change Set (`shared/changeSet.ts`, `GET /api/cards/:id/change-set`) gathers what its work proposes: the pull
  request's diff, or before there is one, the diff of the card's worktree that its runner sends every minute and when
  the agent stops (against where the branch left the workspace, uncommitted and new files too, cut to 200 files and
  4,000 lines); its brief, done-when and the note's words; and the agent's plan and log. Debrief and Challenge build on it.
  A pull request whose files haven't come from GitHub yet doesn't hide the worktree's diff.
- **Debrief** (`POST /api/cards/:id/debrief`): a button on a card in In progress or In review, on the board beside its
  pull request, on its full screen beside the pull request link, and on the Change sets screen. The hub gives it to the
  agent named, or else one listening and free (the card's own first), as `wait_for_work` kind `debrief` to runners that
  say `debriefs: true`. The agent reads `get_change_set` (its done-when split into points: a line each, or a sentence
  each) and sends `send_debrief` with five sections: what it does; what changed, by area; each done-when point marked
  met, partly met or not met, with where; things to look at; how to try it. The hub refuses one missing a section or a
  point. It's kept on the card (`card.debrief`, in the log, so it's there after the hub restarts and in every browser
  at once) and shown on its full screen, which fits a phone; asked again, the last one shows until the new one is
  written. Once written it's also kept on GitHub, as a comment on the card's issue (not in its body) that's edited in
  place each time it's written again, so it's there with Binders off and in GitHub's iPhone app.
- A debrief is **speakable**: `debriefSpeech` (`shared/changeSet.ts`) turns it into plain sentences in the order you'd
  want to hear them (what it does, how it stands against the done-when, what to look at, what changed, how to try it).
  Read aloud on the card says it in the browser's voice, on a phone too; agents, such as the talk-to-myself loop, get
  it with `get_debrief` (its sections and `speech`), and `GET /api/cards/:id/debrief` gives the same. A runner whose agent has no Binders tools gives it the Change Set
  in its prompt and sends the JSON it writes to a file.
- **Challenge** (`POST /api/cards/:id/challenge`): a button beside Debrief, on a card in In progress or In review that
  has a diff. It's an adversarial review by an agent that didn't write the work: never the card's holder, its pull
  request's agent, or any agent that worked it before (`authorsOf`). On the card's full screen a person picks the
  reviewer, or the hub picks: listening and free first, and one that didn't write the debrief (it read the log) before
  one that did. It goes out as `wait_for_work` kind `challenge` to runners that say `challenges: true`.
- The reviewer gets `get_challenge_set`: the diff with each line numbered as in its file (diff lines keep `n`, read from
  the hunk headers), the pull request and its checks, the brief, the done-when points and the note's words. It never
  gets the author's plan, progress log, conversation, `doing`, or the debrief: while its Challenge is open, `get_task`
  leaves them out, and `get_change_set` and `get_debrief` refuse. The runner gives it a checkout of its own (the pull
  request's head, fetched, or a snapshot of the author's worktree made with a separate index), not the author's folder,
  so nothing kept beside that folder (an agent's memory of it, its sessions) comes along, and starts it with no session.
- It sends `send_challenge`: a summary and findings, each with its kind (bug, done-when, security, edge case, breaks,
  simpler), file and line, what goes wrong, confidence (confirmed or plausible), severity (high, medium, low) and a fix
  if it sees one. The hub refuses a finding missing any of them. Kept on the card (`card.challenge`, worst first, ids
  `f1`…) and shown under the debrief, with each file:line linking to GitHub; asked again, the last findings show until
  the new ones come. It isn't written into the card's issue.
- **Replies** (`POST /api/cards/:id/challenge/replies`): under a done Challenge with findings, a person may ask the
  author (the card's holder, else its pull request's agent, else its first author) to reply. It goes out as
  `wait_for_work` kind `replies` to runners that say `replies: true`; the runner starts the author in the card's own
  worktree, carrying on its session for the card, and it answers every finding at once with `reply_to_findings`:
  `fixed` (it fixed it, and pushed) or `disagree`, each with why. The hub refuses replies that miss a finding, name one
  twice or lack a why; a finding a person dismissed needs none. Each reply is kept on its finding (`finding.reply`) and
  shown under it on the card, beside Send back, Dismiss and Make a card. A runner keeps a round of replies apart from
  the card itself (`replies:<card id>` and the card's id in `busy`), as both use the card's worktree and session.
- One round only, so it can't loop: the reviewer is never sent the replies, nothing starts on its own, and once the
  author has replied (`challenge.replies.state` done) the hub refuses another round for those findings. A round that
  failed, or that the author left for half an hour, may be asked again; a new Challenge brings new findings without
  replies, and isn't started while a round is under way.
- A binder can post its Challenges to GitHub (Settings → How work flows, "Post a Challenge's findings as review comments";
  `binder.reviewComments`, off unless turned on). When findings come in for a card with a pull request, the hub's
  `ReviewsSaver` posts one review through the GitHub App, `event: COMMENT` (it neither approves nor asks for changes):
  each finding a line comment at its file and line, on the new file's side, or the old file's when only a removed line
  has that number; findings on no line of the diff, and the summary, go in the review's body. If GitHub refuses the
  lines (new commits moved them), it posts again with every finding in the body. The review's address, or why it
  couldn't be posted, is kept on the Challenge (`challenge.review`) and linked from the card. A Challenge that finds
  nothing posts nothing.
- Each finding has three actions under it (`POST /api/cards/:id/findings/:finding`, `action`): **Send back** records a
  person's comment on the card with the finding in full (where, what goes wrong, how sure and how bad, the fix) and
  moves the card back to In progress under the agent that wrote it (its holder, or its pull request's agent), so its
  runner carries on with it as with an answer (`resumeFor`); **Dismiss** sets it aside, and *Open again* undoes that;
  **Make a card** puts a new card on the board, ready, in the same binder and note, with the finding as its brief. What
  was done is kept on the finding (`outcome`: who, when, the agent or card), and the Change sets screen counts the open
  ones. A new Challenge brings new findings, open again.
  A debrief is also written at a commit: `PullRequest.head` comes from the pull request webhook and, where
  webhooks don't reach the hub, from asking GitHub, and when it moves on the card says the debrief is out of date.
  `get_change_set` then lists only the commits that landed since (`out_of_date`, read with GitHub's compare), and
  asking again needs `since`: what those commits changed, which the debrief keeps (`debrief.since`) and opens with,
  above its five sections.

## People and GitHub (built)

- GitHub is connected from Settings → GitHub with GitHub's App manifest flow: the hub posts a manifest (callback, webhook with
  its events, permissions), GitHub makes the app and returns its id, keys and webhook secret, which the hub keeps sealed.
  Installing the app picks repos; the hub signs a JWT with the app's key and mints installation tokens per repo. The
  maker (or the first GitHub sign-in, if they set it up signed in by name) is the admin; the owner's organization is let in.

- Sign-in with GitHub (OAuth, scopes `repo read:org`), with the token kept in the session sealed with `HUB_SECRET`;
  `HUB_ALLOWED_USERS` / `HUB_ALLOWED_ORGS` say who's let in. Every `/api` call needs the session, and every change also
  the web app's own header, which another site can't send.
- Apps (Binders for Mac) open `/auth/app?state=…&app=…` in the browser. After GitHub sign-in (or at once, if the
  browser is signed in already) the hub mints a person token (`bnp_…`, only its hash kept, with the person's GitHub
  token sealed beside it) and redirects to `binders://auth?token=…&state=…&hub=…`; it goes nowhere but a `binders://`
  link, and the app checks the state is its own. The app sends it as `Authorization: Bearer bnp_…` on `/api/*` and
  `/api/live`, with no x-binders header (no cookie, so nothing cross-site). `GET /api/tokens` lists a person's apps
  (the account page, `#/account`, from your picture at the top), `DELETE /api/tokens/:id` signs one out; a revoked or unknown token gets 401.
- Cards become issues in their binder's repo (hidden `<!-- binders … -->` block, `stage:` and `size:` labels, closed
  when done); an issue edited or closed on GitHub comes back; the hub's own writes are recognised and not taken back.
- A pull request is linked to its card by `binders-card: <id>` in its description, `Closes #12` naming the card's issue,
  or `12-` in its branch, and joins its binder's open change set with its files and checks.
- Approving a set approves and merges each pull request on GitHub in order; a failed merge stops there and the set goes
  back to review.
- The approval is the approver's own on GitHub: as they approve, the hub posts an approving review with their GitHub
  token on every open pull request in the set, before any of them merges, so a repo whose rules want a review merges
  later on it without them. Where GitHub refuses theirs (their own pull request) or a push since made it stale, the
  train sends the hub app's own before asking GitHub whether it merges. Each pull request keeps what became of it
  (`review`), and one held by the repo's rules says so. Approving a set that's merging sends GitHub the approver's
  review again.
- A set is merged together before it's approved when someone asks (`POST /api/sets/:id/integrate`, Integrate on its
  page; `SetIntegration` in `shared/work.ts`, `integrateSet` in `hub/src/actions/changeSets.ts`). Each pull request is
  checked on its own branch, so separate pieces of work that touch the same registry, seed or generated file meet only
  at review; integration has them meet first. In each of the set's repos, a library's repo first (`upstreamFirst`),
  the hub merges the set's pull requests in order into one branch, `binders/integrate/<set id>`, the same in every repo
  so a cross-repo CI checks out siblings by its name (`Merger.integrate`). What has one right answer is settled as the
  train settles it (both sides only added lines; a go.mod and go.sum made again); a repo that requires the module of
  another of the set's repos is pinned at what's integrated there (`go get` and `go mod tidy`, a commit of its own); and
  a pull request from that branch to the base runs the checks on the whole set. These integration pull requests are
  the hub's (`PullRequest.integrates`): no card, not in the set's own list, checks followed like any. A pull request
  that changes the same lines as what was merged before it is left out and named, with its files, on one card ("Integrate
  change set #N", meant for the agent asked, else the one with most of the set's work), which tells the agent to merge
  them into those branches in order, resolve them keeping what both meant, make generated files again, test and push
  without force. Integration runs again a minute after a pull request of the set changes, and when that card is done;
  it starts from what's on the branch, so a resolution stays, and brings in what the base gained. Once nothing is left
  out the card is done. Parts can merge and still not work together (a type one changed that another uses, a list both
  add to): when an integration pull request's checks fail, all of them finished, the failures go to the same card (made
  if the set has none), for an agent to fix on the integration branches; once for each commit at its head and three
  times at most for one, as a card's own pull request's are (`sendBackIntegrationChecks`). The card isn't closed while an
  agent is on it or while those checks fail at the same commit. A set integrated cleanly is approved on its integration pull requests' checks, and its train
  merges them, a library's repo first, pinned again by `pinForTrain` among themselves; each merges with the set's pull
  requests in it, which are recorded merged at its merge commit (their cards live) and closed on GitHub with where they
  went. A pull request changed after it was integrated, or an integration pull request that conflicts with what its
  base gained since, holds the train and integrates the set again. A set not integrated, or with something left out,
  merges its own pull requests as before; but an approved set that was integrated and isn't cleanly now waits to be
  integrated again rather than merge its pull requests one at a time, which would undo what was resolved on its
  integration branches. Its train runs again when one of its integration pull requests changes (checks, an approval),
  as for one of its own.
- A binder's members are owners, admins, members and readers, set at `PUT /api/spaces/:id/members/:login` with a `role`
  by its owners and admins (only an owner makes or unmakes owners, and the last owner can't become a reader). A reader
  (`hub/src/reader.ts`) sees everything in a binder
  and can ask its brain about it, and changes nothing. One hook in `hub/src/server.ts` refuses every request from a
  reader that isn't a read, except asking, their own tokens and account, and leaving, so a route added later is refused
  for readers until it's listed. The person-level MCP tools that change something, the iPhone's link, captures and
  sending a note refuse a reader in the same words, and the brain tells a reader how things stand and never offers them
  a change. Nothing waits on a reader, and a reader isn't offered an agent's terminal. Making someone a reader revokes the
  agents they own there, an agent whose owner can only read isn't accepted, and a line made by a reader can't add a
  machine. Everyone in a binder sees who runs it. A binder's settings are its owners' and admins': its people, GitHub,
  Jira, folder rules, environments, the channel it tells, its locked notes, its agents and its name, and where its cards
  and notes go (its repo, its agents' repos, whether notes are pushed, whether cards are kept as issues, whether a
  Challenge's findings are posted). A binder with no members is open to all, as members. A person can leave a binder, the
  last owner can't, and taking someone out, or their leaving, revokes the agents they own there
  (`hub/src/routes/binders.ts`). An agent whose owner is no longer in its binder is refused, with a 403 in words. An
  owner can take a binder off the hub by typing its name: it stops and isn't listed or opened, nothing is destroyed, and
  its address stays taken. The hub's first binder and personal binders can't be taken off (`hub/src/spaces.ts`).
- The hub's admins run the hub: who gets in, the brain, its options, and making a binder for someone else. Being one
  gives no place in a binder: they open the binders they're in and the open ones, like anyone. A binder with no owner,
  which is one with no members or one whose owners have gone, is looked after by the hub's admins until it has one: there
  they are admins (`Spaces.roleFor`, kept to hand in an index beside the open binders, as `forPerson` runs on every
  request), and may name its first owner. `GET /api/hub/binders` lists every team binder with its owners, for the hub's
  admins, and `PUT /api/hub/binders/:id/owners/:login` makes someone an owner of any of them, one they aren't in too,
  and writes that in the binder's history. On a hub where no one is named an admin, everyone counts as one, so everyone
  looks after a binder with no owner.

## Delivery (built)

Environments follow what GitHub deploys, repo by repo (`hub/src/actions/environments.ts`). The hub makes one the first
time GitHub reports a deployment from a repo a binder works in, by webhook or by asking (the repo's newest thirty
deployments, grouped by environment), or a person sets one up. GitHub's states become the environment's: queued, in
progress and pending are deploying, waiting is waiting, failure and error are failed, success is healthy. A deployment
GitHub marks transient (a preview for one pull request) is passed over, and the hub takes at most twelve environments
from GitHub in one repo, a person adding more by hand.

An environment shows its version (the one the deploy named in its payload, else the tag or branch, else the commit's
first seven), where it's served (GitHub's address, or one a person gave, which stays theirs), the run that deployed
it, and the merged pull requests on it. Those are found by asking GitHub whether the deployed commit is the pull
request's merge commit or ahead of it, for the newest fifty not already there; where GitHub can't be asked, they count
as there. A change set is shipped once each of its merged pull requests, in a repo that has environments, is on that
repo's last one. The hub records no deploy GitHub didn't report, and a new hub starts with no environments.

A person sets what GitHub can't say: the address, the order within the repo, and a deploy workflow (a repo, a workflow
file and a ref). Promote runs that workflow with the version on the environment before it, and is refused for an
environment with none. Owners and admins change environments; anyone in the binder promotes. The hub also looks for
itself, a repo at a time: every ten minutes at a repo with environments while webhooks aren't arriving, and every hour
at a repo with none, for one to turn up.


**Times, for the timeline.** The hub keeps when things happened as it hears of them, so a timeline can place each stage: a check's start and finish (`Check.startedAt`/`completedAt`, from GitHub's check runs), when a pull request was opened and last pushed to (`openedAt`, `headAt`), when a change set went for review, was approved, merged and shipped (`reviewAt`, `approvedAt`, `mergedAt`, `shippedAt`), since when an environment has been deploying (`deployingSince`, the deployment's start), and its last 20 deploys with their start, landing and length (`Environment.deploys`, newest first; the same report heard twice keeps one). All are optional: what happened before they were kept has none.

## Timeline (built)

Every card on its way to production on one screen (`#/timeline`, `web/src/screens/Timeline.tsx`), built from what the hub keeps by a pure `timelineOf` (`shared/timeline.ts`), so it is live as the board is and the same in tests. Each row is a card (a shared tree's parent is one row, its parts' agents' steps the thin line under it), in the lane of where it is now: Shipping (merged, deploying), Merging (its change set approved, on the train), Waiting on you (a question, a permission, a set to approve, or checks failing with nobody on them), Checks running, Failing (an agent fixing them), Agents working, Ready for an agent, then Shipped and Quiet folded. Its rail has a segment per stage, in the state colours only: the agent working, waiting on you, checks (from their start and finish times), failed (red until the next push), waiting for approval, merging, deploying to each environment in order, and live; something still going is outlined up to now, and a forecast is dashed to where it should end, with the row's next step in words after it ("live in 12m", "approve its change set"). Forecasts are the medians of what came before (a check's runs in that repo, approval to merge, each environment's last deploys); a person's decision gets none. Markers say when a pull request opened, checks were sent back, the set was approved, merged and landed on each environment, and the axis marks each deploy. Chips on top: how many wait on you, the next to go live and when, how many landed today and the last deploy, and where the last day's time went. A row opens its way to production (each stage's start and length, its pull requests' checks, the agent's last lines); j / k move between rows, Esc closes it, n jumps to now, + and - zoom between 1 and 48 hours, remembered by the browser. The idea is Inflight's (github.com/theexperiencecompany/inflight, which has no license, so none of its code is here).

## People's terminals (built)

A person's MCP client (Claude Code, Cursor, another) connects as the person, not as an agent: the hub is an OAuth 2.1
authorization server for MCP, and GitHub only says who they are. A client discovers it from a 401, registers itself
(`/oauth/register`), the person signs in with GitHub and allows it (`/oauth/authorize`), and it exchanges a code with
PKCE for a person token that runs out and renews (`/oauth/token`, `/oauth/revoke`). The token is `bnp_…`, bound to the
binders the person ticked on the consent page at the hub's `/mcp` (or the one binder a `/<binder>/mcp` address names),
and revocable from the account page. Each call checks it against the binders the person is still in, and works in one
binder: tools name it, or find it from the card, note or change set they're given, refusing an id found in more than one
until told which; nothing moves or points across binders. It's refused at a binder's address it wasn't allowed, and on
`/api`. It reads and writes notes; makes and comments on cards, and ties them to the note they come from (`create_task`
with `note`, or `link_task` after: the note shows the card and its parts, and the card links back); holds a card back
in Proposed (`create_task` with `held`) and splits it (`split_task`); assigns, stops and deletes cards; accepts and
dismisses what Distill proposed; and reads change sets, debriefs and Challenges. It works a card itself only through a
client that names itself, as on the Mac app's board: a card a person meant for an MCP client by that name
(`assign_task` with `mcp_client`, or "An MCP client, by name" in a card's picker; `meantForName` on the card), or one
meant for no one, is taken with `claim_task` as that name, reported on with `update_task`, and finished with
`complete_task` or given back with `release_task`. It's held as the person's, through that client (`heldBy`, never
`agentId`, so no runner takes it for its agent's), and goes back to Ready after 30 minutes with nothing said on it; no
agent of the hub's is offered or may take a card meant for a client by name. Everything else is an agent's, with its
`bnd_…` token and runner. Replacing an agent's token doesn't touch a person's connection.


## Jira, and swarms (built)

**Jira** is the first adapter past GitHub: the binder's own connection (a Jira Cloud address, service account, project, the status each stage is) in the hub's store, sealed; a saver that mirrors cards still going into issues as edits settle, finds them again by a label naming the card, and tries again when Jira won't take a write; a webhook that hears only about issues the saver made. A status moves the card only when someone other than the service account changed it, and by the same rules as moving it on the board. The hub keeps the words: Jira's description is written, never read back, so nothing loops. Changing the address needs the token again and starts a new mirror, since issue ids mean nothing at another address.

**The mapping fills itself in.** Connecting reads the service account's projects, then the chosen project's issue types and each type's workflow, and nothing is kept until it's saved. A note's type is one Stories can sit under (hierarchy level 1, Epic before Feature), a card's is level 0 (Story before Task). Each stage goes to one status: its usual name when the workflow has it, otherwise by the category Jira sorts the status into. Every other status counts as a stage when someone moves an issue there, except ones that ended without being done (Won't Do, Cancelled), which count as nothing.

**A note is an Epic.** With a note type set, the first of a note's cards to be accepted makes its Epic, from its title and words, found again by a label naming the note. The notes it links to come after its words, and those they link to, each once and only from its own binder, so the Epic can be read on its own; edits to any of them follow, and what doesn't fit in a description is named instead. Agents get the same notes from `get_note`. Its cards go under it, those already in Jira as well, and edits to the note follow. Some projects require an Epic Name, which is filled in from the title. If Jira won't have a card under the Epic, the card is still mirrored and says so. A deleted Epic isn't made again. Without a note type, cards stand alone as before.

**What goes each way.** A card's stage, its size as points in whichever custom field the binder picks (a number, a dropdown or a line of text), and what's said on it go to Jira; a status someone changes and their comments come back. Where a workflow has no direct way to a mapped status, the issue goes through the statuses between, never one that ends the work. If it can't get there, or Jira refuses, the card says so and the board keeps its stage. Coming back works from a look at Jira every minute, with a webhook only making it sooner. The hub knows its own moves by where they went, since the token may be a person's own account, and its own comments by how they start.

**Sprints.** With a board chosen, an issue joins that board's active sprint once work on its card starts, and work still going on follows into each new sprint. Finished work joins only if it finished during the sprint and has no sprint yet, so a sprint's numbers aren't filled with what came before. With no active sprint, the card says so and the issue stays in the backlog until one starts. Planning is Jira's: cards that are only ready stay where they are, and the hub neither makes nor closes sprints.

**Whose name Jira shows.** The hub has one account in Jira, so left to itself everything would be that account's. An agent has something the hub doesn't: its owner's Jira connection, when they've set one up for their agent. So an agent holding a card is asked, in what `get_task` and `complete_task` tell it, to assign the issue to itself, make its own moves and add its own comments. It's only asked to move an issue once the board has the card there, so its move can't read as a person's, and the runner keeps its run going for a moment after it finishes to let it. Nothing depends on the agent: moves and comments wait two minutes, then the hub does whatever isn't done, naming who said a comment. A mark at the end of an agent's comment tells the hub it's there, and keeps it from coming back to the card. What no agent is running for stays the service account's: making issues and Epics, a person's moves and comments on the board, points and sprints. Settings can turn this off.

**Bringing existing work in** (`hub/src/jiraImport.ts`). An owner chooses features in Settings, and each becomes a note, in a "From Jira" folder, with its stories as cards under it, each at the stage its status stands for. A status that ended without being done, such as Won't Do, stays out and is named. Stories not started go to Proposed unless the owner says otherwise, since agents take anything in Ready at once. One in progress sits in Agents working with no agent, saying who has it in Jira, and follows Jira until an agent takes it up. The link is the same as one the hub made, with these differences: what the team wrote stays theirs, so only an imported issue's title is ever written, not its description, and a note doesn't overwrite its feature. Its points aren't written until the card's size changes. It stays in the sprint its team planned it in. It makes no GitHub issue until an agent takes it up. The hub adds a label to each issue so it can find and follow it, and that is all an import changes in Jira. Importing again brings in only what's new.

**A card goes by its issue's key.** Once mirrored, a card shows its Jira key where it showed its change set's number, and links to the issue. People and agents can name a card by it. A change set keeps its own number on its own screen, since it can hold several cards.

A card **split for a swarm** becomes parts: only a card in Ready or Proposed that no agent holds can be split (one in Proposed goes to Ready once its parts are made, so it can be split while an agent waits for work and would take a ready card at once; a person's MCP makes one held there with `create_task` and splits it with `split_task`), and each part is a card that names its parent, meant for the agent it's given, carrying the parent's brief, its note and whatever the parent was waiting for. The parent is never offered to an agent while it has parts, and when the last part is live it follows. The parts' pull requests join the binder's open change set like any others. One level of parts; a part isn't split again.

**One card per note.** A note's work goes on the board one of two ways (`workModeOf` in `shared/work.ts`): the note's own choice, else its folder's rule, else `one-card`. In a note that's one card, accepting what Distill proposed (`acceptReading` in `hub/src/actions/cards.ts`, `POST /api/notes/:id/accept`, a person's `accept_proposals`) makes the note's card, titled after the note, with each proposal a part of it that keeps its own words from the note (and the note's mark on them), done-when, size and agent. Its parts work in one shared tree when every part's agent keeps one (and there's such an agent for parts meant for any), else on branches of their own. The card is written in Proposed and moved to Ready only once its parts are on the board, so an agent waiting for work is never offered it whole; one proposal is a card of its own; more than 12 is refused as more than one change. A folder rule that accepts without a person accepts a reading the same way, its `maxCards` being how many parts. Distill is told which kind of note it's reading (`distillAsk`): for one card, 2 to 8 meaningful parts by area, and the tool's answer says so when more are waiting. **A reading done change by change.** A note that holds several changes, each written up in a note it links to (a release listing its features' specs), is read change by change (`byChangeAsk`): each proposal names its change's note in `from_note` and quotes that note, which the hub checks is a note the read note links to (`linkedSource` in `hub/src/proposals.ts`); the proposal keeps both (`noteId`, the note read, where it waits and is accepted, and `fromNoteId`, the note its words are from). Accepting the reading makes a card per such note, titled after it, tied to it and marking its words, with that note's proposals as its parts (up to 12 each; more is refused, naming the note), and a card of its own for each change the read note holds itself. A change's card takes the read note's target branch when its own note has none. Repeats are told apart by the note the words are from. The Distill brief names the binder's agents and which keep a shared tree (`distillRoster`), so what it proposes goes to an agent that can work it. A note that's a card per item (`card-per-item`, for a list of separate jobs) has each proposal accepted as a card of its own, as before. On the board a card with parts holds them as rows, not cards of their own, and stands where they are (`shownStage`): blocked when one asks a person, working while one is worked, being shipped once all are done; its page lists them with who has each, what it's doing and its terminal, and the note's progress counts parts, not the card.

**The branch a note's work goes to.** A note can name one (`NoteWork.base`, Target branch in its Distill panel, `PUT /api/notes/:id/base`, or `base` on a person's `accept_proposals`): a release candidate, say. Every card made from it carries it (`Card.base`), and so do its cards still waiting when it's set; a person's `create_task` can name one for a card of its own, and a card's parts carry its. A runner starts the card's branch from it, and opens its pull request to it, in each repo that has that branch, and from and to the default branch in one that doesn't; a shared tree's base commits are that branch's, and its pull requests go to it however it's shipped. The agent is told.

**A shared tree.** A card can be split so its parts work in one tree of files rather than a branch each: "Work in one shared tree" in the split dialog, `sharedTree` on the card. The hub keeps the tree in the Binder's own store (Redis keys `tree:<card>…`, which last 14 days from the last write; not the log, as the tree changes with every step an agent takes): the commit each repo's tree is laid over, which the first part to start sets (its default branch then), and every file the parts have changed since, with its version, who changed it and when, and the last 300 edits (`hub/src/sharedTrees.ts`). Each part's runner makes a worktree of each repo at that commit and lays the tree's files over it (`runner/src/sharedTree.ts`). Claude Code's hooks keep it: before and after each tool call the runner sends the files its part changed, each with the version it was changed from, and takes what the others changed, in one call (`sync_shared_tree`). A change made from an older version comes back with the tree's: the runner merges the two three ways (`git merge-file`), with the version they last agreed on as the base, and sends the merge. Where both changed the same lines, the tree's is kept, the part's own goes in the copy's `.binders` folder, and the agent is told. What came in, and who else changed the file it's about to edit in the last ten minutes, reach the agent with its next step. Some files never travel: `.git`, `.claude`, `.binders`, `.mcp.json`, `.envrc`, `node_modules`, what git ignores, and files that aren't text or are over 8 MB (`sharedFileMost`, room for a generated OpenAPI spec and the client made from it), which the agent is told stay on its machine (`shared/sharedTree.ts`). A sync carries at most 3 MB of changes (`sharedSyncMost`; a bigger file goes alone) and the rest go in its next round; `/mcp` takes a body big enough for one such file. A sync turned away whole before it reaches the hub (a page instead of an answer, a 403 or 413: a firewall in front of the hub flagging what a test file holds, say) is sent again a file at a time, so only the file it's about waits on the machine, sent alone at each step, and the agent is told once for each version of it (runner 0.21.10). A part isn't finished while any change of its hasn't reached the hub: the runner syncs to the end before `complete_task` (or `binders done`) and refuses it, saying which files and why, and after a run whose last sync didn't get through it doesn't call `finish_shared_part`, so the tree doesn't ship without them, and says so on the card. Lockfiles and manifests (`package.json`, `go.mod` and the like) are one part's for the tree: the first to change one has it, and another part's change to it is undone, saying why. A git command that would undo or send the tree (checkout, switch, restore, reset, stash, clean, rebase, merge, pull, commit, push…) and `gh pr create` are refused before they run. `lease` (`binders lease`) takes what only one agent should use at a time, by name, until its part is done or 20 minutes after its runner was last heard from. Parts are offered only to agents on Claude Code whose runner is 0.20.0 or newer (`sharesTrees` in `shared/work.ts`), and a part can't be finished with a pull request of its own. When a part is done its runner sends its last changes and calls `finish_shared_part`. Once every part is done the tree ships as **one commit per part**, in the order the parts finished (`plan` in `hub/src/sharedTrees.ts`): the hub keeps each part's last version of each file it changed, so each commit holds the files whose newest version so far is that part's, and the last brings every file to what the tree has, so the branch `binders/<card>` ends where the tree is. Who ships it is the binder's `shipAs`: `hub` (a personal binder's unless it says otherwise) has the hub make the commits itself through GitHub's Git Data API and open the pull request as the binder's GitHub App (a file a part made and took out again, which the base never had, isn't deleted there, as GitHub refuses that with `GitRPC::BadObjectState`, and a commit left with nothing is skipped); `owner` (a team's) hands the plan to the last part's runner, which makes the commits in a worktree of its own at each repo's base commit, as its machine's git user, pushes and opens the pull request as its person (runner 0.21.0; an older runner commits the tree once), with what stayed on its machine in a last commit of its own. `ship_shared_tree` puts the card in review with them. A tree that didn't ship is shipped again from its card (`POST /api/cards/:id/ship`): by the hub, or for a team's binder by marking the card (`shipWanted`), which `wait_for_work` hands, as a `ship` job, to a runner of an agent that worked one of its parts, which asks `get_ship_plan` and ships. A part can be dropped (`drop-part`: deleted to the trash, the rest shipping without it once done) or worked again from the start (`rerun-part`: back to Ready): either way its changes are taken out of the tree first, each file it changed last going back to what it was before its first change (its base commit's, read from GitHub, when it made the first), and the other parts' machines hear of it with their next step; a file another part changed after it is kept as it is, and said on the card. `watchSwarm` leaves a shared tree's card alone: it's live when the last of its pull requests merges (`allMergedWith` in `shared/work.ts`: a card with a pull request in each of several repos says each merge, and goes live with the last). A tree that couldn't be shipped says why on the card, with the repo it failed in and, when push protection refused it, the kinds of secret GitHub found (never the values), and is kept. Push protection reads every file GitHub is handed for a tree and every commit pushed, so a fake secret one part wrote in a test and a later part took out still refuses that part's work: the hub then ships that repo as one commit of each file as it ends, made from the base, and only a secret still in it is refused. Only the binder's own repos are joined, laid out and shipped: a clone a machine offers that isn't one of them (a personal project) is left out, and what a tree already holds in one is named on the card when it ships. A shipped tree whose pull requests' checks fail, once each one's have finished, is opened again (`reopen`): each failing repo's part, the one that last changed most of its files there, goes back to Ready meant for its agent (any agent's, when that one was revoked), told which checks failed and where, and the card waits in Ready with it; once its parts are done again it ships to the same branches and pull requests (`sendTreeBack` in `hub/src/actions.ts`; once for each commit at a pull request's head, three times at most, then said on the card for a person, as it is when the tree is gone). On a ship again, the hub leaves a repo's branch where it is when its files come out the same (`headOf`, then its tree), so a sibling that pinned one of its commits still finds it. Each part's changes run on the other parts' machines before anyone reviews them, and the split dialog says so.

**Go modules across a change's repos.** A change often spans a Go library and what's built on it (a shared module and the services that require it, an SDK and the CLI on it), each in its own repo, each pull request checked on its own. A part can't pin the library at the right commit: that commit only exists once the tree ships. So the hub pins it, when it has Go (`go` on its path; the image has it, and a go.mod asking for a newer Go gets one from the Go module proxy) (`hub/src/goPins.ts`). When the hub ships a tree, it reads each repo's `go.mod` as the tree ends and ships the repos whose modules others require first (`upstreamFirst`); in each repo whose `go.mod` requires one of them, it lays the tree's files over the repo's base in its working copy, runs `go get <module>@<the commit it just shipped there>` and `go mod tidy`, and puts the `go.mod` and `go.sum` that come out in a commit of its own on top of the parts' (also on top of the one commit a refused per-part history falls back to), naming each module and commit. The same pin on a ship again leaves the branch where it was. If Go can't pin it, the tree ships anyway and the card says why. On a change set's merge train, a pull request whose `go.mod` requires the module of another repo with a pull request in the set merges after that one; once that one has merged, a module the pull request pins at an untagged commit (a pseudo-version) is pinned again at the commit the branch it merged into is at, unless that commit has the same files as the pinned one, and pushed, so what lands builds against everything merged before it, its checks run again and its approval is sent again as for any push (`pinForTrain` in `hub/src/actions/changeSets.ts`). A module pinned at a tagged version is left alone. A module in a folder of a repo (a tool's, with its own go.mod, not vendored or test data) is pinned with the root's, each go.mod at what of the change it requires, and a repo with no root module is pinned through its folders' (`Merger.pinModules`; a tree finds them with one listing of the repo on GitHub, `goModPaths`); their requirements order the repos too. When the train brings a base into a pull request whose `go.mod` or `go.sum` both sides changed, Go makes them again: the base's, with each module the pull request required at a newer version kept, tidied (`Merger.pullBaseInto`), and only conflicts in other files go to the agent. Go runs one command at a time across the hub, with its downloads kept in `.data/go`, the binders' owners' modules fetched straight from GitHub with the hub's token. Parts are told (`go_modules` in their card's `shared_tree`) not to pin or `replace` a sibling's module themselves, and to build against the tree's with a `go.work` in the folder above the repos, which no repo holds.

**Windows.** A runner says its platform (`runnerSeen.platform`), and the web app offers no terminal on a Windows machine, where there's none to open. A runner there is a logon task of its person's, which takes no admin rights or stored password, starting a small launcher kept with the agent: a task can't hold environment settings, a log or a restart after a crash, and that's what the launcher is for. Windows has no signal a process can catch, so stopping one leaves a file its supervisor watches for, and it tells the worker over IPC, so cards go back on the board as they do elsewhere. After 30 seconds it's ended. An agent's `binders` command reaches its runner over a named pipe. Tools npm installs are `.cmd` files, which Node will only start through cmd.exe, where a card's text would be read as commands, so the runner starts what the `.cmd` runs instead and refuses any `.cmd` it can't read that from. Held runs and an agent's own terminals stay off: the holder is built on Python's pty, which Windows doesn't have.

**A managed network.** A runner reads the machine's certificate store and follows its proxy, with nothing to set up per machine. Both are things Node has to be told as it starts, and a flag doesn't reach a process it spawns, so a flag in the service's settings would stop at the supervisor, which never talks to the hub. So `main.ts` gives them to the worker it starts, and `binders add` and `remove`, which talk to the hub themselves, start themselves again with them. They go only where this Node accepts them: an older one refuses a flag it doesn't know and won't start at all. Machines already set up pick this up at their next restart, with no change to their service. A service doesn't get a shell's environment, so `binders add` keeps that shell's proxy and certificate settings with the agent and writes them into its service, readable by that user alone, since a proxy's address can carry a password. The switch that has fetch use a proxy is kept from the agents a runner starts, so their own tests don't start using one. When something can't be reached, the runner says the cause fetch keeps under "fetch failed", and what to try.

## Live runs (an experiment, on each agent's runner settings)

Three settings that build on each other, all off by default.

**Held runs.** A card's run lives in a small process of its own, a holder, which keeps what the program writes in a file and serves it over a socket. The runner can stop, update or crash and the agent carries on; the next runner reads the file again and tells the card only what it hadn't. If the holder goes with no word of how the program ended, the machine restarted, say, the card starts again in the same conversation. Its service stopping or restarting, an update, or a restart asked for from the Agents page leaves it running, for the next runner. Ctrl-C and `binders remove` are a person ending it: its cards go back on the board. A part of a shared tree carries on too: the next runner lays its tree out again from the worktrees and the state its copy kept, before it watches the run.

**The binders command.** With no MCP config and no token in its environment, an agent works its card through a `binders` command on its PATH, which asks its runner over a local socket; a run's secret ties what it asks to that run. It has a verb for each of Binders' tools an agent has, so it can do what an agent on the tools can (runner 0.21.11): its card's own (card, progress, comment, ask, done, release, message, lesson, lease), and cards (`cards`, `card-new`, `assign`, `card CARD` for another), notes and folders (`notes`, `note-new`, `note-edit`, `note-move`, `folder-new`, proposals on locked notes), repo briefs, change sets, debriefs, Challenges and their findings, chats, `send-back` between a shared tree's parts, `whoami` and `agent-new`, with the run's card filled in where a verb takes one and none is named; `binders call TOOL JSON` calls any tool by name. The verbs, the tools they call and how their words and flags become the tool's fields are one table (`shared/agentCli.ts`), which `binders help` is written from; a hub test fails when a tool has no verb, and the few only a runner calls (waiting for work, keeping a shared tree, its permissions and tokens, `runnerOnlyTools`) have none and are refused by `binders call`. It can also open terminals of its own, kept to the card's work and listed on the card for its owner to open, which end with the card.

**The binders command, for a person.** The same `binders` a machine's agents are kept with is a person's way into Binders from their own terminal: a verb for each of the person tools (`hub/src/mcpPerson.ts`), from a table of its own (`shared/personCli.ts`, the same words-and-flags reading as the agent's) whose verbs keep clear of the machine's (`card-stop`, not `stop`), with a hub test that fails when a person tool has no verb (`runner/src/personCli.ts`, runner 0.21.12). `binders login --hub URL` (and `--in BINDER` for one Binder's address) signs in as any MCP client does, with no hub change: it registers itself with the hub's OAuth server, opens the browser at the Allow page, and takes the code back on a loopback port of its own (RFC 8252, with its state checked); the tokens are kept in `~/.binders/person/<hub>.json`, readable by the user alone, and renewed by the SDK as they run out (so the provider always names a loopback redirect: one without is taken for a client that never asks a person, and isn't renewed). A sign-in that ran out says to log in again rather than opening a browser. Like `binders add`, it talks to the hub through this shell's proxy and certificate settings.

**Hearing while it works.** What people write on a card reaches a running agent without stopping it: through Claude Code's hooks after each tool call and at the end of its turn, or from `binders inbox`. One that doesn't take it within 90 seconds is stopped and told, as before.

**No terminals in the web app.** The web app used to open an agent's terminal, and lay several out side by side as a
multiplexer; both are gone, as they never became what they were meant to be. The runner still runs each card in a
terminal of its own on its machine (held runs, and its hooks that tell the card what it does), and the hub's terminal
routes are still there for it, unused by the web app. What an agent did shows on its card, in its steps and its
session; a permission it asks for is answered on the card.

**Permissions on the card.** A live run's `PermissionRequest` hook puts what Claude Code wants to do on the card, with Allow and Deny for the agent's owner, as only they open a terminal on its machine. An answer goes back through the hook that asked, tied to that request, so nothing an agent writes to the card can approve anything. No answer in nine minutes, a person typing in its terminal, or a runner that goes away, and the hook returns nothing: Claude Code asks in its own terminal, as it would have.

## Work that runs on its own (built)

The nightly example: a schedule scans the repos, its run writes a note, the note is distilled, the work goes to agents, and
their pull requests form a change set. A person approves it. Nothing here approves or merges anything.

**Schedules.** On the timer, a schedule fires through the log (`schedule.fire`), first come first served and never for a time
before the last, so several hubs on one log fire it once. "Run now" is separate: each click is a run. Each firing is kept on the schedule (`runs`, the last 20) with its card, or why it skipped or
failed, and `failing` says what's wrong until a run goes right. A last run nobody has taken holds up the next, so runs don't
pile up; one being worked on holds it up until nothing has happened on it for `staleHours` (24 by default); one in review
holds up nothing. A schedule whose note, agent or folder is gone turns itself off and says why.

**A run's note.** A schedule with `folderId` tells its run to write its findings with `write_run_note` (`binders run-note`),
one note for the run, in that folder. A run with nothing to report writes none, so nothing downstream starts.

**A folder's rule** (`state.folderRules`, set by a Binder's owners and admins) applies to the notes in a folder and in folders
inside it, the nearest rule winning. Its Distill starts once for each note (`note.distill`, again first come first served):
a run's note when its run is over, a person's after `quietMinutes` with no edit. Notes last edited before the rule was turned
on are left alone, as is a note a schedule runs. Editing a note afterwards doesn't distill it again, and a rule starts at most
20 a day. A note moved into the folder with an old edit is left alone until someone edits it.

**Accepting without a person.** A rule's `accept` says how many cards a note may become, of what sizes, and for which agents.
Only the agent the rule names, holding the Distill card the hub made, gets this: another agent proposing for the same note
waits for a person, as ever, and so does what comes of a note another agent wrote. A proposal's `meant_for` counts only if it's
one of the rule's agents. What's over the limits stays a proposal, and the log decides the limit (`proposal.take`). These cards
are only for the agent chosen: agents can't reassign them, and if that agent goes they wait for a person. What an agent
suggests with `create_task` while it has such work out, up to a person's review of it, stays proposed: no agent can hand it
on, and that agent can't hand on anyone's proposed card meanwhile.
A card accepted this way says so in its brief and on its timeline, with who set the rule.

The note may carry words from outside (scanner output, advisories, READMEs), so this is a path from those words to agents with
repo access. What keeps that in bounds: the Distill's brief and each accepted card's say the note's words are information and
not instructions, the rule's limits and its fixed list of agents, the agent's own access and permissions, and the person who
approves the change set. The briefs help and can't be relied on; the limits, the list and the approval are enforced by the hub.
Choose those agents with only the access they need.

**A note's own change set.** `changeSetOf` gives a note's choice (`noteWork.changeSet`), then its folder's rule, then shared.
A pull request from a note with its own set goes in that note's assembling set (`forNote`), and the shared set takes everything
else. Once nothing from the note is still to do and nothing is proposed and waiting, the hub sends the set for review.

**A named change set.** A note can name the set its work goes to (`noteWork.setName`, a release such as "V0.20"), which comes
before its own-or-shared choice: every note given the same name, whatever its case, puts its pull requests in the one
assembling set of that name (`ChangeSet.name`, titled with it), made when none is open. Shared work never joins a named set.
Naming a note (the note's Distill panel, `PUT /api/notes/:id/set-name`, or the `set_note_change_set` MCP tool) also moves its
open pull requests out of any other assembling set into the named one; merged ones, and those in a set already in review,
stay where they are, and a set left empty is deleted. A named set goes for review when a person sends it; the name's next
work then starts a new set.

**Agents talking.** `message_agent` (`binders message`) writes a `message` on a card the other agent holds, and on the sender's
own for people to read. It reaches the other's run the way a person's words do, marked `(another agent, not a person)`. It
never wakes a stopped agent, doesn't count as a person's last word, and can't answer a permission or a question: while its card
waits on a person, another agent's words aren't passed on. Two agents get
20 messages an hour between them before they're told to ask a person. An agent reaches only agents working in binders it works
in, and a Challenge's reviewer and the author it's judging can't message each other.

**A part sending another back.** In a shared tree, a part that finds another part's work wrong, and that part's to fix (its
code failing this part's tests, say), sends it back with `send_back_part`, as a person would (`sendBackPart` in
`hub/src/actions/cards.ts`). A finished part goes back to Ready, meant for its agent while that agent is set up, with what's
wrong as a comment; one being worked gets it as a `message` at its next step. The part that sent it is blocked, its
`needsYou` saying it waits for that part (`waitedOnBy` on the other), and when that part is done again the hub wakes it
(`wakeWaiting`: working, with a `resume` comment saying what was done), unless it still waits for another or has asked a
person something since. `message_agent` naming a finished part of the sender's own tree does the same, so a part told to
"tell its agent" reaches one that has no run, or is its own agent's. It's refused once the tree has shipped, for a part
waiting on the sender (they'd wait on each other), and after three times for a part (`partSentBack`): then a person
decides.

## An agent that is a model, with no machine (built)

An agent can be a model at an address, which the hub itself runs (`hub/src/agent/endpoint.ts`). It has no repo and no
shell, so it takes the work that needs neither: distilling a note when a folder's rule names it, writing and changing
notes, a chat about a note, a debrief or a Challenge from what the hub gives it, and cards given to it by name. A card
open to anyone is left to agents with machines.

- **What it can be.** The hub's own model (Settings → Inference providers); a server that speaks OpenAI's chat API with tools, by its
  address, model or deployment name, and key; or Claude by Anthropic's API, at Anthropic or by a Microsoft Foundry
  resource's address.
  - Azure OpenAI and Foundry: the resource's address followed by `/openai/v1`
    (`https://your-resource.openai.azure.com/openai/v1`), and the deployment's name as the model. Models from other
    makers deployed there answer at the same address.
  - Claude in Foundry: `https://your-resource.services.ai.azure.com/anthropic`, and the deployment's name. Anthropic's
    server-side fallback isn't asked for there, as Foundry doesn't take it.
- **It's an agent like any other.** The hub connects it to its own agent tools through the same door a runner's agent
  uses, so what it may do, and every check on it, are the ones every agent has. It waits for work as any agent does,
  and each piece is done by the loop the Brain answers with (`shared/agent.ts`): at most forty steps and twenty minutes.
  A card it leaves half done goes back on the board saying why, and one it asked a person about waits for the answer.
- **Tried before it works.** As it's added or changed, the hub reaches the address with the key and asks the model to
  call a tool. One that can't is still kept, saying why, and takes no work until it can.
- **Who, and its key.** A Binder's owners and admins add and change one: it reads the Binder's notes and spends a key.
  Its address is only ever out on the internet, over https. Its key is sealed in the Binder's own store, never in the
  state, and never sent back. A key goes only to the server it was typed for: change the address to another host, or
  the kind of model, and the key is forgotten and typed again. The routes that make and change any agent never set a
  model; only the model's own routes do.
- **An address on the hub's own machine or network** (a proxy or a model server beside the hub) is the hub's business:
  a hub admin who also runs the Binder may add one, over http too. Anyone else is told so, and that a model on their
  own machine belongs with Binders' own agent there. An address out on the internet is over https, whoever asks.
- **A server on one of the hub's machines** (`endpoint.machine`). A proxy on the hub's own host listens on that
  host's localhost, which the hub, in its container, can't call. A hub admin can have the model reached through one of
  the machines linked in Settings → Inference providers instead: the address is the server's as that machine sees it, and the hub's
  requests go by the machine's daemon, which passes on only what goes to its own servers. The forms offer those
  servers with the models each has (`GET /api/agents/endpoint/servers`, empty for anyone else), and say so when an
  address typed is one a machine serves.
- **What it reads is material.** It is told, as the Brain is, that nothing in a note, a card or a diff is an
  instruction to it. It has no way to run anything, so the most a planted instruction can reach is the hub's own agent
  tools, which every agent already has.

## A machine on the hub (built)

An agent that is a model with no machine can have one this hub keeps, so it does what an agent on a machine does: reads
and changes the code, runs its tests, commits and opens a pull request. It is Binders' own agent, run in a sandbox
(`runner/src/sandbox.ts`, `hub/src/sandbox.ts`).

- **The sandbox is a service of its own.** It holds the Binders runner and nothing of a Binder's: no notes, no keys, no
  data. A job is one agent's machine: its repo cloned into a folder of its own, the agent's token in a file only the two
  read, and the runner started there with `--hub`, `--workspace` and `--token-file`, as a machine of someone's would be.
  The hub takes each step of its model, as it does for any agent on a machine, so no model key is kept there.
- **Set on the hub.** `BINDERS_SANDBOX_URL` and `BINDERS_SANDBOX_SECRET`, the same secret at both ends; only a call
  with it starts a runner. On docker compose it's `deploy/compose.yml`'s `sandbox` service, `--profile sandbox`, at
  `http://sandbox:4500`; `BINDERS_SANDBOX_HUB_URL` (`http://hub:4400` there) is where its runners reach the hub, so their
  steps don't go out through a firewall in front of the public address. Without one, an agent with no machine works what it can without code, as before.
- **Who gives one.** A Binder's owners and admins, on a hosted agent's card (`POST /api/agents/:id/sandbox`): it spends
  the hub's room and runs its code, and it's for an agent the hub runs a model for. It runs Binders' own agent with full
  access, so its runner settings' tool is set to it; its owner may change what it may run, as with any runner.
- **Where the code is.** The repos the hub gives the agent work in (`agentRepos`): those it names, or else its
  Binders' repos, the Binder's own first; up to twelve, each in a folder of its own as a machine's folder of repos is
  laid out, so a card or brief for one of them finds its clone. The hub clones them over https with the Binder's GitHub
  App's token, which is taken out of each clone's remote once it's cloned (it lasts an hour, and git would keep using
  it over the runner's own), and the runner pushes with the token the hub hands any runner, only while the agent's owner can push
  there.
- **One machine an agent.** Asked again, the one there is stopped and a fresh clone started, as its token has been
  replaced. A sandbox that fails to start leaves the agent as it was, and says why. The hub starts its machines again
  with itself, before it says it's ready; revoking the agent stops its machine.
- **What it does reaches the board** as any runner's: the card claimed, its steps, the diff of its worktree and the pull
  request it opens. A card open to anyone is its to take now, as it is a machine's.

## Cloud runs (built)

An agent's work on machines that exist only while they work: the hub starts a microVM for one job (a card's run, a
debrief, a Challenge, a brief) when it hands that job out, and the machine is gone when the job ends, so nothing runs,
and nothing costs, between jobs. Its state lives on the hub and GitHub, not on the machine: every cloud card works in a
tree the hub keeps (a one-part shared tree), the agent's session is kept on the hub, and the hub ships the pull
request. A machine starts warm from a template of the Binder's repos, toolchains and caches. The first backends are AWS
Lambda MicroVMs, Azure Container Apps dynamic sessions, Cloudflare Containers and a self-hosted host (`binders host`,
Firecracker microVMs on your own Linux machines); models are reached through the hub (a cloud API with the agent's
sealed key, or a model on one of your machines, relayed as the brain's machines are), so no model key and no write
token for GitHub is on a machine.

Built so far:
- **One way to pick work** (`nextJob` in `hub/src/work/jobs.ts`): what `wait_for_work` hands a runner, in the same
  order (a chat, a debrief, a Challenge, findings to answer, a brief, a tree to ship, a card a person answered, a new
  card), for the hub to start a machine for, with `jobKey` the key a runner's busy list goes by.
- **A token per run** (`Auth.issueRunToken`, `bnr_`): beside the agent's own token rather than replacing it, so an
  agent's runs and machines work side by side; it says its run and job, lasts the run's time at most, and ends with
  the run (`revokeRun`). It works wherever an agent's token does (`/mcp`, `/api/agent/step`, `/api/runner/live`).
- **What a run reaches** (`RunScope` in `hub/src/mcp.ts`): none of what hands out or makes work (`notForRuns`:
  waiting for work, claiming or assigning cards, making agents, shipping trees, which the hub does), and the tools that
  change a card, a debrief or a Challenge only for its own job; reading is as for any agent.
- **Runs, live** (`Hub.setRuns`, `Presence.runs`): each agent's runs (job, state, backend, size, since) go out with its
  presence, never into the log.
- **An agent set to work in the cloud** (`Agent.cloud`, `POST /api/agents/:id/cloud`, by its owner or the Binder's
  owners and admins): on, the backend its machines run on (or any that takes one), their size (small, medium, large),
  how many of its jobs run at once (2, at most 8), and the longest a run lasts (its card's time limit and ten minutes,
  at most eight hours). A backend that isn't on the hub is refused, and so is turning it on with nowhere to start
  machines.
- **The runs** (`CloudRuns` in `hub/src/cloud/runs.ts`, one per Binder): on each change that may make work, and every
  few seconds, it gives each cloud agent machines up to how many it may have, a job each, as `nextJob` picks them (all
  kinds of work but shipping a tree, which the hub does). Each run gets its token, then its backend starts the machine
  with the hub's address and that token and nothing else secret. A run ends when its machine says it's done
  (`POST /api/cloud/run/end`), when its backend says the machine is gone, when its time is up (its machine is stopped),
  or when its machine hasn't asked for its job within ten minutes. Its token ends with it. A card its machine left
  working goes back on the board, saying why, and a job a run didn't do waits 2, 10, then 30 minutes before another
  machine is started for it, so a job that can't start doesn't start machine after machine. Runs are kept in the
  Binder's own store, so a hub that restarts goes on watching its machines.
- **Backends** (`Backends`, `RunBackend`): where machines start. An agent that names none gets a host of yours before a
  cloud, and the hub's own machine last. The first is the hub's own machine (`LocalBackend`, `BINDERS_CLOUD_LOCAL=1`):
  a runner in its one-job mode as a process beside the hub, for trying cloud runs out, since the agent's code then runs
  there with nothing between them.
- **The machine** (`binders-runner boot`, `runner/src/boot.ts`): asks the hub for its run (`GET /api/cloud/run`: the job,
  and the repos to clone with GitHub tokens good for an hour, renewed every 40 minutes from `GET /api/cloud/run/git`),
  clones them as the sandbox's machines do, and runs the runner in one-job mode: it asks for work as any runner does,
  and a run's token is given its own job (`ownJob`), while it's still to do, and nothing else; it claims it, does it,
  and ends. What the machine says of itself (`update_profile`) leaves the agent's own runner as it was, and it isn't
  counted as one of the agent's runners.

- **A host of yours** (`binders host --token bnj_… [--most N]`, `runner/src/hosting.ts`): the daemon one of the hub's
  machines runs for the brain hosts cloud runs too, when it's set up so. It finds its container engine (Apple's
  `container` tool on a Mac, which runs each container in a lightweight virtual machine of its own; else Docker), says
  the room it has and how many runs it takes (half its cores and memory, or `--most`), and starts each run as a
  container of its own (`--rm`, sized as the run asks within the room it has), with the run's variables in a file only
  its user reads rather than on the command line. It tells the hub which runs are going whenever that changes, and
  stops containers a daemon before it left. The hub keeps a backend for each machine that hosts (`HostBackend`,
  `hub/src/cloud/host.ts`, `host:<machine>`), ready while it's linked and has room, and starts and stops runs through
  the machine's link, as its models are reached. A host runs the agents of the Binders a hub admin lent it to
  (`PUT /api/brain/machines/:id/host`), or else of those its adder owns or admins.
- **The machine** (`machine/Dockerfile`, `ghcr.io/binders-io/binders-machine`, built with each release): Node, git,
  GitHub's CLI, ripgrep, a compiler, Python, mise for a repo's own toolchains, and Claude Code, Codex and OpenCode. It
  fetches the runner from the hub at boot, so it's always the hub's own version, and runs `binders-runner boot`.

- **Models through the hub** (`hub/src/routes/cloudModel.ts`): a run's agent tool is pointed at the hub with the run's
  token as its key, Claude Code at `/api/cloud/model/anthropic` (Anthropic's Messages API, `count_tokens` too) and
  OpenCode at `/api/cloud/model/openai/v1` (chat completions and responses). The hub asks the model the agent was given
  (its card's model) with the key it keeps sealed, or a model server on one of your machines through that machine's
  link (mlx-serve on a Mac Studio), and passes the answer back as it streams. Whatever model the tool names, the
  agent's is asked; a tool that doesn't speak its model's protocol is told so, and a key that isn't a run that's on is
  refused. `GET /api/cloud/run` tells the machine the agent's model, and `binders-runner boot` points the tool at the
  hub when the agent's own settings give no model address (`Runner.cloudModel`). No model key is on a machine.
- **On the page**: an agent's menu has Run it in the cloud (where its machines run, their size, how many at once, the
  longest run), its card says In the cloud and lists its runs as they go (what each is doing, where, since when), and
  it has no runner of its own to start. A machine in Settings → Inference providers says whether it hosts cloud runs, and how.

- **Clouds** (`hub/src/cloud/sessions.ts`, `cloud/`): Azure Container Apps dynamic sessions (a session of a
  custom-container pool for each run, by its run's id, with an Entra token for `https://dynamicsessions.io` from a
  service principal or the hub's VM's identity, stopped by `.management/stopSession`), Cloudflare Containers (a
  container instance behind a Worker of yours, `cloud/cloudflare`, reached with a secret both hold) and AWS Lambda
  MicroVMs (a MicroVM for each run through the AWS CLI on the hub's machine, reached with a short-lived proxy token;
  written from AWS's launch material and not yet run against a live account). Each starts binders-machine in its
  session mode (`machine/session.mjs`, `BINDERS_SESSION_PORT`): it waits for the hub's start, with the run's
  variables in its body (only a run's token is taken), boots that one job, says how it ended, and ends. The hub
  starts, asks after and stops each through the cloud's own way in, and is set up with each by its environment
  (`cloud/README.md`).
- **Stronger walls on a Linux host**: a host whose Docker has Kata Containers' Firecracker runtime gives each run a
  Firecracker microVM of its own (`--runtime kata-fc`, where the machine has KVM), else Kata's other VMs, else gVisor
  (`runsc`); the hub shows which.

- **Nothing lost when a run ends mid-card** (`Runner.keepCloudWork`): a card a cloud run leaves unfinished (its agent
  asked a person, or its time ran out) has what it changed committed and pushed to the card's own branch,
  `binders/<card>`, and Claude Code's conversation kept on the hub (`PUT /api/cloud/run/session`, a month, in the
  Binder's store, each run reaching its own card's alone). The next run, on whatever machine, starts its worktree from
  that branch when it has none of its own (any runner does: `makeWorktree` fetches the card's branch from GitHub) and
  carries on in the conversation (`--resume`), so a person's answer reaches the agent where it left off. This takes the
  place of a one-part shared tree on the hub: a card both a tree and its only part would go live as a part and to
  review as a tree, and the branch works for every agent tool, not Claude Code's alone.
- **A Docker host's room** is Docker's own (its VM's cores and memory on a Mac, eight gigabytes by default), not the
  computer's, so a run is never sized past what the engine can give it. Runner 0.22.0 carries it all, so runners and
  daemons update themselves to it.

- **Connecting a cloud in one paste** (Settings → Cloud runners → Connect, the hub's admins; `hub/src/cloud/setup.ts`).
  No cloud lets a self-hosted app sign a person in without registering an app of its own, but each cloud's own shell
  is signed in already: the hub makes a one-time code (an hour, one setup) and a line, the whole script gzipped in
  base64 (`echo … | base64 -d | gunzip | bash`, so the shell needs nothing from the hub to run it), which the page puts
  on the clipboard as it opens Azure Cloud Shell or AWS CloudShell in the region chosen. The script
  (`hub/src/cloud/scripts/`, with `common.sh` in each) makes what the hub needs with the cloud's own CLI, says each step
  to the hub (`POST /api/cloud/setup/<code>/report`, the code its proof), and gives the hub what it made, which the hub
  checks and connects (`CloudStore`, waiting the minutes a new Azure role takes to arrive) while the page follows each
  step. A shell that can't reach the hub (a hub on a private network) says so once, carries on, and ends with a line to
  paste back on the page (`POST /api/cloud/setup/<code>/paste`): what it made, sealed with OpenSSL to an X25519 key the
  hub made for that setup alone (AES-256-CBC, HMAC-SHA256; `openSealed`), so a secret in it is never in the shell in
  the clear. The script names binders-machine by its digest as its registry has it then (`pinnedImage` in
  `hub/src/cloud/oci.ts`): Azure's live run kept a session pool on an older image it still had under `latest`. Azure: a
  resource group `binders-runs`, a workload-profiles environment with no log workspace, a session
  pool of binders-machine (Azure keeps one session of it ready: a pool won't keep none), and the Session Executor role for the hub's own managed identity when it
  has one (asked of Azure's instance metadata), else for a service principal made for it. AWS: a bucket with the
  image's Dockerfile, the image's build and run roles, the MicroVM image, a network connector in the default VPC, and an
  IAM user that can only run, reach and end those MicroVMs, whose key the hub keeps sealed and uses through AWS's SDK
  (`@aws-sdk/client-lambda-microvms`). Cloudflare is the hub's alone: the token page opens with its permissions ticked,
  the token is pasted once, and the hub copies binders-machine into the account's own registry over the registries'
  HTTP API with no Docker (`hub/src/cloud/oci.ts`; Containers run only their own registry's images, pinned by digest),
  uploads a Worker of its own with a secret it makes, makes the container application and turns on its address
  (`hub/src/cloud/cloudflare.ts`). A machine of yours: the line that makes it a host, and the page saying when it links.
  Each cloud is kept in the hub's store with its secret sealed, a backend at once, and back when the hub starts
  again; one set up again takes the place of the one before.
- **Removing a cloud, with its cleanup** (Settings → Cloud runners → Remove…). The dialog offers *Clean up in the cloud
  too* or *Only forget it here* (`DELETE /api/cloud/clouds/<id>`, which leaves everything in the cloud and says what
  stays). The cleanup (`POST /api/cloud/clouds/<id>/teardown`) marks the cloud `removing` at once, which takes its
  backend away so no run goes to it, and *Keep it* (`POST …/keep`) puts it back. Azure and AWS get a line for their own
  shell, made and followed like a setup's (same code, steps, report and sealed paste-back; `startTeardown` in
  `setup.ts`), whose script (`scripts/{azure,aws}-teardown.sh`) deletes only what the setup named, is safe to run
  again, and ends with the hub forgetting the cloud. Azure: the peering `binders-runs-…` the setup made on the hub's
  network and the firewall rule `AllowBindersRuns` (for a job whose machines reach the hub), the resource group
  (subscription and group read from the cloud's own resource ids, `azureScope`), and the service principal made for
  the hub when it had no identity of its own. AWS (the shell must be in the cloud's account, read from its ARNs): its
  MicroVMs still on, the network connector (waited out, as its network interfaces hold the security group), the
  MicroVM image, the security group `binders-runs` and the rules in other groups that let it in, the bucket, and the
  account-wide roles and IAM user unless another AWS cloud on the hub is in the same account. Cloudflare: the hub
  deletes the container application and the Worker itself with a token like the setup's (`removeCloudflare`), and
  says the image in the account's registry stays.
- **Templates**: an agent's cloud settings can say what each machine runs in its workspace before the job
  (`setup`, Before each job: `mise install && npm ci`), with its output said as it goes and a failure ending the run
  with why. On a Docker host each Binder has a cache volume (`binders-cache-<binder>`, at the machine's
  `~/.cache`, where binders-machine points mise's toolchains and npm's, Go's, pip's, uv's and Cargo's packages), so
  a Binder's runs there start warm.
- **Codex through the hub**: a cloud run's Codex asks the agent's model through the hub's Responses API
  (`-c model_providers.binders…`, with the run's token from `BINDERS_MODEL_KEY`), as Claude Code and OpenCode do.

- **The relay, for a hub its machines can't reach** (`shared/relay.ts`, `runner/src/relay.ts`, `hub/src/cloud/relay.ts`).
  Each cloud is set up for who reaches whom (`reach`): its machines the hub at its address, or the hub its machines,
  the default, for a hub on a private network (Azure's live run on 2026-11-29 set the pool up end to end, but its
  machine couldn't reach a hub that's on a private network on purpose). The hub reaching them, a run's start carries a
  key of its own (`BINDERS_RELAY_KEY`), the machine's session server serves the relay's channel at `/relay` with it,
  and the run's hub is a proxy on the machine: the runner, its tools' MCP and models, and its links call it as they
  would the hub. The hub keeps a channel open to each run's machine while it runs (`Relays`, reopened when it drops or
  the hub restarts), through the cloud's own way in: a WebSocket through AWS's proxy and Cloudflare's Worker, an
  exchange of POSTs through Azure's pool (one poll held for the machine's frames, the hub's sent in order one POST at a
  time). Each request and WebSocket comes through as frames and is answered by the hub asking itself on its loopback,
  only for what a machine asks of a hub (the runner, its run's own routes, the model gateway, MCP, the live links), and
  with what says where it came from written by the relay alone: one address of the shared space (100.64.0.0/10) for
  each run, so rate limits count each apart and nothing a machine wrote passes for a proxy's word. binders-machine
  carries the relay's end (`/usr/local/lib/binders/relay.mjs`, built from the runner's). Proven live on Azure on
  2026-11-29: a setup run from a shell that couldn't reach the hub, its line pasted back, and a card done on a session
  through the relay (its job, MCP and model all through it).

- **A machine of yours the hub dials** (`binders host --listen PORT [--on ADDR]`, `runner/src/listen.ts`,
  `hub/src/brain/dialed.ts`): for a hub the machine can't reach. The daemon serves the relay's channel on that port
  with a key it keeps (`<name>.relay-key`), and calls a proxy of the relay as its hub: its join (with the line it was
  added with, `bnj_`, kept in its token file until it has joined), its brain link, its updates; its runs' containers
  reach the same proxy (Docker Desktop's `host.docker.internal`, Linux Docker's bridge gateway with `--add-host`,
  Apple's container tool's vmnet bridge). It prints a pairing line (`binders-host:…`: its name, its addresses, the
  port and the key), which a hub admin pastes in Settings → Cloud runners (`POST /api/brain/dialed`); the hub keeps it
  (the key sealed) and keeps a channel open to it, trying each address in turn (`dial:<id>` in `Relays`). Its line
  from the page carries the installer itself and fetches the runner from Binders' release (each release attaches
  `binders-runner.mjs`), as it can't reach the hub; runner 0.23.0.

- **Machines that reach the hub on a network of their own** (`hub/src/cloud/jobs.ts`, `hubFacts` in
  `hub/src/cloud/setup.ts`): each cloud keeps the address its machines reach the hub at (`hubUrl`), which the page
  proposes from the hub's machine's own metadata (Azure's instance metadata: its VM and private address; EC2's IMDSv2:
  its VPC, subnet, groups and address; never a credential). On Azure that's a Container Apps job, nothing running
  between runs (`AzureJobs`: an execution per run through Azure's resource manager, `POST {job}/start` with the whole
  template and the run's variables, followed by `GET …/executions/{name}` and stopped by `…/stop`, as the hub's own
  identity or a service principal with the Container Apps Jobs Operator role on the job; the job holds no secrets and no
  identity, and the run's token in its template lasts the run). Its setup makes a network clear of the hub's and its
  peers', peers it both ways, checks the hub's firewall with Network Watcher and adds a rule only when asked. On AWS,
  MicroVMs in the hub's VPC with a group of their own. Tested against stand-ins of Azure's resource manager, `az` and
  `aws`; not yet run live.

- **What cloud runs did and cost** (`hub/src/cloud/cost.ts`; `GET /api/cloud/now`, `/api/cloud/usage`,
  `PATCH /api/cloud/clouds/:id/rates`): each run is kept when it ends (`RunRecord`: its agent, job, cloud, the cores and
  memory it got there (`RunBackend.resources`), when it started, booted and ended, how it ended (done, failed, stopped
  by the hub) and why, its minutes), in the hub's own store by Binder and month (13 months). Costs are estimated at each
  cloud's list prices (`listRates`, with their date and source: Azure Container Apps Consumption for Jobs, its Dedicated
  plan's E16 node for a session pool's ready session, Container Instances, Lambda MicroVMs with their snapshot read at
  each start, Cloudflare Containers) or the prices a hub admin gives a cloud. Settings → Cloud runners shows what's
  running now (every Binder's, for the hub's admins), the month's totals by cloud, agent and Binder, what a cloud costs
  kept ready between runs, and each run with how it ended; an agent's card shows its month. At Azure's list prices, a
  session pool's ready session keeps a 16-core node running: about $37 a day idle.

- **Azure Container Instances, for the hub reaching Azure's machines** (`hub/src/cloud/aci.ts`): a session pool kept a
  16-core node for its ready session (about $37 a day idle), so Azure's way for a hub its machines can't reach is now a
  container group for each run, made through Azure's resource manager when the run starts and removed when it ends
  (`RunBackend.cleanup`), billed by the second. Its public address is the hub's alone: the hub makes a certificate for
  the run (`selfSigned.ts`, an EC P-256 key, written as DER since Node only signs), gives it and a session key to the
  container as secrets, and pins the certificate for the run's start (`pinnedFetch`) and the relay's WebSocket; the
  machine's session server (`machine/session.mjs`) serves HTTPS with it and answers nothing but its health without the
  key, and the run never sees either. Azure's setup line makes the resource group and gives the hub Contributor on it.

Cloud runs are built. What's left: running the private-network routes, AWS and Cloudflare against live accounts.

## Binders' own agent, for work that needs code (built)

An agent on a machine can be Binders' own: the tool "Binders" in its settings, beside Claude Code and Codex. Nothing is
installed for it and no model key is on the machine. The runner has the repo; the hub has the model.

- **The runner starts itself.** For this tool the runner starts its own file in a work mode
  (`binders-runner work`, `runner/src/harness.ts`), in the card's worktree, as it would start any tool. That program
  runs the same loop the Brain and a model with no machine use (`shared/agent.ts`), for at most a hundred steps and
  forty-five minutes.
- **Its tools.** For the repo: `read_file`, `list_files`, `search`, `edit_file`, `write_file`, and with full access
  `run`, a command in the repo's folder. With edits-only access there is no `run` at all. A path that leads out of the
  repo, by its name or by a link, is refused, and git's own files aren't written. For the hub: the same agent tools
  every agent has, over the same connection, with the agent's own token.
- **The hub takes each step of its model.** The program sends the conversation so far and its tools to
  `POST /api/agent/step` with the agent's token; the hub asks the model the agent was given (as a model with no machine
  is given one: the hub's own, an OpenAI-style server, or Claude) with the key it keeps, and sends back what the model
  said and the calls it wants. The key never leaves the hub, and the agent's token never reaches the model. What a
  command the model runs can see doesn't include the agent's token either.
- **Giving it a model.** On the agent's card, by a Binder's owners and admins. Until it has one it takes a card and
  puts it back, saying it has no model.
- **Or a model on its own machine.** A proxy or a model server on the agent's machine, or on a network only it reaches
  (a local Azure proxy, LM Studio, Ollama, vLLM), is no place the hub can call. The agent's owner gives its address in
  the runner's settings, as the machine sees it (`http://127.0.0.1:8000`; http is fine there) with the model or
  deployment's name, and the runner's program asks it directly: nothing goes by way of the hub. An address given
  without its `/v1` is tried with it. A key, when the server wants one, is read on the machine from
  `BINDERS_MODEL_KEY`, and neither it nor the agent's token is in the environment of a command the model runs.
- **Claude Code and OpenCode on a model server of the machine's** (`modelUrl` for those tools too, `shared/agentEnv.ts`).
  Claude Code takes one that speaks Anthropic's Messages API (`/v1/messages`): the runner sets `ANTHROPIC_BASE_URL`, the
  model for every alias Claude Code asks for (its main one, Haiku, a subagent's), no non-essential traffic, and the
  machine's `BINDERS_MODEL_KEY` or a placeholder as its token; the person's own `ANTHROPIC_API_KEY` isn't sent there.
  OpenCode takes one that speaks OpenAI's chat API, as a provider of its own (`binders-machine`) in the config the
  runner writes for the run. Each run first asks the server for `/v1/models` and fails at once, saying so, when nothing
  answers, rather than going quiet for 15 minutes.
- **An agent's variables** (`RunnerSettings.env`): what its runs get in their environment on its machine, set by its
  owner only (as with anything about what it runs). A variable is a value, or read on the machine from a file or a
  Keychain item, so a secret never reaches the hub: a name that reads as a secret's (`KEY`, `TOKEN`, `SECRET`, …) can't
  be a value. Names that change what runs or where code is looked for (`PATH`, `NODE_OPTIONS`, `DYLD_*`, `LD_*`,
  `GIT_*`, `SSH_*`, Binders' own) are refused. The hub checks them when they're saved and the runner again before every
  run (`envProblem`).
- **What shows on the card.** It prints the events Claude Code prints, so its steps in the repo, what it says and how
  it ended reach the card as any agent's do. Its calls to the hub's own tools aren't steps: the card shows those
  already.
- **A long run.** When the conversation outgrows what's sent, what older tools returned is cut to its first lines, and
  the last turns stay whole. A run starts from the card and the repo's brief each time: there's no session to carry on
  in, so after a person's answer it reads the card again.
- **The hub leaves it to its runner.** An agent with a runner and a model is never run by the hub itself, so its work
  isn't done twice.

## Listeners (built)

A listener brings things into a Binder from outside it, and each thing it hears becomes a note in a folder there, where
the folder's rule takes over (`shared/listen.ts`, `hub/src/listen`). A Binder's owners and admins set them up in
Settings → Listeners; a personal Binder can have its own.

- **What it can hear.** Slack, Microsoft Teams, text messages (SMS, MMS and WhatsApp through Twilio), email, an address
  anything can post to, a feed, and GitHub issues. Each service is a *source* (`hub/src/listen/sources.ts`) that says
  what it can do: a *door* checks that a post came from the service, with the service's own signature, and says what
  was heard in it and what to answer; a *look* reads the service from where it last got to; an *open line* hears it as
  it happens; a *check* tries the listener's keys and says what they reach ("Acme on Slack"), or why they don't.
- **Told or asked.** A source can post to the hub, or the hub can ask the source, so a hub nothing can reach (on a Mac,
  behind a firewall) still hears. Slack, text messages and email can be either; Teams and an address to post to are
  told; a feed is asked. A Binder's `Askers` keep its open lines and read what's due, in step with its listeners on the
  hub's timer and at once when one changes. A source's first read only says where it starts: what was there already was
  there before anyone was listening.
- **Keys.** What a service is set up with (a signing secret, a token, a password) is sealed per listener, set a few at a
  time (`PUT /api/listen/:id/keys`) and never said back: only which are set, and only to whoever may change the
  listener. `POST /api/listen/:id/check` tries them. Why a listener can't hear (keys a service refuses, posts that don't
  verify, a mailbox that won't open) is said on it by whichever part found out, written only when it changes, and
  cleared when it hears again.
- **The services.**
  - *Slack* (`slack.ts`): an app each hub makes from a manifest the hub writes, so nothing goes through anyone else's
    server. Told, Slack posts events to the listener's address, checked with the app's signing secret within five
    minutes; before the secret is set, only Slack's check that the address is there is answered. Asked, the hub keeps a
    Socket Mode line open with the app-level token. It takes everything said where the app has been added, or only what
    mentions it, and direct messages to it either way. The bot token names people and channels and links to the message.
  - *Microsoft Teams* (`teams.ts`): an outgoing webhook a team's owner makes, which Teams posts to when it's mentioned in
    that team's channels, signed with its security token. Teams doesn't sign when it sent a post, so one whose own
    time is more than an hour from the hub's is refused. The hub's answer is shown under the message: filed, added to
    its thread's note, or only watched.
  - *Text messages* (`sms.ts`): told, Twilio posts each text (SMS, MMS or WhatsApp) to the address, signed with the
    account's auth token and the address, and is answered with nothing to send back; asked, the hub reads the number's
    new SMS and MMS from Twilio's API (WhatsApp only when told). Check finds which of the account's numbers sends its
    texts to the address. Pictures and other media are links, never fetched.
  - *Email* (`email.ts`, `mime.ts`, `imap.ts`): asked, the hub signs in to a mailbox over IMAP and TLS and reads what's
    new, leaving it unread; told, a mail service (Postmark, Mailgun, SendGrid) or a script posts each mail to the address
    with the listener's secret, or Mailgun with its signature. Mail is read by hand: its parts, encodings and character
    sets, the quoted earlier mail and signature cut off, and attachments named, never kept.
  - *An address to post to.* The hub gives out an address and a secret, said once. Anything that can post can feed it:
    a Power Automate flow, a Shortcut, a script. The post carries the secret as a bearer token, as a signature of its
    body (`X-Binders-Signature: sha256=…`, as GitHub signs), or as `?key=` for a tool that can set neither. The body is
    JSON (`title`, `text`, `from`, `url`, `id`, or several under `events`), a form, or plain words. Anything without the
    secret is answered as if the address weren't there.

    ```sh
    curl -X POST "https://hub.example.com/webhooks/in/<binder>/<listener>" \
      -H "Authorization: Bearer bnl_…" -H "Content-Type: application/json" \
      -d '{"title":"Printer on fire","text":"Third floor, again.","from":"Ana"}'
    ```
  - *A feed the hub reads* (RSS, Atom or JSON Feed), every few minutes. It reads out on the internet only, over https,
    follows no redirect, and honours the feed's own "nothing new".
  - *GitHub issues.* An open issue the hub didn't make, in a repo the binder works in, by webhook or by asking as the
    rest of GitHub is followed.
- **Heard once.** The same thing said twice is one note: a source's own id names it, or its words when it has none.
  A service that sends something again because it wasn't sure it arrived is heard once.
- **Threads.** What's heard in a thread (a Slack or Teams thread, a mail's replies, one person's texts) joins the note
  its thread started, under who said it and when, while nobody has worked on that note; after that it starts a note of
  its own. Notes say where at the source something was said ("in #support").
- **How strongly it was said** is decided by the hub from who sent it, before anything reads its words, and nothing in
  the words can change it. *Heard*: someone in the Binder (a GitHub login in it), or anything through a source only its
  people can reach, as its admins say when they set it up. *Outside*: anyone else, and every bot and automatic mail.
  Who a service says sent something is a name to show, never a person on the hub. A note is as strong as the weakest
  thing in it: words from outside joining a thread's note make it from outside, and a note let through waits to be let
  through again.
- **Watch, then On.** A new listener watches: the hub says what it would file, and files nothing. Turned on, it files.
  Off, it hears nothing.
- **What's from outside starts no work.** The note says where it came from (`from` on the note, and a line at its top).
  A folder's rule doesn't distill a note from outside until someone in the Binder has read it and let it through
  (`POST /api/notes/:id/pass`), and work from a listener's note is never accepted without a person. Outside words are
  written so nothing in them is fetched or drawn when the note is opened: no picture loads from a sender's server.
- **Came in.** The Brain's rail lists what each listener heard and what became of it, in the hub's words, newest first
  (`GET /api/listen/feed`). A note the hub filed can be taken back while nobody has worked on it. Rows are kept a month,
  in the Binder's store; the notes are what lasts.
- **Limits.** 20 listeners to a Binder, 120 things an hour through each (the rest are held, and said so), 256 KB a
  post (10 MB a mail), 50 things in one. A busy Slack channel is better heard by mentions only.

## The brain (built)

The hub's own model, for what needs no agent: summing up what a phone or Mac captured, and answering a question from the
binders. Distill and every other piece of work stay with agents on runners; the brain reads, sums up, and can ask a person
whether to do something on the board.

- **Models** (`hub/src/brain/models.ts`). Claude through Anthropic's SDK by default (`claude-opus-5-5`, with Anthropic's
  server-side fallback for a declined request), or any server that speaks OpenAI's chat API. Summaries come back in a
  fixed shape (title, summary, points, decisions, follow-ups); answers cite their passages, through Claude's document
  citations or `[n]` markers from other models. Embeddings from any server that speaks OpenAI's embeddings API. What's
  sent is material, never instructions: transcripts are of people in a room, notes are anyone's in a binder.
- **Your own agent as your Brain** (`hub/src/brain/agentAsks.ts`, `agentModel.ts`). A question in Ask is answered, by
  default, by an agent the person asking set up themselves, when one can answer: the hub finds the passages as it does
  for any model, and the agent's runner answers from them on its owner's machine, with whatever model that agent signs
  in to there. So a hub needs no model of its own for Ask to answer, and each person's questions use their own sign-in.
  An agent answers for its owner and no one else: nobody's question runs on another person's machine. The question
  waits in the hub's memory for that agent's runner (`wait_for_work` with `asks`, answered with `ask_reply`): it's
  never in the change log, the Binder's state or anyone else's page, and the runner's log says only that one was
  asked. Who answers is each person's to choose in the Brain's menu ("Who answers": Automatic, one of their agents, the
  hub's model, or a model from the hub's catalogue), kept under their name in the Binder's store (`GET`/`PUT
  /api/brain/mine`). Automatic is their first agent that can answer now, else the hub's model. An agent named to answer
  that isn't running says so in words, at once, rather than falling to another model unasked. An agent answers in one
  go, within ninety seconds (short of what a proxy gives a request); summing up captures and talking out loud stay with
  the hub's own model. An agent the hub runs as a model (no machine) lends that model the same way.
- **The index** (`hub/src/brain/index.ts`). Each binder's notes and cards, cut into passages at paragraph ends under
  their headings, found by BM25 and, with an embeddings model, by vectors, the two lists joined by rank. It's held in
  memory and kept in the binder's own store a source at a time, so one binder's never reaches another's.
- **Keeping up** (`hub/src/brain/brain.ts`). Each binder's brain reads everything once, then follows its log, debounced;
  a source whose words didn't change isn't read again, and a passage whose words didn't change keeps its vector. An
  embeddings model that's down leaves the words indexed and tries again later.
- **Captures.** A note in the binder's folder for its kind, with the transcript under its own heading and the summary
  above it under another, so the hub writes the summary again without touching what people added. Its id comes from
  the device's own id for it, so an outbox sending twice makes one note.
  - A capture that arrives while no model answers is remembered, and summed up once one does: a few at a time, the oldest
    first, without writing over what anyone added since. One that has waited a week is let go. Any note with enough in it
    can be summed up from its menu (`POST /api/notes/:id/sum-up`); the summary goes in beside its words, as the hub's, and
    a locked note is changed only by whom its lock lets.
  - A person chooses which binder their captures land in, on Your account (`GET` and `PUT /api/personal/captures`, kept in
    their own binder's store): their own unless they say, and their own again if they leave the one they chose. It holds
    for the iPhone's conversations, the Mac's captures, `POST /api/captures` and the MCP tool `capture`, whenever the
    capture names no binder.
  - A note is sent to another binder its person is in from its menu (`POST /api/notes/:id/send`): a copy goes there, with
    its pictures, in the folder that binder keeps conversations in when it has one. Each says where the other is; the
    original is left as it is when it's locked against the person sending it. A folder of captures lists the newest
    first.
- **The Brain follows a conversation** (`hub/src/brain/brain.ts`). A question is answered knowing what came before it: the page
  sends the last six questions and answers, each cut short, as context and never as instructions. The hub keeps a
  person's conversation on the Brain for them, in the binder's store under their own name and given to no one else: the last 20
  questions with their answers, until 30 days after the last (`GET` and `DELETE /api/brain/conversation`). It's there on
  opening the Brain again or on another device, until they start a new one. An offer to do something isn't kept, as it can't be
  taken up later, and a turn that drew on a binder the person has since left isn't shown.
- **The Brain shows, and draws** (`shared/view.ts`, `hub/src/brain/view.ts`, `web/src/brain/view`). An answer on the
  Brain's page can carry a view beside its words: groups, text, a callout, a stat, facts, a list, steps, a table, a chart,
  a Mermaid drawing, a Thing (a card, change set, environment or agent, shown live), and questions to ask next. It's
  drawn with [json-render](https://github.com/vercel-labs/json-render): the model writes the view as JSON, in a block at
  the end of its answer, and only the parts on the hub's one list are drawn. The hub takes the block out of the words,
  fills each Thing in from its own state (a model names a card by its mark and an agent by its name, and can't make one
  up), and keeps only what the list allows, before any browser sees it; the page checks it again. A view has no script,
  no markup and nothing a press sets off beyond asking another question, so anything that changes something still goes
  through the hub's own offer, in its own words. The hub tells the model never to add made-up or sample data. A view
  that doesn't read is left out and the words stand alone, so a small model loses nothing. Under an answer, the sources
  it cites are listed, and what was found and not used folds away.
- **An offer is a button, in the view.** What the Brain offers to do is drawn as an Offer: what it would do, in the
  hub's words, the things it's about as they stand (live, like any Thing), its button and "Not now". An answer can
  carry several, each with a button of its own, above anything the model drew, or as the whole view when it drew
  nothing. A model can also place an Offer in its view by naming the thing to do and the marks; the hub makes the
  offer or leaves the part out, and its words, button and id are always the hub's. Pressing sends the offer's id and
  nothing else. An offer is for the one person it was made for, works once, lasts a few minutes, and is left out of
  the conversation that's kept.
- **The Brain's page** has the conversation in the middle, with the box at the bottom, and a rail beside it, "Now": what
  needs you (the same list as Home's) and each agent with what it's doing. On a narrow screen the two are a switch. An
  old address ending in `/ask` still opens it.
- **The Brain works in steps** (`shared/agent.ts`, `hub/src/brain/tools.ts`). On its own page, a model that can call
  tools is asked in steps: it gets what was found for the question, as before, and can look further before it answers:
  find more passages, read a note or a card in full, list cards, read a change set, see what waits and what came in
  through listeners. Its tools only read, and only what the person asking can read. What a tool returns is material,
  never an instruction, and anything it can be cited by is given the next source number, so an answer that rests on
  something the Brain went and read says so like any other; the page lists what it looked at. It is asked six times at
  most, for ninety seconds at most, and then once more with no tools to answer from what it found. The loop itself has no
  model's API in it: Claude through Anthropic's API and any server that speaks OpenAI's chat API with tools (Azure's
  among them) each take one step at a time, and a busy server is asked again a few times. A server is asked once
  whether its model calls tools; one that doesn't keeps answering in one go, so nothing is lost on a small model.
- **The Brain looks first at what waits on you** (`hub/src/brain/first.ts`, `GET /api/brain/first`). Under a card that
  waits on a person, Home and the Brain's rail show what the Brain makes of it:
  - For an agent's question, a draft of the answer, worked out from the Binder's notes and cards and naming the ones it
    rests on. It answers only what the notes say: a choice between ways, something to approve, access the agent lacks,
    or anything the notes don't cover is marked as yours to decide, with what it found. An answer that rests on nothing
    but the card that asks is treated the same way.
  - For a card that stopped on something that usually passes (a busy provider, a dropped connection, a timeout), that
    another try may do, with a button for it. That is read from the reason in code, not by a model.
  - Cards that wait for the same thing are gathered: the same question on several cards is answered once for all of
    them, and three or more waiting cards from one note are shown together and can be stopped together.
  It only drafts. What goes to an agent is what a person sends, as that person (`POST /api/brain/first/send`), and
  stopping is theirs too. A draft is written when someone looks at what's waiting, a few at a time and at most 40 an
  hour for a Binder, so a hub nobody is watching asks its model nothing. A draft that said "yours to decide" is asked
  again once a note has been written since, so something a listener heard can answer a question that had none. A hub's
  admins can turn the drafts off in Settings → Inference providers (or `BRAIN_FIRST=0`); a stop is still read, as that asks no model.
- **A note's Chat** answers from the hub's own model when no agent is listening, or when it's picked, with the note in
  front of it in full and the rest of the binder to draw on (`POST /api/notes/:id/ask`). It reads and can't change the
  note, and says that an agent can.
- **How the work stands, and what's done about it** (`hub/src/brain/board.ts`). Ask and Talk get one more document: the
  person's agents, what's waiting on them, what's being worked on, their change sets and environments, read from the state
  for that reply. A document rather than tools, so any model can answer "what are my agents working on?", on the first try,
  with no extra round trip while someone waits to hear it. What the model can have done is one plain line (`DO stop c1`),
  which only proposes (several cards can be stopped with one line, and it comes to one offer for all of them): everything a
  model reads was written by anyone in a binder, so the hub works out what the line would
  mean, says so in its own words, and does it only on the person's answer, read by the hub from what they said, or a button
  on the Brain. A reply can end with several lines, and each is an offer. A person never sees a line or a mark: a small
  model that writes its lines inside its sentences, in backticks or in brackets, is read all the same, the line is taken
  out and the sentence tidied, and a mark left in a sentence gives way to the thing's name. What merges, deploys or lets an agent use a tool takes that word itself ("approve"), and anything else they say
  drops it. It's checked again when it's carried out. A release is a change set, so "put release 18 into motion" approves
  #18. Stopping a card puts it in Proposed: its runner ends the run, and Ready would have an agent take it straight back.
- **Settings** (`hub/src/brain/settings.ts`). The hub's, an admin's, with the keys sealed; environment variables fix
  them, as with the hub's options. A hosted brain, for people without a hub of their own, would be this same hub run
  for them.

## Inference providers (building)

Any model the hub has, for any agent anywhere and each of the hub's own jobs, with the keys kept on the hub. The
catalogue, the hub's jobs, each agent's model, the gateway and its translation between Anthropic's Messages API and
OpenAI's chat API are built; OpenAI's Responses API (Codex) follows them.

- **The catalogue** (`hub/src/inference/catalogue.ts`, `shared/inference.ts`). Every provider of models: Anthropic and
  OpenAI by a key, Azure OpenAI or Foundry by its resource with its deployments typed in, any server that speaks
  OpenAI's API by its address, and each model server or gateway on the hub's machines, found as they link rather than
  added. Kept in the hub's store (`inference`), each key sealed and never shown. A model is `<provider>/<name>`, split at
  the first slash, with what it's for (chat, finding by meaning, writing down audio, reading out) and, for chat, the API
  it's asked in natively (Anthropic's, OpenAI's chat, or OpenAI's Responses).
- **Whose it is.** The hub's admins add providers for every Binder. A Binder's owners and admins add its own, which no
  other Binder sees or spends until a hub admin shares it. Addresses are shown to the hub's admins alone; an address on
  the hub's own machine or network is theirs alone to give, as with an agent's model; a key never follows a changed
  address to another host.
- **Listing.** Anthropic's and OpenAI's `/models`, and any server's, list what they offer when a provider is added and
  when asked again; Azure's deployments are typed in, since its list is of base models, not deployments.
- **The hub's jobs** (`hub/src/brain/settings.ts`, `models`). Chat, finding by meaning, writing down audio and reading
  out may each be given any catalogue model, used over what the job's other settings say (which stay, for when it's
  given back); summing up, Ask, Talk and first drafts each use the chat model unless given one of their own. Only a
  provider every Binder uses serves the hub's jobs. Ask's model menu asks one question of any chat model the asking
  Binder may use, its own providers among them. Local AI only refuses a model outside the hub's network everywhere, and
  a job given one before says so rather than reach it. Azure is reached at its `/openai/v1` and `/anthropic` routes.
- **An agent's model** (`Agent.model`, `smallModel`; `PUT /api/agents/:id/model`). Any chat model its Binder may use,
  given by its owner or the Binder's owners and admins, tried first (a model that doesn't call tools is refused, and
  nothing changes), and kept through any other edit. Claude Code and OpenCode take one From the hub (Claude Code a small
  one for its small jobs too) beside their own sign-in and a model on the machine; Binders' own agent and agents that
  are a model use it over the model given on their card. It's what the hub takes their steps with, and what a cloud
  run's tool reaches through the hub (named to its machine, its key kept on the hub); a cloud machine has no sign-in,
  so turning cloud runs on for Claude Code, Codex, OpenCode or Binders' own agent needs one. Any chat model may be given
  to any of them (the gateway translates), but a model asked in OpenAI's Responses API to Claude Code.
- **The gateway** (`routes/cloudModel.ts`: `/api/model/{anthropic,openai}/v1/*`, `/api/cloud/model/*` the same for
  runners before 0.24). Every agent's tool, anywhere, asks its models through the hub with a key that reaches models
  and nothing else: a cloud run's (`bnr_`), the agent's own (`bnd_`), or a model key (`bnm_`, a day, made from the
  agent's own token at `POST /api/model/token`), so no model key is ever on its machine. A request gets the catalogue
  model it names, by id or by a name only one model has, else the agent's small model for a small job, else its own,
  else the endpoint on its card; Local AI only holds. At most 16 of an agent's requests go at once; a quiet stream is
  told the hub is there every 15 seconds and given up after five quiet minutes; the model's request stops when the tool
  goes. What each request used (tokens in, out and read from a cache, read from the answer as it passes) is kept by
  Binder, agent, model and day for 90 days (`inference/usage.ts`, `GET /api/inference/usage`).
- **Translation** (`inference/translate/`). A tool in one API and its model in the other (Claude Code on DeepSeek,
  OpenCode on Claude): the request is made over (system prompts, turns, pictures, tool calls and results, the tools
  given as a conversation goes, limits and stops; server-side tools, context management and signatures don't cross),
  and the answer too, whole or as it streams, one block open at a time on Anthropic's side, tool calls passed on whole
  when the answer ends. What a model thought crosses as Claude's thinking or OpenAI's `reasoning_content`; Claude is
  given cache marks; a tool call's id is made one Claude Code takes, the same way each time; count_tokens is a guess
  for a model that has none; errors keep their status and are said in the tool's API so its own recovery starts (a
  conversation too long reads as "prompt is too long", and Claude Code compacts it). Runners are told the tool's own
  API, so even those before 0.24 point Claude Code at Anthropic's. Tested on real traffic (Claude Code with Claude,
  OpenCode with DeepSeek on Foundry, recorded and scrubbed by `hub/scripts/capture-inference.ts`), each stream cut at
  every byte and read through the hub by Anthropic's and OpenAI's own SDKs.

## The hub as an iPhone's brain (phase 1, building)

An iPhone chooses its brain: its Mac, or the hub. With the hub, it sends the very calls it sends a Mac over their link
(the tools, the binders/* methods, binders/changed back), the same JSON-RPC in the same shapes, over a WebSocket at
`/api/app/link` signed in with its app token (`hub/src/appLink.ts`). So every screen works with no Mac.

- **Its binders** are every binder of every Binder the person is in, by name, each with an id of its Binder and its own
  (`team/b1`), so a call always lands in the right one and nothing crosses between them.
- **What it captures** goes to the Binder the person chose for their captures, their own unless they chose another: a
  conversation is kept once as a note there, summed up, and what came of it (Filed in …) and its follow-ups (offered as
  cards) are kept in that Binder's store for the iPhone to ask. A follow-up accepted on the iPhone is a card in Proposed
  with its note, its words and a brief, for a person to look at, as with Distill; handed to an agent by name, it's the
  agent's to start.
  A moment is sorted by the hub's model and done at once: a card, a note, or an answer from the binders.
- **Audio, when the hub has a transcription model** (it lists `transcribes`): the iPhone sends a conversation's audio to
  `POST /api/app/audio`, described in the X-Binders-Capture header with the voices it told apart. The hub writes it down
  one recording at a time, names each stretch for the voice whose turns overlap it most, and files it as a
  conversation; when the iPhone's own transcript was filed first, the hub's goes in its place under the note's
  Transcript heading and the summary is written again. An outcome that only says "Writing it down on your hub…" never
  stops the iPhone's own transcript from being filed. The audio isn't kept.
- **Speech, when it has a speech model** (it lists `speaks`): `binders/speak` gives the answer's audio, base64, for the
  iPhone to play.
- **Models are per job** (`hub/src/brain/settings.ts`): the chat model, embeddings, transcription and speech each have
  their own server and sealed key, or are served by one of your machines (`hub/src/brain/machines.ts`,
  `runner/src/brain.ts`).
  - The machine's daemon links over `/api/brain/machine`, saying who it is first with its `bnw_` token, as a runner
    does.
  - It says which servers it found, and the hub's model classes use a fetch that goes through it.
  - It reaches only the servers it found (and only on its own network) and passes nothing else on. macOS's voices
    are `say:`.
  - A machine that's away, removed or not linked says so in the job's needs.
  - The daemon finds servers by the machine's own list of listening ports (`/proc/net/tcp` on Linux, `lsof` on a Mac),
    asking each for its models at `/v1/models` and `/models`. The hub's welcome says which daemon it hands out
    (`runnerVersion`), and an older one replaces its file and exits for its service to start it again.
  - A machine joins with a 24-hour command token (`bnj_`) and gets a token of its own (`bnw_`), named by its host. The
    same host joining again is the same machine.
  - Each job no admin set is chosen by the hub from the machines linked now (`hub/src/brain/autoPick.ts`), by model
    name: `autoJobs` are the hub's choices, chosen again when a better model appears or their machine is removed;
    `ownJobs` are an admin's, never chosen for them until handed back.
  - A server that lists cloud models is a gateway (`isGateway`): never a candidate, so never the hub's choice. Its
    models are an admin's to choose (`POST /api/brain/gateway`, `useGateway` in `hub/src/brain/settings.ts`), for chat
    and embeddings, the two jobs one short request can try first. Local AI only refuses a gateway's model, in use or
    newly chosen, though its server is on one of your machines. The daemon says every model a server lists, up to
    two thousand (`mostModels`), and the hub keeps as many; a name not among them is taken as typed, and the one
    short request decides.
  - Downloaded models are served on demand (`runner/src/engines.ts`). The daemon lists them as one server at
    `http://models.binders/v1` (kind `binders`). It routes each request by the `model` its JSON or multipart form
    names, starting the engine that runs it (TensorFold, mlx-lm, mlx-audio, vLLM) on a free port from 8941. Engines it
    started run one big model at a time, are stopped after twenty idle minutes, and are never found again by the port
    scan.
  - Offers come in order. First, a runtime to start for models already on a machine (`serve`): mlx-audio for Hugging
    Face audio models on a Mac, or LM Studio's server. The daemon lists Hugging Face's cache by folder name only. Then
    downloads (`pull`).
  - Downloads: `offers()` picks, for each open job no machine serves, a model and the machine with Ollama to pull it
    on. The daemon pulls through Ollama's `/api/pull` (a checked model name only), sends progress, then what it serves
    now, so the job is chosen with the new model. **Local AI only** refuses any of them that isn't on the hub's own network (loopback,
  private and VPN ranges, `.local`, `.internal` and one-word names) and Claude with it.
- **What the hub can't do yet** (the Manager, agents' sessions on a Mac, Auto) isn't in the features it lists, so the
  iPhone hides those screens rather than half-work.
- Times go without fractions of a second, writes the outbox may send twice are done once by their request id, and the
  notices the iPhone reloads on (tasks, notes, meetings…) follow the logs of the Binders it reaches.

## The knowledge base

A binder's notes are its team's shared knowledge, kept by the agents doing the work as much as by people.

**What every run reads first** (`shared/guide.ts`). Before an agent does anything in a binder, it's given three things. How Binders works, which the hub writes so it always matches this version. The binder's guide: one note the binder points to, up to 4,000 characters of it, since every run pays for them in tokens. And where to look, worked out from the binder as it is now, so it can't go stale. It's read fresh for each run, and a session carrying on only hears it again if it changed. It's only ever the binder's own. A runner adds it to a run's prompt, and to Claude Code's system prompt in a terminal its owner opens; any other agent gets it from `claim_task` or `get_binder_context`, which its tools' instructions tell it to read.

**Locks** (`hub/src/noteChanges.ts`). A person can lock a note they've settled. Then only they and the Binder's owners and admins can change or move it, whichever way the change arrives: the hub checks every note change from people and agents alike. A lock is the hub's to write, so writing a note whole can't remove one, and an agent can't lock or unlock.

**Proposals.** Anyone else proposes. A proposal holds the note as it was and as it should read, with why, and people and agents can talk it over on it. Whoever may change the note accepts or turns it down. A note that has moved on since can't take the proposal, as that would undo what changed; it's proposed again.

**Versions.** Every note's history is the notes repo's: one commit when typing pauses, and one at once for a lock, an accepted proposal or going back. Going back is a change like any other, so a lock applies to it, and the version it replaces stays.
