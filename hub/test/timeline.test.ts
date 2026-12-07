import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type { HubState } from '../../shared/state.ts'
import { lengthWords, median, onOneRail, timelineOf, type Segment } from '../../shared/timeline.ts'
import type { Card, ChangeSet, Environment, PullRequest } from '../../shared/work.ts'

// The timeline: each card on its way to production as a row of stages, in the lane of where it is now, with forecasts
// from the medians of what came before.

const now = Date.parse('2026-11-28T12:00:00Z')
const iso = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
const card = (id: string, fields: Partial<Card> = {}): Card => ({ id, binderId: 'b1', title: `Card ${id}`, brief: '', doneWhen: '', size: 'M', stage: 'review', createdAt: iso(300), createdBy: 'you', updatedAt: iso(10), waitsFor: [], activity: [], agentId: 'a1', ...fields } as Card)
const pull = (id: string, cardId: string, fields: Partial<PullRequest> = {}): PullRequest => ({ id, repo: 'acme/web', number: Number(id.split('#')[1]), title: id, branch: 'b', url: '', state: 'open', cardId, checks: [], files: [], ...fields } as PullRequest)
const set = (id: string, prIds: string[], fields: Partial<ChangeSet> = {}): ChangeSet => ({ id, binderId: 'b1', number: 1, title: id, summary: '', state: 'review', prIds, noteIds: [], ...fields } as ChangeSet)
const env = (name: string, order: number, fields: Partial<Environment> = {}): Environment => ({ id: `acme/web#${name}`, repo: 'acme/web', name, url: '', version: '', changeSetIds: [], state: 'healthy', deployedAt: '', needsApproval: false, order, by: 'github', ...fields } as Environment)
const state = (fields: Partial<HubState>): HubState => ({ binders: [{ id: 'b1', name: 'Server', repo: 'acme/web' }], cards: [], pulls: [], changeSets: [], environments: [], agents: [{ id: 'a1', name: 'Builder' }], ...fields } as unknown as HubState)
const lane = (t: ReturnType<typeof timelineOf>, id: string) => t.lanes.find((l) => l.id === id)?.rows.map((r) => r.card.id) ?? []

