import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

describe('Codex on another provider', () => {
  it('takes provider/model as that provider for the run, and a plain model as it is', async () => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[] } }
    const settings = { tool: 'codex', access: 'full', timeoutMinutes: 10, worktrees: false }
    const routed = runner.commandFor({ ...settings, model: 'foundry/gpt-5.3-codex' }, 'k', '/tmp', undefined, 'Go').args
    assert.deepEqual(routed.slice(routed.indexOf('-c'), routed.indexOf('-c') + 6), ['-c', 'model_provider="foundry"', '-m', 'gpt-5.3-codex', '--disable', 'plugins'])
    const quiet = (runner as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string, quiet: string[]) => { args: string[] } }).commandFor({ ...settings, model: 'foundry/deepseek' }, 'k', '/tmp', undefined, 'Go', ['rea', 'my server']).args
    assert.ok(quiet.includes('mcp_servers.rea.enabled=false') && quiet.includes('mcp_servers."my server".enabled=false'), 'the user’s own MCP servers off for another provider')
    const plain = runner.commandFor({ ...settings, model: 'gpt-5-codex' }, 'k', '/tmp', undefined, 'Go').args
    assert.ok(plain.includes('gpt-5-codex') && !plain.some((a) => a.startsWith('model_provider')))
  })

  it('names the hub’s MCP server so it can’t merge into the Mac app’s "binders" server', async () => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[] } }
    const args = runner.commandFor({ tool: 'codex', access: 'full', timeoutMinutes: 10, worktrees: false }, 'k', '/tmp', undefined, 'Go').args
    assert.ok(args.includes('mcp_servers.binders_hub.url="http://hub.test/mcp"'))
    assert.ok(!args.some((a) => a.startsWith('mcp_servers.binders.')))
  })
})

describe('why an agent stopped', () => {
  it('gives what Codex said went wrong, and skips another MCP server’s sign-in noise', async () => {
    const { stoppedWith } = await import('../src/runner.ts')
    const { StreamReader } = await import('../src/stream.ts')
    const noise = 'ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(…)'
    const reader = new StreamReader()
    assert.equal(stoppedWith({ exit: { code: 1 }, errors: `a real problem\n${noise}\n`, reader }, 'https://hub.test'), 'The agent stopped with exit code 1: a real problem.')
    reader.line(JSON.stringify({ type: 'turn.failed', error: { message: 'The model gpt-x does not exist.' } }))
    assert.equal(stoppedWith({ exit: { code: 1 }, errors: noise, reader }, 'https://hub.test'), 'The agent stopped with exit code 1: The model gpt-x does not exist.')
    const wrapped = new StreamReader()
    wrapped.line(JSON.stringify({ type: 'error', message: '{\n  "error": {\n    "message": "Invalid schema for function \'send_message\'.",\n    "type": "invalid_request_error"\n  }\n}' }))
    assert.equal(stoppedWith({ exit: { code: 1 }, errors: '', reader: wrapped }, 'https://hub.test'), 'The agent stopped with exit code 1: Invalid schema for function \'send_message\'.')
  })
})

describe('Codex’s providers', () => {
  it('names the providers in its config, not OpenAI’s own', async () => {
    const { codexProviders } = await import('../src/runner.ts')
    const { mkdtemp, writeFile } = await import('node:fs/promises')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')
    const home = await mkdtemp(join(tmpdir(), 'codex-home-'))
    await writeFile(join(home, 'config.toml'), 'model = "x"\n[model_providers.foundry]\nname = "Foundry"\n[model_providers."local-llm"]\n[model_providers.openai]\n[mcp_servers.binders]\n')
    assert.deepEqual(await codexProviders(home), ['foundry', 'local-llm'])
    assert.deepEqual(await codexProviders(join(home, 'none')), [])
  })
})

describe('Claude Code with Binders’ tools', () => {
  it('allows the hub’s tools up front at every access, headless and in a terminal', async () => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as {
      commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[] }
      interactiveFor: (settings: object, dir: string, mcp: string | undefined) => { args: string[] }
    }
    for (const access of ['full', 'auto', 'edits']) {
      const settings = { tool: 'claude', access, timeoutMinutes: 60 }
      assert.ok(runner.commandFor(settings, 'k', '/tmp', '/tmp/mcp.json', 'Go').args.includes('--allowedTools=mcp__binders_hub'), access)
      assert.ok(runner.interactiveFor(settings, '/tmp', '/tmp/mcp.json').args.includes('--allowedTools=mcp__binders_hub'), access)
    }
  })
})

