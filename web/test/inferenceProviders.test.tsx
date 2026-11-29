// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import axe from 'axe-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { InferenceProviders, ModelPicker } from '../src/components/InferenceProviders'
import type { CatalogueModel, ProviderView } from '../../shared/inference.ts'

// Settings → Inference providers → Providers: every provider of models the hub has, adding one by what it is, and a
// provider opened to see its models, list them again, share it or remove it.

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const providers: ProviderView[] = [
  { id: 'anthropic', kind: 'anthropic', name: 'Anthropic', keySet: true, listing: 'listed', local: false, addedBy: 'root' },
  { id: 'our-vllm', kind: 'compatible', name: 'Our vLLM', keySet: false, listing: 'listed', local: false, scope: { binder: 'acme' }, listError: 'Its models couldn’t be listed: it answered 502' },
  { id: 'm1:11434', kind: 'machine', name: 'ollama on Studio', keySet: false, listing: 'machine', local: true, derived: true },
]
const models: CatalogueModel[] = [
  { id: 'anthropic/claude-opus-5-5', provider: 'anthropic', name: 'claude-opus-5-5', label: 'claude-opus-5-5', jobs: ['chat'], api: 'anthropic', local: false, source: 'listed' },
  { id: 'anthropic/claude-haiku-5-5', provider: 'anthropic', name: 'claude-haiku-5-5', label: 'claude-haiku-5-5', jobs: ['chat'], api: 'anthropic', local: false, source: 'listed' },
  { id: 'm1:11434/qwen3:32b', provider: 'm1:11434', name: 'qwen3:32b', label: 'qwen3:32b', jobs: ['chat'], api: 'openai-chat', local: true, source: 'machine', contextWindow: 40960 },
  { id: 'm1:11434/nomic-embed-text', provider: 'm1:11434', name: 'nomic-embed-text', label: 'nomic-embed-text', jobs: ['embeddings'], local: true, source: 'machine' },
]

function hub(admin: boolean, manager: boolean) {
  const sent: { method: string; url: string; body?: unknown }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    if (method !== 'GET') sent.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (url === '/api/inference') return json({ providers, models })
    return json({ ok: true })
  }))
  render(<InferenceProviders admin={admin} manager={manager} />)
  return sent
}

describe('Settings → Inference providers → Providers', () => {
  it('lists every provider with its models, who it’s for and how it stands', async () => {
    hub(true, true)
    const table = await screen.findByRole('table', { name: 'Providers' })
    await within(table).findByRole('button', { name: 'Open Anthropic' })
    const rows = within(table).getAllByRole('row').slice(1).map((r) => r.textContent)
    expect(rows).toEqual([
      expect.stringMatching(/^AnthropicAnthropic2Every BinderReady/),
      expect.stringMatching(/^Our vLLM.*0This BinderCouldn’t list/),
      expect.stringMatching(/^ollama on StudioA server on one of your machines2Every BinderOn your network/),
    ])
    expect((await axe.run(document.body)).violations.map((v) => v.id)).toEqual([])
  })

  it('adds Azure by its resource, its key and its deployments, each with its API', async () => {
    const sent = hub(true, true)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a provider' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a provider' })
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Azure' }))
    fireEvent.change(within(dialog).getByLabelText(/^Address/), { target: { value: 'https://devx.services.ai.azure.com' } })
    fireEvent.change(within(dialog).getByLabelText(/^Key/), { target: { value: 'az-key' } })
    fireEvent.change(within(dialog).getByLabelText('Deployment 1'), { target: { value: 'DeepSeek-V4.1-Flash-1017' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Another' }))
    fireEvent.change(within(dialog).getByLabelText('Deployment 2'), { target: { value: 'gpt-6-1' } })
    fireEvent.change(within(dialog).getByLabelText('Deployment 2’s API'), { target: { value: 'openai-responses' } })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Only for this Binder/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', url: '/api/inference/providers', body: { kind: 'azure', baseUrl: 'https://devx.services.ai.azure.com', key: 'az-key', models: [{ name: 'DeepSeek-V4.1-Flash-1017', api: 'openai-chat' }, { name: 'gpt-6-1', api: 'openai-responses' }], binderOnly: true } }]))
  })

  it('tells a Binder’s owner that what they add is the Binder’s own, and lets them change only that', async () => {
    const sent = hub(false, true)
    fireEvent.click(await screen.findByRole('button', { name: 'Add a provider' }))
    const dialog = await screen.findByRole('dialog', { name: 'Add a provider' })
    expect(dialog.textContent).toContain('for this Binder alone, until a hub admin shares it')
    expect(within(dialog).queryByRole('checkbox')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Anthropic' }))
    const shared = await screen.findByRole('dialog', { name: 'Anthropic' })
    expect(within(shared).queryByRole('button', { name: /Remove/ })).toBeNull()
    fireEvent.click(within(shared).getByRole('button', { name: /Close/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Open Our vLLM' }))
    const own = await screen.findByRole('dialog', { name: 'Our vLLM' })
    expect(own.textContent).toContain('it answered 502')
    expect(within(own).queryByRole('button', { name: /Share with every Binder/ })).toBeNull()
    fireEvent.click(within(own).getByRole('button', { name: /List its models again/ }))
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', url: '/api/inference/providers/our-vllm/refresh', body: undefined }]))
  })

  it('shows no Add to someone who may not add one', async () => {
    hub(false, false)
    await screen.findByRole('table', { name: 'Providers' })
    expect(screen.queryByRole('button', { name: 'Add a provider' })).toBeNull()
  })
})

describe('the model picker', () => {
  it('finds a model by its name, keeps to one job, marks where each is and chooses one', () => {
    const chose = vi.fn()
    render(<ModelPicker models={models} label="Models" job="chat" value="anthropic/claude-opus-5-5" onChoose={chose} />)
    const list = screen.getByRole('list', { name: 'Models' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['claude-opus-5-5', 'claude-haiku-5-5', 'qwen3:32b'])
    expect(within(list).getByRole('button', { name: 'claude-opus-5-5' }).getAttribute('aria-pressed')).toBe('true')
    expect(list.textContent).toContain('On your network · OpenAI chat · Chat · 41k')
    fireEvent.change(screen.getByLabelText('Find in Models'), { target: { value: 'qwen' } })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['qwen3:32b'])
    fireEvent.click(within(list).getByRole('button', { name: 'qwen3:32b' }))
    expect(chose).toHaveBeenCalledWith('m1:11434/qwen3:32b')
    fireEvent.change(screen.getByLabelText('Find in Models'), { target: { value: 'gemini' } })
    expect(list.textContent).toBe('No model by that name.')
  })
})
