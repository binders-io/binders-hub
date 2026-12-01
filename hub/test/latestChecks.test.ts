import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { latestChecks, type CheckRunJSON } from '../src/github.ts'

// A commit holds every run of each check, one from each workflow run on it: a re-run, or a workflow started by hand on
// the branch. A pull request shows the newest of each name, as GitHub's own page does.

const run = (name: string, conclusion: string | null, started: string, status = 'completed'): CheckRunJSON => ({ name, status, conclusion, started_at: started, completed_at: status === 'completed' ? started.replace(':00Z', ':30Z') : null })

describe('a commit’s checks as a pull request shows them', () => {
  it('keeps the newest run of each name: one that failed before a newer one passed doesn’t count', () => {
    const checks = latestChecks([
      run('Platform Matrix Summary', 'success', '2026-11-30T21:38:00Z'),
      run('k6', 'success', '2026-11-30T21:35:00Z'),
      run('Platform Matrix Summary', 'failure', '2026-11-30T21:23:00Z'),
      run('k6', 'failure', '2026-11-30T21:21:00Z'),
      run('lint', 'success', '2026-11-30T19:00:00Z'),
    ])
    assert.deepEqual(checks.map((c) => `${c.name} ${c.state}`), ['Platform Matrix Summary passed', 'k6 passed', 'lint passed'])
  })

  it('takes a newer run that’s still going over an older one that finished, whatever the order GitHub gives them in', () => {
    const checks = latestChecks([run('test', 'failure', '2026-11-30T10:00:00Z'), run('test', null, '2026-11-30T11:00:00Z', 'in_progress')])
    assert.deepEqual(checks.map((c) => `${c.name} ${c.state}`), ['test running'])
  })

  it('leaves a commit with one run of each as it is, and a run with no times loses to one that has them', () => {
    assert.deepEqual(latestChecks([run('a', 'success', '2026-11-30T10:00:00Z'), run('b', 'failure', '2026-11-30T10:00:00Z')]).map((c) => c.state), ['passed', 'failed'])
    assert.deepEqual(latestChecks([{ name: 'a', status: 'completed', conclusion: 'failure' }, run('a', 'success', '2026-11-30T10:00:00Z')]).map((c) => c.state), ['passed'])
    assert.deepEqual(latestChecks([]), [])
  })
})