describe('the reasoning a person asks for', () => {
  it('sets Codex’s reasoning effort and Claude Code’s thinking budget, and leaves each tool’s own default when none is asked', async () => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[]; env: Record<string, string> } }
    const codex = runner.commandFor({ tool: 'codex', access: 'full', timeoutMinutes: 60, effort: 'low' }, 'k', '/tmp', undefined, 'Go').args
    assert.ok(codex.join(' ').includes('model_reasoning_effort="low"'))
    assert.ok(!runner.commandFor({ tool: 'codex', access: 'full', timeoutMinutes: 60 }, 'k', '/tmp', undefined, 'Go').args.join(' ').includes('model_reasoning_effort'))
    assert.equal(runner.commandFor({ tool: 'claude', access: 'full', timeoutMinutes: 60, effort: 'high' }, 'k', '/tmp', undefined, 'Go').env.MAX_THINKING_TOKENS, '32000')
    assert.equal(runner.commandFor({ tool: 'claude', access: 'full', timeoutMinutes: 60 }, 'k', '/tmp', undefined, 'Go').env.MAX_THINKING_TOKENS, undefined)
  })

  it('gives Binders’ own agent the effort too, before its prompt, and nothing when none is asked', async () => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as { commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => { args: string[] } }
    const asked = runner.commandFor({ tool: 'binders', access: 'full', timeoutMinutes: 60, effort: 'low' }, 'k', '/tmp', undefined, 'Go').args
    assert.deepEqual(asked.slice(-3), ['--effort', 'low', 'Go'])
    assert.ok(!runner.commandFor({ tool: 'binders', access: 'full', timeoutMinutes: 60 }, 'k', '/tmp', undefined, 'Go').args.includes('--effort'))
  })
})

describe('OpenCode', () => {
  type Built = { args: string[] }
  type Seen = { standalone: boolean; tuiModel: boolean } | undefined
  const make = async (seen: Seen) => {
    const { Runner } = await import('../src/runner.ts')
    const runner = new Runner({ hubUrl: 'http://hub.test', token: 'bnd_x', workspace: '/tmp' }) as unknown as {
      opencodeSeen: Seen
      commandFor: (settings: object, key: string, dir: string, mcp: string | undefined, prompt: string) => Built
      interactiveFor: (settings: object, dir: string, mcp: string | undefined) => Built
      mcpConfig: (settings: object) => Promise<{ path?: string; env: Record<string, string> }>
    }
    runner.opencodeSeen = seen
    return runner
  }
  const settings = { tool: 'opencode', access: 'full', timeoutMinutes: 10, worktrees: false, model: 'foundry/DeepSeek-V4.1-Flash-1017' }

  it('runs each card and terminal with a private server on OpenCode 2, and its interface without -m, which it lacks', async () => {
    const runner = await make({ standalone: true, tuiModel: false })
    assert.deepEqual(runner.commandFor(settings, 'k', '/tmp', '/tmp/mcp.json', 'Go').args, ['run', '--standalone', '--auto', '-m', 'foundry/DeepSeek-V4.1-Flash-1017', 'Go'])
    assert.deepEqual(runner.interactiveFor(settings, '/tmp', '/tmp/mcp.json').args, ['--standalone'])
  })

  it('runs as before on an OpenCode with no background service, or when it isn’t known', async () => {
    for (const seen of [{ standalone: false, tuiModel: true }, undefined]) {
      const runner = await make(seen)
      assert.deepEqual(runner.commandFor(settings, 'k', '/tmp', '/tmp/mcp.json', 'Go').args, ['run', '--auto', '-m', 'foundry/DeepSeek-V4.1-Flash-1017', 'Go'])
      assert.deepEqual(runner.interactiveFor(settings, '/tmp', '/tmp/mcp.json').args, ['-m', 'foundry/DeepSeek-V4.1-Flash-1017'])
    }
  })

  it('puts its model in the config it’s given, beside Binders’ server, so its own interface uses it too', async () => {
    const { readFile } = await import('node:fs/promises')
    const runner = await make({ standalone: true, tuiModel: false })
    const config = await runner.mcpConfig(settings)
    const written = JSON.parse(await readFile(config.path!, 'utf8')) as { model?: string; mcp?: Record<string, { url: string }> }
    assert.equal(config.env.OPENCODE_CONFIG, config.path)
    assert.equal(written.model, 'foundry/DeepSeek-V4.1-Flash-1017')
    assert.equal(written.mcp?.binders_hub?.url, 'http://hub.test/mcp')
    const none = JSON.parse(await readFile((await runner.mcpConfig({ ...settings, model: undefined })).path!, 'utf8')) as { model?: string }
    assert.equal('model' in none, false)
  })
})

describe('where a runner works', () => {
  it('takes a workspace typed for a run, and lets the agent’s own setting go over a service’s, the folder it was set up from', async () => {
    const { workspaceChosen } = await import('../src/runner.ts')
    assert.equal(workspaceChosen({ workspace: '/code' }), true)
    assert.equal(workspaceChosen({ workspace: '/Users/me/Documents/BindersPublic', 'token-file': '/Users/me/.binders/agents/opencode.token' }), false)
    assert.equal(workspaceChosen({}), false)
  })
})