describe('the timeline', () => {
  it('puts each card in the lane of where it is, in the order that matters', () => {
    const t = timelineOf(state({
      cards: [
        card('working', { stage: 'working', activity: [{ at: iso(30), by: 'a1', kind: 'claimed', text: 'Builder took it' }] }),
        card('asking', { stage: 'blocked', needsYou: 'Which region?', activity: [{ at: iso(40), by: 'a1', kind: 'claimed', text: 'took it' }, { at: iso(20), by: 'a1', kind: 'question', text: 'Which region?' }] }),
        card('green'),
        card('ready', { stage: 'ready', agentId: undefined }),
      ],
      pulls: [pull('acme/web#7', 'green', { checks: [{ name: 'test', state: 'passed', startedAt: iso(50), completedAt: iso(40), seconds: 600 }] })],
      changeSets: [set('set-1', ['acme/web#7'], { reviewAt: iso(45) })],
    }), now)
    assert.deepEqual(t.lanes.map((l) => l.id), ['you', 'working', 'ready'])
    assert.deepEqual(lane(t, 'you').sort(), ['asking', 'green'])
    assert.equal(t.chips.waitingOnYou, 2)
    const asking = t.lanes.find((l) => l.id === 'you')!.rows.find((r) => r.card.id === 'asking')!
    assert.deepEqual(asking.segments.map((s) => [s.phase, Boolean(s.open)]), [['working', false], ['asking', true]])
    assert.equal(asking.next, 'answer its question')
    const green = t.lanes.find((l) => l.id === 'you')!.rows.find((r) => r.card.id === 'green')!
    assert.deepEqual(green.segments.map((s) => s.phase), ['checks', 'approval'])
    assert.equal(green.next, 'approve its change set')
  })

  it('draws a card from merge to each environment, with a forecast from past deploys', () => {
    const t = timelineOf(state({
      cards: [card('ship', { stage: 'live', activity: [{ at: iso(30), by: 'hub', kind: 'merged', text: 'Merged with change set #1' }, { at: iso(20), by: 'hub', kind: 'deployed', text: 'On staging in v1.2' }] })],
      pulls: [pull('acme/web#8', 'ship', { state: 'merged' })],
      changeSets: [set('set-1', ['acme/web#8'], { state: 'merged', approvedAt: iso(60), mergedAt: iso(30) })],
      environments: [env('staging', 0, { deploys: [{ version: 'v1.2', at: iso(20), seconds: 600 }] }), env('production', 1, { state: 'deploying', deployingSince: iso(5), deploys: [{ version: 'v1.1', at: iso(600), seconds: 900 }, { version: 'v1.0', at: iso(900), seconds: 1100 }] })],
    }), now)
    assert.deepEqual(lane(t, 'shipping'), ['ship'])
    const row = t.lanes[0].rows[0]
    assert.deepEqual(row.segments.map((s) => `${s.phase}${s.forecast ? ' (forecast)' : s.open ? ' (open)' : ''}`), ['merging', 'deploying', 'deploying (open)', 'deploying (forecast)'])
    // production usually takes 1000 s (median of 900 and 1100) from its start 5 minutes ago: about 12m to go.
    assert.equal(row.liveAt, now - 5 * 60_000 + 1_000_000)
    assert.equal(row.next, `live in ${lengthWords(row.liveAt! - now)}`)
    assert.deepEqual(row.markers.map((m) => m.kind).sort(), ['approved', 'deployed', 'merged'])
    assert.equal(t.chips.nextLive?.title, 'Card ship')
    assert.equal(t.chips.landedToday, 1)
  })

  it('puts a card on staging whose next step is Promote in Waiting on you, not Shipping, and says so', () => {
    const shipped = (fields: Partial<Environment> = {}) => timelineOf(state({
      cards: [card('held', { stage: 'live', activity: [{ at: iso(800), by: 'hub', kind: 'merged', text: 'Merged with change set #1' }, { at: iso(790), by: 'hub', kind: 'deployed', text: 'On staging in v1.2' }] })],
      pulls: [pull('acme/web#9', 'held', { state: 'merged' })],
      changeSets: [set('set-1', ['acme/web#9'], { state: 'merged', approvedAt: iso(820), mergedAt: iso(800) })],
      environments: [
        env('staging', 0, { version: 'v1.2', deploys: [{ version: 'v1.2', at: iso(790), seconds: 600 }] }),
        env('production', 1, { version: 'v1.1', needsApproval: true, deploy: { repo: 'acme/web', workflow: 'deploy.yml', ref: 'main' }, deploys: [{ version: 'v1.1', at: iso(2000), seconds: 900 }], ...fields }),
      ],
    }), now)
    const t = shipped()
    assert.deepEqual(lane(t, 'you'), ['held'])
    assert.deepEqual(lane(t, 'shipping'), [])
    const row = t.lanes.find((l) => l.id === 'you')!.rows[0]
    assert.equal(row.next, 'promote it to production')
    assert.equal(row.liveAt, undefined)
    const last = row.segments.at(-1)!
    assert.deepEqual([last.phase, last.open, last.from], ['approval', true, now - 790 * 60_000])
    assert.equal(t.chips.waitingOnYou, 1)
    assert.equal(t.chips.nextLive, undefined)
    // GitHub holding the deploy for an approval is the same wait, given there.
    const onGitHub = shipped({ needsApproval: false, deploy: undefined, state: 'waiting' })
    assert.equal(onGitHub.lanes.find((l) => l.id === 'you')!.rows[0].next, 'approve it for production on GitHub')
    // A production GitHub deploys on its own is on its way, as before.
    assert.deepEqual(lane(shipped({ needsApproval: false, deploy: undefined }), 'shipping'), ['held'])
  })

  it('takes a card to be on an environment that says its pull request is there, with no line on the card to say so', () => {
    const t = timelineOf(state({
      cards: [card('old', { stage: 'live', activity: [{ at: iso(400), by: 'hub', kind: 'merged', text: 'Merged with change set #1' }] })],
      pulls: [pull('acme/web#10', 'old', { state: 'merged' })],
      changeSets: [set('set-1', ['acme/web#10'], { state: 'merged', approvedAt: iso(420), mergedAt: iso(400) })],
      environments: [
        env('staging', 0, { version: 'v1.3', pullIds: ['acme/web#10'], deployedAt: iso(300), deploys: [{ version: 'v1.3', at: iso(390), pullIds: ['acme/web#10'] }, { version: 'v1.3.1', at: iso(300) }] }),
        env('production', 1, { version: 'v1.2', needsApproval: true, deploy: { repo: 'acme/web', workflow: 'deploy.yml', ref: 'main' } }),
      ],
    }), now)
    const row = t.lanes.find((l) => l.id === 'you')!.rows[0]
    assert.equal(row.next, 'promote it to production')
    assert.deepEqual(row.markers.filter((m) => m.kind === 'deployed').map((m) => m.at), [now - 390 * 60_000])
  })

  it('shows failing checks in red until the next push, in Failing while an agent fixes it and Waiting on you when nobody is', () => {
    const red = { checks: [{ name: 'lint', state: 'failed' as const, startedAt: iso(30), completedAt: iso(25) }] }
    const fixing = timelineOf(state({ cards: [card('c1', { stage: 'working' })], pulls: [pull('acme/web#9', 'c1', red)] }), now)
    assert.deepEqual(lane(fixing, 'failing'), ['c1'])
    assert.ok(fixing.lanes[0].rows[0].segments.some((s) => s.phase === 'failed' && s.open))
    const nobody = timelineOf(state({ cards: [card('c1', { stage: 'review' })], pulls: [pull('acme/web#9', 'c1', red)] }), now)
    assert.deepEqual(lane(nobody, 'you'), ['c1'])
    assert.equal(nobody.lanes[0].rows[0].next, 'checks failed: nobody on it')
  })

  it('forecasts running checks from their usual length, and draws nothing it has no times for', () => {
    const t = timelineOf(state({
      cards: [card('run'), card('old', { stage: 'review' })],
      pulls: [
        pull('acme/web#1', 'done', { checks: [{ name: 'test', state: 'passed', seconds: 600, startedAt: iso(500), completedAt: iso(490) }] }),
        pull('acme/web#2', 'run', { checks: [{ name: 'test', state: 'running', startedAt: iso(4) }] }),
        pull('acme/web#3', 'old', { checks: [{ name: 'test', state: 'passed' }] }),
      ],
    }), now)
    const run = t.lanes.find((l) => l.id === 'checks')!.rows[0]
    const forecast = run.segments.find((s) => s.forecast)!
    assert.equal(forecast.to, now - 4 * 60_000 + 600_000, 'started 4 minutes ago, usually 10')
    const old = t.lanes.flatMap((l) => l.rows).find((r) => r.card.id === 'old')!
    assert.deepEqual(old.segments, [], 'checks with no times: no bar, no error')
  })

  it('makes one bar of a tree’s parts working side by side, and leaves out what’s before the window', () => {
    const took = (at: number, by: string) => ({ at: iso(at), by, kind: 'claimed' as const, text: 'took it' })
    const done = (at: number, by: string) => ({ at: iso(at), by, kind: 'completed' as const, text: 'Done' })
    const t = timelineOf(state({
      cards: [
        card('tree', { stage: 'ready', sharedTree: true, agentId: undefined, activity: [{ at: iso(2000), by: 'hub', kind: 'pr', text: 'Opened an old one' }] } as Partial<Card>),
        card('p1', { parent: 'tree', stage: 'working', activity: [took(60, 'a1'), done(40, 'a1'), took(30, 'a1')] } as Partial<Card>),
        card('p2', { parent: 'tree', stage: 'live', activity: [took(50, 'a2'), done(35, 'a2')] } as Partial<Card>),
      ],
      pulls: [pull('acme/web#4', 'tree', { openedAt: iso(2000) })],
    }), now)
    const row = t.lanes.flatMap((l) => l.rows).find((r) => r.card.id === 'tree')!
    const working = row.segments.filter((s) => s.phase === 'working')
    // p1 60m to 40m ago and p2 50m to 35m ago are one bar; p1 again from 30m ago, after a gap, is the next.
    assert.deepEqual(working.map((s) => [(now - s.from) / 60_000, (now - s.to) / 60_000, Boolean(s.open)]), [[60, 35, false], [30, 0, true]])
    assert.equal(working[0].label, 'Working 25m')
    assert.equal(working[1].label, 'Working 30m so far')
    assert.equal(row.markers.some((m) => m.kind === 'opened'), false, 'opened long before the window')
  })

  it('draws a row on one rail: what waits on a person over the work, the work over checks, specks folded away', () => {
    const m = 60_000
    const seg = (phase: Segment['phase'], from: number, to: number, open = false): Segment => ({ phase, from: now - from * m, to: now - to * m, open, label: phase })
    const rail = onOneRail([
      seg('working', 120, 30),
      seg('checks', 100, 20),
      seg('asking', 60, 0, true),
      seg('working', 25, 24),
      { phase: 'deploying', from: now, to: now + 10 * m, forecast: true, label: 'about 10m' },
    ], now, 3 * m)
    // working 120..60, asking 60..now (over the work and the checks); the 1-minute working speck sits under asking.
    assert.deepEqual(rail.filter((s) => !s.forecast).map((s) => [s.phase, (now - s.from) / m, (now - s.to) / m, Boolean(s.open)]), [['working', 120, 60, false], ['asking', 60, 0, true]])
    assert.equal(rail[0].label, 'Working 1h 00m')
    assert.equal(rail[1].label, 'Waiting on you 1h 00m so far')
    assert.equal(rail.at(-1)!.forecast, true)
    // A speck of checks between two stretches of work folds into the first.
    const specks = onOneRail([seg('working', 60, 31), seg('checks', 31, 30), seg('working', 30, 0, true)], now, 3 * m)
    assert.deepEqual(specks.map((s) => [s.phase, (now - s.from) / m, (now - s.to) / m]), [['working', 60, 0]])
  })

  it('counts the middle of what came before, and says lengths as people do', () => {
    assert.equal(median([3, 1, 2]), 2)
    assert.equal(median([4, 1, 2, 3]), 2.5)
    assert.equal(median([]), undefined)
    assert.equal(lengthWords(40_000), '40s')
    assert.equal(lengthWords(12 * 60_000), '12m')
    assert.equal(lengthWords(124 * 60_000), '2h 04m')
  })

  it('names who has each card: its agent, or the client someone took it with through the MCP server', () => {
    const t = timelineOf(state({
      cards: [
        card('agent', { stage: 'working', activity: [{ at: iso(30), by: 'a1', kind: 'claimed', text: 'took it' }] }),
        card('client', { stage: 'working', agentId: undefined, heldBy: { login: 'jonas', as: 'Claude Code' }, activity: [{ at: iso(30), by: 'jonas', kind: 'claimed', text: 'took it' }] }),
      ],
    }), now)
    const who = (id: string) => t.lanes.flatMap((l) => l.rows).find((r) => r.card.id === id)!.who
    assert.deepEqual(who('agent'), [state({}).agents[0].name])
    assert.deepEqual(who('client'), ['@jonas’s Claude Code'])
  })
})
