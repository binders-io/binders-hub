// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BrainPanel } from '../src/components/BrainPanel'

// Settings → Inference providers: a job, or one of the chat model's uses, given any model the hub has.

const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const models = [
  { id: 'lab/qwen3', provider: 'lab', name: 'qwen3', label: 'qwen3', jobs: ['chat'], api: 'openai-chat', local: true, source: 'listed' },
  { id: 'anthropic/claude-opus-5-5', provider: 'anthropic', name: 'claude-opus-5-5', label: 'claude-opus-5-5', jobs: ['chat'], api: 'anthropic', local: false, source: 'listed' },
  { id: 'lab/bge-m3', provider: 'lab', name: 'bge-m3', label: 'bge-m3', jobs: ['embeddings'], local: true, source: 'listed' },
]

function hub(brain: object) {
  const sent: { method: string; url: string; body?: unknown }[] = []
  let now: Record<string, unknown> = { provider: 'off', summarize: true, ...brain }
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (method !== 'GET') sent.push({ method, url, body })
    if (url === '/api/brain' && method === 'GET') return json({ brain: now, admin: true })
    if (url === '/api/brain' && method === 'PATCH') {
      const chosen = { ...(now as { models?: object }).models, ...body.models }
      now = { ...now, models: chosen, modelsInUse: Object.fromEntries(Object.entries(chosen).filter(([, id]) => id).map(([slot, id]) => [slot, String(id).split('/')[1]])) }
      return json({ brain: now })
    }
    if (url === '/api/brain/machines') return json({ machines: [], candidates: {}, latest: '0.15.0' })
    if (url === '/api/inference') return json({ providers: [], models })
    return json({})
  }))
  render(<BrainPanel />)
  return sent
}

describe('a job given any model the hub has', () => {
  it('offers the hub’s model every chat model in the catalogue, and uses the one pressed', async () => {
    const sent = hub({})
    fireEvent.click(await screen.findByRole('button', { name: /^The hub’s model: nothing yet/ }))
    const dialog = await screen.findByRole('dialog', { name: 'The hub’s model' })
    const list = await within(dialog).findByRole('list', { name: 'Models for The hub’s model' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['qwen3', 'claude-opus-5-5'])
    fireEvent.click(within(list).getByRole('button', { name: 'claude-opus-5-5' }))
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', url: '/api/brain', body: { models: { chat: 'anthropic/claude-opus-5-5' } } }]))
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Stop using it' }))
    await waitFor(() => expect(sent.at(-1)).toEqual({ method: 'PATCH', url: '/api/brain', body: { models: { chat: '' } } }))
  })

  it('keeps to the hub’s own network while Local AI only is on', async () => {
    hub({ localOnly: true })
    fireEvent.click(await screen.findByRole('button', { name: /^The hub’s model: nothing yet/ }))
    const list = await screen.findByRole('list', { name: 'Models for The hub’s model' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['qwen3'])
  })

  it('gives summing up its own model, and gives it back to the hub’s', async () => {
    const sent = hub({ models: {} })
    const rows = await screen.findByRole('list', { name: 'For each use' })
    expect(within(rows).getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Summing up: the hub’s model. Change it', 'Answering in Ask: the hub’s model. Change it', 'Talking: the hub’s model. Change it', 'First drafts: the hub’s model. Change it',
    ])
    fireEvent.click(within(rows).getByRole('button', { name: /^Summing up/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Summing up' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'qwen3' }))
    await waitFor(() => expect(sent).toEqual([{ method: 'PATCH', url: '/api/brain', body: { models: { summarize: 'lab/qwen3' } } }]))
    await waitFor(() => expect(within(rows).getByRole('button', { name: /^Summing up/ }).getAttribute('aria-label')).toBe('Summing up: qwen3. Change it'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Use the hub’s model' }))
    await waitFor(() => expect(sent.at(-1)).toEqual({ method: 'PATCH', url: '/api/brain', body: { models: { summarize: '' } } }))
  })
})
