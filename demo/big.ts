import { runnerVersion, type AgentTool } from '../shared/agents.ts'
import type { Change } from '../shared/state.ts'
import { stageOrder, type Activity, type Agent, type Card } from '../shared/work.ts'
import { demoBinder, demoPeople } from './data.ts'

// A binder a team has used for months, for measuring the web app at that size: `npm run hub -- 4481 --big 600` adds 600
// more cards, a note for every five, and sixteen more agents to Wrenfield. All invented, like the rest, and made the same
// way each time (no randomness), so two runs measure the same binder.

const things = ['invoice', 'receipt', 'refund', 'checkout', 'coupon', 'trial', 'seat', 'plan', 'tax line', 'webhook', 'export', 'search', 'login', 'team invite', 'audit log', 'report', 'dashboard', 'billing email', 'credit note', 'usage meter']
const doings = ['Show', 'Fix', 'Retry', 'Explain', 'Cache', 'Test', 'Speed up', 'Translate', 'Log', 'Validate', 'Rename', 'Split', 'Paginate', 'Sort', 'Hide', 'Round']
const where = ['on the account page', 'in the admin', 'on a phone', 'for annual plans', 'for teams', 'in the API', 'in emails', 'after a failed payment', 'for the beta customers', 'in Europe']
const tools = ['Read', 'Edit', 'Write', 'Bash', 'Grep']
const files = ['src/billing/plans.ts', 'src/api/invoices.ts', 'src/account/Billing.tsx', 'test/billing.test.ts', 'src/emails/receipt.mjml', 'src/admin/Reports.tsx', 'src/search/index.ts']

export function bigChanges(count: number, now = Date.now()): Change[] {
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
  const day = 24 * 60
  const tool: AgentTool[] = ['claude', 'codex', 'opencode', 'claude']
  const agents: Agent[] = Array.from({ length: 16 }, (_, i) => ({
    id: `agent-${i + 1}`, name: `${['Claude Code', 'Codex', 'OpenCode', 'Claude Code'][i % 4]} · ${things[i]}`, provider: (['claude', 'openai', 'opencode', 'claude'] as const)[i % 4], owner: demoPeople[i % 3],
    repos: [`example/${['web', 'api', 'billing', 'emails'][i % 4]}`], binders: [], skills: [], runsOn: ['Studio Mac', 'Build server', 'Laptop', 'Cloud'][i % 4], createdAt: ago(60 * day), lastSeen: ago(0), models: [],
    runner: { tool: tool[i % 4], access: 'auto', timeoutMinutes: 60, worktrees: true, parallel: 2 }, runnerSeen: { version: runnerVersion, parallel: 2, at: ago(0) },
  }))
  const changes: Change[] = agents.map((agent) => ({ type: 'agent.put', agent }))

  const folders = 12
  for (let f = 0; f < folders; f++) changes.push({ type: 'folder.put', folder: { id: `big-${f}`, binderId: demoBinder.id, name: `${things[f][0].toUpperCase()}${things[f].slice(1)}s` } })
  const paragraph = (i: number) => `The ${things[i % things.length]} ${where[i % where.length]} should ${doings[i % doings.length].toLowerCase()} what it does today, and say so in plain words. `.repeat(3)
  for (let n = 0; n < Math.ceil(count / 5); n++) {
    const text = `# ${doings[n % doings.length]} the ${things[n % things.length]}\n\n${Array.from({ length: 12 }, (_, p) => `## Part ${p + 1}\n\n${paragraph(n + p)}\n\n- One thing\n- Another thing\n`).join('\n')}`
    changes.push({ type: 'note.put', note: { id: `big-note-${n}`, title: `${doings[n % doings.length]} the ${things[n % things.length]} ${where[n % where.length]}`, binderId: demoBinder.id, folderId: `big-${n % folders}`, editedAt: ago(n * 90), editedBy: demoPeople[n % 3], editors: [demoPeople[n % 3]], text } })
  }

  // Working cards are what an agent holds now; the rest spread over the stages, most of them done, as a binder's are.
  const stageOf = (i: number): Card['stage'] => {
    if (i < agents.length * 2) return 'working'
    const r = i % 20
    return r < 2 ? 'proposed' : r < 5 ? 'ready' : r < 6 ? 'blocked' : r < 8 ? 'review' : 'live'
  }
  for (let i = 0; i < count; i++) {
    const stage = stageOf(i)
    const minutes = stage === 'live' ? 60 + i * 37 : 5 + i * 3
    const agent = agents[i % agents.length]
    const holds = stage === 'working' || stage === 'blocked' || stage === 'review' || stage === 'live'
    const steps = stage === 'proposed' || stage === 'ready' ? 0 : 12 + (i % 30)
    const activity: Activity[] = [{ at: ago(minutes + 2 * day), by: demoPeople[i % 3], kind: 'created', text: 'accepted it from the note' }]
    if (holds) activity.push({ at: ago(minutes + 60), by: agent.id, kind: 'claimed', text: `${agent.name} took it` })
    for (let s = steps; s > 0; s--) activity.push({ at: ago(minutes + s), by: agent.id, kind: 'step', tool: tools[s % tools.length], text: files[(i + s) % files.length], ...(s % 4 === 0 ? { result: `${s} passed` } : {}) })
    const card: Card = {
      id: `big-card-${i}`, binderId: demoBinder.id, title: `${doings[i % doings.length]} the ${things[(i * 7) % things.length]} ${where[(i * 3) % where.length]}`, size: (['S', 'M', 'L'] as const)[i % 3], stage,
      createdAt: ago(minutes + 2 * day), createdBy: demoPeople[i % 3], updatedAt: ago(minutes), noteId: `big-note-${Math.floor(i / 5)}`, waitsFor: [],
      brief: `${paragraph(i)}`, doneWhen: 'It does what the note says, with a test.', activity,
      issue: { repo: demoBinder.repo, number: 1000 + i, url: '' },
      ...(holds ? { agentId: agent.id } : {}),
      ...(stage === 'working' ? { progress: ((i * 13) % 90) / 100, doing: `${tools[i % tools.length]} ${files[i % files.length]}` } : {}),
      ...(stage === 'blocked' ? { needsYou: `Should the ${things[i % things.length]} ${where[i % where.length]} round up or down?` } : {}),
    }
    changes.push({ type: 'card.put', card })
  }
  void stageOrder
  return changes
}
