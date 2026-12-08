import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { claudeEndpointEnv, cleanEnv, envProblem, opencodeEndpoint } from '../../shared/agentEnv.ts'
import { checkedRunner } from '../src/actions/base.ts'

// An agent's variables and its model server on its machine: set by its owner on the hub, checked there and by the runner,
// a secret only ever read on the machine.

describe('an agent’s variables', () => {
  it('take a value, a file or a Keychain item, and leave out empty rows', () => {
    assert.deepEqual(cleanEnv([{ name: ' HTTPS_PROXY ', value: 'http://proxy:3128' }, { name: 'MY_KEY', file: ' ~/.config/key ' }, { name: '', value: '' }, 'x']), [
      { name: 'HTTPS_PROXY', value: 'http://proxy:3128' },
      { name: 'MY_KEY', file: '~/.config/key' },
    ])
    assert.equal(envProblem(cleanEnv([{ name: 'GOPRIVATE', value: 'github.com/acme' }, { name: 'MODEL_API_KEY', keychain: 'my-model-key' }])), undefined)
  })

  it('refuse names that change what a run executes, and Binders’ own', () => {
    for (const name of ['PATH', 'NODE_OPTIONS', 'DYLD_INSERT_LIBRARIES', 'LD_PRELOAD', 'GIT_SSH_COMMAND', 'BINDERS_TOKEN', 'path']) {
      assert.match(envProblem([{ name, value: 'x' }]) ?? '', /can’t be set from the hub/, name)
    }
  })

  it('never keep a secret’s value on the hub', () => {
    assert.match(envProblem([{ name: 'OPENAI_API_KEY', value: 'sk-123' }]) ?? '', /looks like a secret/)
    assert.match(envProblem([{ name: 'GH_TOKEN', value: 'x' }]) ?? '', /looks like a secret/)
    assert.equal(envProblem([{ name: 'GH_TOKEN', file: '~/.gh-token' }]), undefined)
  })

  it('refuse bad names, two sources, repeats, relative paths and multi-line values', () => {
    assert.match(envProblem([{ name: '1X', value: 'a' }]) ?? '', /isn’t a variable’s name/)
    assert.match(envProblem([{ name: 'A', value: 'a', file: '/x' }]) ?? '', /one of a value, a file or a Keychain item/)
    assert.match(envProblem([{ name: 'A', value: 'a' }, { name: 'a', value: 'b' }]) ?? '', /set twice/)
    assert.match(envProblem([{ name: 'A_FILE', file: 'relative/path' }]) ?? '', /from \/ or ~\//)
    assert.match(envProblem([{ name: 'A', value: 'one\ntwo' }]) ?? '', /one line/)
    assert.match(envProblem(Array.from({ length: 31 }, (_, i) => ({ name: `V${i}`, value: 'x' }))) ?? '', /Up to 30/)
  })
})

describe('a model server on the agent’s machine', () => {
  it('points every model Claude Code asks for at it, and nothing else', () => {
    const env = claudeEndpointEnv('http://100.64.0.12:8080/v1/', 'deepseek-v41-flash-1017-official')
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://100.64.0.12:8080')
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'local')
    for (const key of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
      assert.equal(env[key], 'deepseek-v41-flash-1017-official', key)
    }
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    assert.equal(claudeEndpointEnv('http://m:1', 'x', 'k1').ANTHROPIC_AUTH_TOKEN, 'k1')
  })

  it('is a provider of OpenCode’s own, speaking OpenAI’s chat API', () => {
    const { model, provider } = opencodeEndpoint('http://127.0.0.1:8000', 'qwen')
    assert.equal(model, 'binders-machine/qwen')
    assert.deepEqual(provider['binders-machine'].options, { baseURL: 'http://127.0.0.1:8000/v1', apiKey: 'local' })
  })

  it('is taken for Claude Code and OpenCode as for Binders’ own agent, with its model named', () => {
    assert.equal(checkedRunner({ tool: 'claude', modelUrl: 'http://100.64.0.12:8080', model: 'deepseek' }).modelUrl, 'http://100.64.0.12:8080')
    assert.equal(checkedRunner({ tool: 'opencode', modelUrl: 'http://127.0.0.1:8000', model: 'qwen' }).modelUrl, 'http://127.0.0.1:8000')
    assert.throws(() => checkedRunner({ tool: 'claude', modelUrl: 'http://127.0.0.1:8000' }), /Say which model/)
    assert.throws(() => checkedRunner({ tool: 'claude', modelUrl: 'http://user:pw@127.0.0.1:8000', model: 'x' }), /can’t have a name or password/)
    // A tool that can't use one drops it.
    assert.equal(checkedRunner({ tool: 'codex', modelUrl: 'http://127.0.0.1:8000', model: 'x' }).modelUrl, undefined)
  })

  it('keeps how hard its model reasons for a tool that can be told, and leaves it to the model otherwise', () => {
    for (const tool of ['claude', 'codex', 'binders'] as const) assert.equal(checkedRunner({ tool, effort: 'low' }).effort, 'low')
    assert.equal(checkedRunner({ tool: 'opencode', effort: 'high' }).effort, undefined)
    assert.equal(checkedRunner({ tool: 'claude' }).effort, undefined)
    assert.equal(checkedRunner({ tool: 'claude', effort: '' as never }).effort, undefined)
    assert.throws(() => checkedRunner({ tool: 'claude', effort: 'max' as never }), /low, medium or high/)
  })

  it('keeps the agent’s variables once checked, and refuses ones that can’t be used', () => {
    assert.deepEqual(checkedRunner({ tool: 'claude', env: [{ name: 'HTTPS_PROXY', value: 'http://proxy:3128' }] }).env, [{ name: 'HTTPS_PROXY', value: 'http://proxy:3128' }])
    assert.equal(checkedRunner({ tool: 'claude', env: [] }).env, undefined)
    assert.throws(() => checkedRunner({ tool: 'claude', env: [{ name: 'NODE_OPTIONS', value: '--require /tmp/x.js' }] }), /can’t be set from the hub/)
  })
})

describe('the name Claude Code knows Binders’ server by', () => {
  it('is kept when it’s a name a policy could list, left out when empty, and refused when it couldn’t be one', () => {
    assert.equal(checkedRunner({ tool: 'claude', mcpName: ' binders-hub ' }).mcpName, 'binders-hub')
    assert.equal('mcpName' in checkedRunner({ tool: 'claude', mcpName: '  ' }), false)
    assert.equal('mcpName' in checkedRunner({ tool: 'claude' }), false)
    for (const odd of ['binders hub', 'mcp__binders', '../x', 'a'.repeat(65), '-x']) assert.throws(() => checkedRunner({ tool: 'claude', mcpName: odd }), /letters, digits, hyphens and underscores/)
  })
})
