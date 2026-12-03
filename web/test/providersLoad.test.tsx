import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, screen } from '@testing-library/react'
import { InferenceProviders } from '../src/components/InferenceProviders'
import { mount, standInHub } from './harness'

// The providers' list says when it couldn't be had, and why, rather than looking as though it's still on its way.

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

/** The stand-in hub, with /api/inference answering as given. */
function inference(answer: () => Response) {
  standInHub()
  const usual = globalThis.fetch as unknown as (url: string, init?: RequestInit) => Promise<Response>
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url === '/api/inference' ? answer() : usual(url, init))))
}
const said = (status: number, error: string) => () => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } })

describe('the providers, when they can’t be had', () => {
  it('says the hub doesn’t keep them when it turns the question down, with nothing to try again', async () => {
    inference(said(422, 'This hub keeps no inference providers.'))
    await mount(<InferenceProviders admin manager />)
    expect(await screen.findByText('Not on this hub')).toBeTruthy()
    expect(screen.getByText('This hub keeps no inference providers.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
  })

  it('says it couldn’t load them when the hub fails, and tries again on asking', async () => {
    let calls = 0
    inference(() => (++calls === 1 ? said(500, 'Something broke.')() : new Response(JSON.stringify({ providers: [], models: [] }), { headers: { 'content-type': 'application/json' } })))
    await mount(<InferenceProviders admin manager />)
    expect(await screen.findByText('Couldn’t load the providers')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findByText('No providers yet')).toBeTruthy()
  })
})
