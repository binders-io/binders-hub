import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeSettingsFile, trustForClaude } from '../src/claudeTrust.ts'

async function place() {
  const top = await realpath(await mkdtemp(join(tmpdir(), 'claude-trust-')))
  const root = join(top, 'worktrees')
  const card = join(root, 'workspace-card-1')
  const own = join(top, 'my-project')
  await Promise.all([mkdir(card, { recursive: true }), mkdir(own, { recursive: true })])
  const file = join(top, '.claude.json')
  return { top, root, card, own, file }
}

describe('Claude Code trusting the folders the runner makes', () => {
  it('trusts a card’s folder under the runner’s worktrees, keeping everything else in the settings', async () => {
    const { top, root, card, file } = await place()
    try {
      await writeFile(file, JSON.stringify({ hasCompletedOnboarding: true, projects: { [card]: { allowedTools: ['Bash'] }, '/elsewhere': { hasTrustDialogAccepted: false } } }))
      assert.equal(await trustForClaude(file, root, card), true)
      const settings = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(settings.hasCompletedOnboarding, true)
      assert.deepEqual(settings.projects[card], { allowedTools: ['Bash'], hasTrustDialogAccepted: true })
      assert.deepEqual(settings.projects['/elsewhere'], { hasTrustDialogAccepted: false })
      // Already trusted: nothing written again.
      assert.equal(await trustForClaude(file, root, card), false)
    } finally {
      await rm(top, { recursive: true, force: true })
    }
  })

  it('leaves a person’s own folder, and the worktrees folder itself, asking', async () => {
    const { top, root, own, file } = await place()
    try {
      await writeFile(file, JSON.stringify({ projects: {} }))
      assert.equal(await trustForClaude(file, root, own), false)
      assert.equal(await trustForClaude(file, root, root), false)
      assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).projects, {})
    } finally {
      await rm(top, { recursive: true, force: true })
    }
  })

  it('writes nothing where Claude Code was never set up', async () => {
    const { top, root, card, file } = await place()
    try {
      assert.equal(await trustForClaude(file, root, card), false)
      await assert.rejects(readFile(file, 'utf8'), { code: 'ENOENT' })
    } finally {
      await rm(top, { recursive: true, force: true })
    }
  })

  it('keeps every folder when several runs start at once', async () => {
    const { top, root, file } = await place()
    try {
      await writeFile(file, JSON.stringify({ projects: {} }))
      const cards = await Promise.all([1, 2, 3, 4].map(async (n) => {
        const dir = join(root, `workspace-card-${n}`)
        await mkdir(dir, { recursive: true })
        return dir
      }))
      await Promise.all(cards.map((dir) => trustForClaude(file, root, dir)))
      const projects = JSON.parse(await readFile(file, 'utf8')).projects
      for (const dir of cards) assert.equal(projects[dir].hasTrustDialogAccepted, true)
    } finally {
      await rm(top, { recursive: true, force: true })
    }
  })

  it('finds Claude Code’s settings where its config folder says', () => {
    assert.equal(claudeSettingsFile({ CLAUDE_CONFIG_DIR: '/opt/claude' }), '/opt/claude/.claude.json')
    assert.match(claudeSettingsFile({}), /\.claude\.json$/)
  })
})
