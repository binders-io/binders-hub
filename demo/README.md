# The demo hub

A hub to look at: everything in it is invented, and it's gone when it stops. It's what the site's pictures of the Hub
are taken from, so they never come from a real hub.

- `data.ts`: what it holds. Wrenfield is an invented company; its people are the Mac app's demo's. One piece of work runs
  through every screen: the note on annual plans, its cards, change set #11 on staging waiting for production, and change
  set #12 in review with its Challenge and debrief. Delivery is per repo: the api repo has Staging (everything merged)
  and Production (a version behind, with a deploy workflow, so Promote shows between them); the other repos have no
  environments yet. Dates are counted back from when it runs.
- `hub.ts`: starts it. It keeps everything in this process and reads no settings from the environment, so it can't open a
  real hub's Redis, notes or keys. It listens on 127.0.0.1 only, and its GitHub is a port nothing answers on. The screens
  are told GitHub is connected, so they read as a set-up hub's, and nothing you approve or promote reaches a repo:
  Wrenfield has an invented GitHub App on the invented example organization, reaching the 42 repos in `demoRepos` (private
  and public, with topics and a team property), its agents work in most of them, a few more have briefs, and maya has
  connected her GitHub, so Settings → GitHub shows its repos' table as a set-up binder's would. It can't add machines: Add an agent on the Agents page says so, when a machine is chosen.
- `brain.ts`: its Brain. No model: a few answers written down (and, asked anything else, it looks in the notes in steps
  as a model with tools would), put together from the hub's own board, so the Brain's page
  answers and shows each kind of view (rows of agents and cards, a chart, a table, a drawing) with nothing set up. Try
  "What needs me?", "What are my agents working on?", "How many cards are in each stage?", "Draw how the open work fits
  together" and "stop the receipt work".
- Its listeners (Settings → Listeners, and "Came in" on the Brain's rail): two addresses that can be posted to on this
  machine, with a few things already heard, and a feed that is listed and never read, as this hub reaches nothing.
- `shoot.ts`: takes the pictures.

## Set up

```sh
(cd hub && npm install) && (cd web && npm install)
cd demo && npm install && npx playwright install chromium
```

## How fast it is

```sh
npm run hub -- 4481 --big 600     # Wrenfield as a binder used for months: 600 more cards, 120 notes, 16 more agents (big.ts)
npm run perf -- http://127.0.0.1:4481 --runs 3
```

`perf.ts` opens the binder cold, then goes to each screen as a person would, with the CPU slowed 4× (`--cpu`), and says
for each: how long until it stops changing, the main thread's work on the way, its longest task, how many elements it
is, and the share of the CPU it takes sitting there doing nothing (`--idle` ms). Build the web app with `npm run build
--prefix ../web` first, so its files go compressed as a real hub's do.

`--live N` keeps the hub's agents at work, N steps a second between them, as a busy binder's are: for seeing how a
screen keeps up while things change under it (`npm run hub -- 4481 --big 600 --live 6`). Measure screens' speed on a hub
without it: one that never stops changing never settles.

## Look around

```sh
cd demo
npm run build --prefix ../web    # it serves web/dist, as a real hub does
npm run hub                      # on port 4480, or: npm run hub -- 4500
```

Open the address it prints and sign in as `maya`. `startDemoHub(port)` in `hub.ts` does the same from a script, and gives
back the running `hub` for changes to land while a page is open.

## Film the tour

```sh
cd demo
npm run tour -- tour          # writes tour/tour-light.mp4 (ffmpeg on the path)
npm run tour -- tour dark     # tour/tour-dark.mp4
```

Two minutes of the hub at work, with captions, in one take: Home; what to build typed in Spec mode, which opens it as a
spec, and its Why written; Distill proposing the spec's work, and one of them accepted; the Network as Cursor takes that
card from the queue and reports its steps; the board; the card, where the agent asks a question and
is answered; change set #12's debrief and Challenge; Delivery; the Brain answering; ⌘K; and the sidebar folding to a
rail. The agents are driven through the demo hub's own actions, as their runners would. It records the browser's own
screencast, so it needs no video add-on: Playwright's Chromium if it's installed, else the Chrome on this machine. It
refuses to finish, as the pictures do, if the page holds anything real or asks for anything elsewhere.

## Take the pictures

```sh
cd demo
npm run shots -- ../../app/site/assets    # the folder is site/assets in your clone of binders-io/app
```

It builds the web app, starts a fresh demo hub on a free port, and writes these at 2400×1500 as WebP, in light and with
a `-dark` suffix in dark:

| Picture | Screen |
|---|---|
| `hub-flow` | Board: the cards in their columns |
| `hub-card` | A card an agent is working on |
| `hub-change-set` | Change set #12, its pull requests in merge order |
| `hub-challenge` | Change set #12's Challenge |
| `hub-delivery` | Delivery: the api repo's staging and production, with Promote between them, and the runs |

The Hub film's pictures are larger (a 1440×900 window at 2×, so 2880×1800) and of more screens: Home, Board, the note on
Distill, the card and its steps, the blocked card's question, change set #12's debrief, Challenge and functional test plan, Delivery, Agents
and the repo briefs in Settings → GitHub, as `shot-<screen>-light.webp` and `shot-<screen>-dark.webp`:

```sh
npm run shots -- ~/Documents/reelkit/films/hub-flow/assets film
npm run shots -- ~/Documents/reelkit/films/hub-flow/assets film change-set,test-plan   # only these
```

It stops without writing the picture if the page holds anything real (this machine's name and paths, your name and email
from git, the words in `DEMO_NEVER`, anything shaped like a token), or if the page asks for anything that isn't the demo hub.
Look at them anyway: that check reads the page's words, not what a picture of it shows.

## Changing it

`npm test` checks the data holds together and names nothing real, and `npm run typecheck` checks it against the hub's
types. A new screen goes in `shots` in `shoot.ts`. Never point any of this at a real hub.
