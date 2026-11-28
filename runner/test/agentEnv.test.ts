import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Runner, runEnv, toolModel } from '../src/runner.ts'

const settings = { tool: 'claude' as const, access: 'full' as const, timeoutMinutes: 10, worktrees: true }

describe('a run’s environment from the agent’s settings', () => {
  it('reads a variable from a file on the machine, and gives Claude Code its model server', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-env-'))
    try {
      await writeFile(join(dir, 'proxy-key'), 'from-the-file\nsecond line\n')
      const env = await runEnv({ ...settings, modelUrl: 'http://100.64.0.12:8080', model: 'deepseek', env: [{ name: 'HTTPS_PROXY', value: 'http://proxy:3128' }, { name: 'PROXY_KEY', file: join(dir, 'proxy-key') }] }, undefined)
      assert.equal(env.HTTPS_PROXY, 'http://proxy:3128')
      assert.equal(env.PROXY_KEY, 'from-the-file')
      assert.equal(env.ANTHROPIC_BASE_URL, 'http://100.64.0.12:8080')
      assert.equal(env.ANTHROPIC_MODEL, 'deepseek')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('refuses, whatever the hub said, a variable that changes what runs, and says when a file can’t be read', async () => {
    await assert.rejects(runEnv({ ...settings, env: [{ name: 'NODE_OPTIONS', value: '--require /tmp/x.js' }] }), /can’t be set from the hub/)
    await assert.rejects(runEnv({ ...settings, env: [{ name: 'MY_KEY', file: '/nonexistent/key' }] }), /MY_KEY is read from \/nonexistent\/key on this machine, which can’t be read/)
  })

  it('gives no model server to a tool that isn’t pointed at one', async () => {
    assert.deepEqual(await runEnv({ ...settings, tool: 'codex' as never, modelUrl: 'http://m:1', model: 'x' }), {})
  })
})

describe('OpenCode on a model server on its machine', () => {
  it('names the model through the provider its config gets', () => {
    assert.equal(toolModel({ ...settings, tool: 'opencode' as never, modelUrl: 'http://127.0.0.1:8000', model: 'qwen' }), 'binders-machine/qwen')
    assert.equal(toolModel({ ...settings, tool: 'opencode' as never, model: 'covee/deepseek' }), 'covee/deepseek')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[] } }
    const args = runner.commandFor({ ...settings, tool: 'opencode', modelUrl: 'http://127.0.0.1:8000', model: 'qwen' }, 'k', '/tmp', undefined, 'Go').args
    assert.equal(args[args.indexOf('-m') + 1], 'binders-machine/qwen')
  })
})
