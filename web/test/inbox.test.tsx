// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { card, hubState, mount, settle, standInHub } from './harness'
import { InboxButton } from '../src/components/InboxButton'

// The inbox in the top bar: how many things wait on you, and the list of them a press away.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the inbox', () => {
  it('counts what waits on you, and opens the list of it', async () => {
    standInHub(() => hubState({ cards: [card('c1', 'blocked', { title: 'Which way?', agentId: 'a1', needsYou: 'Left or right?' })] }))
    await mount(<InboxButton binder="all" />)
    await settle(50)
    const button = screen.getByRole('button', { name: /^Inbox: 1 waiting on you/ })
    fireEvent.click(button)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByRole('region', { name: 'Waiting on you' }).textContent).toContain('Which way?')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('region', { name: 'Waiting on you' })).toBeNull()
  })

  it('says when nothing waits', async () => {
    standInHub(() => hubState({ cards: [] }))
    await mount(<InboxButton binder="all" />)
    await settle(50)
    expect(screen.getByRole('button', { name: 'Inbox: nothing waits on you' })).toBeTruthy()
  })
})
