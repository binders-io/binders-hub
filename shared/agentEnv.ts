// What an agent's runs get in their environment on its own machine, set from its settings on the hub: a few variables
// of the owner's, and a model server the machine reaches. The hub checks them when they're saved and the runner checks
// them again before a run, so neither trusts the other's word. A secret is never a value here: it's read on the machine,
// from a file or the Keychain, by the runner.

/** One variable an agent's runs get: a value, or where on its machine the runner reads it (a file, a Keychain item). */
export interface AgentEnv {
  name: string
  value?: string
  file?: string
  keychain?: string
}

/** How many variables an agent can have set. */
export const envMost = 30

const envName = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/**
 * Names that change what a run executes or where it looks for code (PATH, NODE_OPTIONS, the dynamic loader's, git's and
 * ssh's commands), and Binders' own: set from the hub, they'd be a way to run anything on the owner's machine.
 */
const refusedName = /^(PATH|HOME|SHELL|USER|LOGNAME|TMPDIR|PWD|IFS|ENV|BASH_ENV|ZDOTDIR|PROMPT_COMMAND|EDITOR|VISUAL|PAGER|BROWSER|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|PYTHONSTARTUP|PERL5LIB|PERL5OPT|RUBYOPT|RUBYLIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|GIT_.*|SSH_.*|DYLD_.*|LD_.*|BINDERS_.*|OPENCODE_CONFIG.*|CLAUDE_CONFIG_DIR)$/i

/** A name that reads as a secret's: it's read on the machine, from a file or the Keychain, never kept on the hub as a value. */
const secretName = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|COOKIE|SESSION)/i

/** The variables as given, tidied: names and sources trimmed, empty rows left out. */
export function cleanEnv(entries: unknown): AgentEnv[] {
  if (!Array.isArray(entries)) return []
  return entries
    .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object')
    .map((e): AgentEnv => {
      const text = (key: string) => (typeof e[key] === 'string' ? (e[key] as string) : undefined)
      const name = text('name')?.trim() ?? ''
      const file = text('file')?.trim() || undefined
      const keychain = text('keychain')?.trim() || undefined
      const value = text('value')
      return { name, ...(file ? { file } : keychain ? { keychain } : value !== undefined ? { value } : {}) }
    })
    .filter((e) => e.name || e.value || e.file || e.keychain)
}

/** What's wrong with an agent's variables, in words for its owner; nothing when they can be used. */
export function envProblem(entries: AgentEnv[]): string | undefined {
  if (entries.length > envMost) return `Up to ${envMost} variables.`
  const seen = new Set<string>()
  for (const e of entries) {
    if (!envName.test(e.name)) return `“${e.name.slice(0, 64)}” isn’t a variable’s name: letters, digits and _, not starting with a digit.`
    if (refusedName.test(e.name)) return `${e.name} can’t be set from the hub: it changes what a run executes, or it’s Binders’ own.`
    if (seen.has(e.name.toUpperCase())) return `${e.name} is set twice.`
    seen.add(e.name.toUpperCase())
    const sources = [e.value !== undefined, !!e.file, !!e.keychain].filter(Boolean).length
    if (sources !== 1) return `${e.name} takes one of a value, a file or a Keychain item.`
    if (e.value !== undefined && secretName.test(e.name)) return `${e.name} looks like a secret: read it on the machine from a file or the Keychain, so the hub never holds it.`
    if (e.value !== undefined && (e.value.length > 2000 || /[\0\n\r]/.test(e.value))) return `${e.name}’s value is one line of up to 2,000 characters.`
    if (e.file && (e.file.length > 500 || !/^(~\/|\/)/.test(e.file))) return `${e.name}’s file is a path on the machine, from / or ~/.`
    if (e.keychain && (e.keychain.length > 200 || !/^[\w .:@/-]+$/.test(e.keychain))) return `${e.name}’s Keychain item is named by its service, such as my-model-key.`
  }
  return undefined
}

/** The tools that can be pointed at a model server on their machine, and the API each needs it to speak. */
export const endpointTools = { binders: 'openai', claude: 'anthropic', opencode: 'openai' } as const

/** A model server's address with no trailing slash and no /v1: where each tool adds its own path. */
export const endpointBase = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/v1$/, '')

/**
 * Claude Code on a model server the machine reaches, one that speaks Anthropic's Messages API (/v1/messages): every
 * model it would ask for (its main one, Haiku for small jobs, a subagent's) is that one, and it calls nothing else. The
 * key is the machine's (BINDERS_MODEL_KEY), or a placeholder a local server ignores.
 */
export function claudeEndpointEnv(url: string, model: string, key?: string): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: endpointBase(url),
    ANTHROPIC_AUTH_TOKEN: key || 'local',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  }
}

/** The provider OpenCode's config gets for a model server on the machine that speaks OpenAI's chat API, and its model. */
export const opencodeProvider = 'binders-machine'
export function opencodeEndpoint(url: string, model: string, key?: string) {
  return {
    model: `${opencodeProvider}/${model}`,
    provider: {
      [opencodeProvider]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'Model on this machine',
        options: { baseURL: `${endpointBase(url)}/v1`, apiKey: key || 'local' },
        models: { [model]: { name: model } },
      },
    },
  }
}
