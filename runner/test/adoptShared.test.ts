import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Runner } from '../src/runner.ts'

// A runner that updates leaves its cards' runs in holders for the next one. A part of a shared tree had its tree in the
// old runner's memory only: the new one gave the part back ("Its shared tree couldn't be laid out on this machine") and
// every update ended every running part. Now it lays the tree out again before watching the run.

type Stubbed = {
  adopt: (card: object, holder: object) => Promise<void>
  trees: Map<string, unknown>
  settings: () => Promise<object>
  sharedTreeFor: (card: { id: string }) => Promise<string>
  repoAccess: () => Promise<object>
  workIn: (card: { id: string }, ...rest: unknown[]) => Promise<'left' | void>
  log: (line: string) => void
}

function runner() {
  const r = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as Stubbed
  const seen: string[] = []
  r.settings = async () => ({ tool: 'claude', access: 'full', timeoutMinutes: 10, worktrees: true })
  r.repoAccess = async () => ({ env: {}, done: async () => {}, leave: async () => {} })
  r.workIn = async (card) => {
    seen.push(`worked ${card.id} with its tree ${r.trees.has(card.id) ? 'laid out' : 'missing'}`)
    return 'left'
  }
  r.log = (line) => seen.push(line)
  return { r, seen }
}

const holder = { meta: { kind: 'card', key: 'card-p1', dir: '/w/ws-card-p1', tool: 'claude', startedAt: new Date().toISOString() } }

describe('a part of a shared tree its runner left running', () => {
  it('has its tree laid out again before the new runner watches it', async () => {
    const { r, seen } = runner()
    r.sharedTreeFor = async (card) => {
      r.trees.set(card.id, {})
      return '/w/ws-card-p1'
    }
    await r.adopt({ id: 'card-p1', title: 'Part one', shared_tree: 'tree-1' }, holder)
    assert.deepEqual(seen, ['worked card-p1 with its tree laid out'])
  })

  it('is left as it was when the tree is already here, and says so when it can’t be laid out', async () => {
    const { r, seen } = runner()
    let laid = 0
    r.sharedTreeFor = async () => {
      laid++
      throw new Error('fatal: invalid reference: abc')
    }
    r.trees.set('card-p2', {})
    await r.adopt({ id: 'card-p2', title: 'Part two', shared_tree: 'tree-1' }, holder)
    assert.equal(laid, 0)
    await r.adopt({ id: 'card-p3', title: 'Part three', shared_tree: 'tree-1' }, holder)
    assert.equal(laid, 1)
    assert.ok(seen.includes('“Part three”: couldn’t lay out its shared tree again: fatal: invalid reference: abc'))
  })

  it('isn’t laid out for a card of its own worktree', async () => {
    const { r, seen } = runner()
    r.sharedTreeFor = async () => assert.fail('not a shared tree')
    await r.adopt({ id: 'card-o1', title: 'Own' }, holder)
    assert.deepEqual(seen, ['worked card-o1 with its tree missing'])
  })
})
