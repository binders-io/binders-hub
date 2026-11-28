// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { agent, card, hubState, mount, settle, standInHub, standInRoute } from './harness'
import App from '../src/App'

// A card's “Give it to”: each choice a picture and its words, and an MCP client given it by the name it goes by.

afterEach(() => cleanup())

const opened = async () => {
  standInHub(() => hubState({ agents: [{ ...agent, name: 'Builder' }], cards: [card('c1', 'ready', { title: 'Fix the login' })] }))
  window.history.replaceState({ appDepth: 0 }, '', '#/work/c1')
  await mount(<App />)
  await settle(100)
  await screen.findByRole('heading', { level: 1, name: 'Fix the login' })
  fireEvent.click(screen.getByRole('button', { name: /Any agent/ }))
  return screen.getByRole('listbox', { name: 'Give it to' })
}

describe('giving a card to an MCP client by name', () => {
  it('keeps each choice’s picture apart from its words, so only the words take the row', async () => {
    const menu = await opened()
    for (const option of within(menu).getAllByRole('option')) {
      const words = option.querySelectorAll(':scope > .agent-menu-text')
      expect(words, option.textContent ?? '').toHaveLength(1)
      expect(option.firstElementChild?.classList.contains('agent-menu-text')).toBe(false)
    }
  })

  it('takes the name typed in its row, and gives the card to it', async () => {
    const menu = await opened()
    const saved = standInRoute('PUT', '/api/cards/c1/meant-for-name', () => ({}))
    fireEvent.click(within(menu).getByRole('option', { name: /An MCP client, by name/ }))
    const box = within(menu).getByRole('textbox', { name: 'The MCP client’s name' })
    expect(box.classList.contains('input')).toBe(true)
    const give = within(menu).getByRole('button', { name: 'Give' }) as HTMLButtonElement
    expect(give.disabled).toBe(true)
    fireEvent.change(box, { target: { value: '  Cursor ' } })
    fireEvent.click(give)
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0]).toEqual({ name: 'Cursor' })
    expect(screen.queryByRole('listbox', { name: 'Give it to' })).toBeNull()
  })
})
