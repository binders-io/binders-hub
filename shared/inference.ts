// The hub's inference catalogue (docs/DESIGN.md, Inference providers): every provider of models the hub has, and every
// model each offers, so any agent, anywhere, and each of the hub's own jobs can be given any of them. A model's id is
// `<provider>/<name>`, split at the first slash (names can hold slashes and colons: `m-k3x9:11434/qwen3:32b`).

/** The API a chat model is asked in, natively. */
export type ModelApi = 'anthropic' | 'openai-chat' | 'openai-responses'
/** What a model can be given to do for the hub. */
export type HubJob = 'chat' | 'embeddings' | 'transcription' | 'speech'
/**
 * Anthropic and OpenAI with a key; Azure OpenAI or Foundry by its resource; any server that speaks OpenAI's chat API by
 * its address (vLLM, LiteLLM, OpenRouter, Ollama); a model server on one of the hub's machines, or a gateway there.
 */
export type ProviderKind = 'anthropic' | 'openai' | 'azure' | 'compatible' | 'machine' | 'gateway'

export interface ProviderView {
  id: string
  kind: ProviderKind
  name: string
  /** Where it's reached: shown to the hub's admins. */
  baseUrl?: string
  machine?: string
  machineName?: string
  keySet: boolean
  /** How its models are known: listed by the provider, typed in, or found on the machine. */
  listing: 'listed' | 'typed' | 'machine'
  /** Added from a Binder: its Binder alone uses it, until a hub admin shares it. */
  scope?: { binder: string }
  /** On the hub's own network or machines: what Local AI only allows. */
  local: boolean
  /** Found on one of the hub's machines, not added: it comes and goes with the machine. */
  derived?: boolean
  /** What it still needs before it can be used, in words. */
  needs?: string
  addedBy?: string
  addedAt?: string
  /** When its models were last listed, and why they couldn't be, if they couldn't. */
  listedAt?: string
  listError?: string
}

export interface CatalogueModel {
  /** `<provider>/<name>` */
  id: string
  provider: string
  name: string
  label: string
  jobs: HubJob[]
  /** A chat model's native API. */
  api?: ModelApi
  /** Whether it calls tools: told, tried, or not yet known. */
  tools?: boolean | 'untried'
  contextWindow?: number
  maxOutput?: number
  local: boolean
  gateway?: boolean
  source: 'listed' | 'typed' | 'machine'
  hidden?: boolean
}

/** A model id's provider and name, split at the first slash. */
export const splitModelId = (id: string) => {
  const at = id.indexOf('/')
  return at > 0 && at < id.length - 1 ? { provider: id.slice(0, at), name: id.slice(at + 1) } : undefined
}

/** What a provider kind is, in words. */
export const providerWords: Record<ProviderKind, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  azure: 'Azure OpenAI or Foundry',
  compatible: 'A server that speaks OpenAI’s API',
  machine: 'A server on one of your machines',
  gateway: 'A gateway on one of your machines',
}
