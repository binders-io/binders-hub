// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../src/data/model'
import { Agents } from '../src/screens/Agents'
import { agent, hubState, me, mount, standInHub, standInRoute } from './harness'
import { defaultRunner } from '../../shared/work.ts'

// An agent's model from the hub's catalogue: Claude Code and OpenCode given any model the hub has that speaks their API,
// Claude Code a small one for its small jobs, saved after the rest of its settings, and said on its card.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
  window.localStorage.clear()
})

const owner = { ...me, role: 'owner' }
const claude: Agent = { ...agent, id: 'a1', name: 'Coder', provider: 'claude', runner: { ...defaultRunner, tool: 'claude' } }
const models = [
  { id: 'foundry/claude-sonnet-5-5', provider: 'foundry', name: 'claude-sonnet-5-5', label: 'claude-sonnet-5-5', jobs: ['chat'], api: 'anthropic', local: false, source: 'typed' },
  { id: 'foundry/claude-haiku-5-5', provider: 'foundry', name: 'claude-haiku-5-5', label: 'claude-haiku-5-5', jobs: ['chat'], api: 'anthropic', local: false, source: 'typed' },
  { id: 'foundry/DeepSeek-V4.1-Flash-1017', provider: 'foundry', name: 'DeepSeek-V4.1-Flash-1017', label: 'DeepSeek-V4.1-Flash-1017', jobs: ['chat'], api: 'openai-chat', local: false, source: 'typed' },
]

async function editing(agents: Agent[]) {
  standInHub(() => hubState({ agents }), owner)
  standInRoute('GET', '/api/inference', () => ({ providers: [], models }))
  const patched = standInRoute('PATCH', /^\/api\/agents\/a1$/, () => ({}))
  const given = standInRoute('PUT', '/api/agents/a1/model', () => ({ agent: {} }))
  await mount(<Agents />)
  fireEvent.click(within(screen.getByRole('heading', { name: 'Coder' }).closest('article')!).getByRole('button', { name: 'Edit' }))
  const dialog = (await screen.findByRole('dialog', { name: 'Edit Coder' })) as HTMLElement
  return { dialog, patched, given }
}

describe('an agent’s model from the hub', () => {
  it('offers Claude Code every chat model the hub has (it translates), with one for small jobs, and saves them', async () => {
    const { dialog, patched, given } = await editing([claude])
    fireEvent.click(within(dialog).getByRole('radio', { name: /^From the hub/ }))
    const list = await within(dialog).findByRole('list', { name: 'The hub’s models' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5', 'DeepSeek-V4.1-Flash-1017'])
    fireEvent.click(within(list).getByRole('button', { name: 'claude-sonnet-5-5' }))
    fireEvent.change(within(dialog).getByLabelText(/^For small jobs/), { target: { value: 'foundry/claude-haiku-5-5' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(given).toEqual([{ model: 'foundry/claude-sonnet-5-5', smallModel: 'foundry/claude-haiku-5-5' }]))
    expect(patched).toHaveLength(1)
  })

  it('asks for a model when From the hub is chosen with none, and saves nothing', async () => {
    const { dialog, patched, given } = await editing([claude])
    fireEvent.click(within(dialog).getByRole('radio', { name: /^From the hub/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    expect(await within(dialog).findByText('Choose a model from the hub, or another place for its model.')).toBeTruthy()
    expect([patched.length, given.length]).toEqual([0, 0])
  })

  it('takes the hub’s model away when its own sign-in is chosen again, and says the model on its card', async () => {
    const { dialog, given } = await editing([{ ...claude, model: 'foundry/claude-sonnet-5-5' }])
    expect(document.body.textContent).toContain('claude-sonnet-5-5 from the hub')
    expect(within(dialog).getByRole('radio', { name: /^From the hub/ }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(within(dialog).getByRole('radio', { name: /^Claude Code’s own/ }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(given).toEqual([{ model: '', smallModel: '' }]))
  })

  it('offers OpenCode every chat model too, with no small one', async () => {
    const { dialog } = await editing([{ ...claude, provider: 'other', runner: { ...defaultRunner, tool: 'opencode' } }])
    fireEvent.click(within(dialog).getByRole('radio', { name: /^From the hub/ }))
    const list = await within(dialog).findByRole('list', { name: 'The hub’s models' })
    expect(within(list).getAllByRole('button').map((b) => b.textContent)).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5', 'DeepSeek-V4.1-Flash-1017'])
    expect(within(dialog).queryByLabelText(/^For small jobs/)).toBeNull()
  })
})
