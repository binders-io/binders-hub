// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Me } from '../src/data/model'
import { StoreProvider, useHub } from '../src/data/store'
import { me, standInHub } from './harness'

// The page asks who you are before it draws anything (main.tsx): the store takes that answer and goes straight to the
// Binder's state, a trip to the hub sooner.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function Who() {
  const name = useHub((state) => state.me?.user.name)
  const cards = useHub((state) => state.cards.length)
  return <p>{name ?? 'nobody'} with {cards} cards</p>
}

const asked = () => (globalThis.fetch as unknown as { mock: { calls: [string][] } }).mock.calls.map(([url]) => url.split('?')[0])

describe('the store as the page starts', () => {
  it('takes who you are from the page and asks the hub only for the Binder', async () => {
    standInHub()
    // Only what this store reads of it.
    render(<StoreProvider me={me as unknown as Me}><Who /></StoreProvider>)
    expect(screen.getByText(/^You with/)).toBeTruthy()
    await waitFor(() => expect(screen.getByText('You with 2 cards')).toBeTruthy())
    expect(asked()).not.toContain('/api/me')
    expect(asked()).toContain('/api/state')
  })

  it('asks who you are first when the page didn’t', async () => {
    standInHub()
    render(<StoreProvider><Who /></StoreProvider>)
    await waitFor(() => expect(screen.getByText('You with 2 cards')).toBeTruthy())
    expect(asked().indexOf('/api/me')).toBeLessThan(asked().indexOf('/api/state'))
  })
})
