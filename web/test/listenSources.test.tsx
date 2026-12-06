// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import axe from 'axe-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hubState, me, mount, standInHub } from './harness'
import { Settings } from '../src/screens/Settings'
import type { ListenerView } from '../src/data/listen'

// Settings → Listeners, for a service (Slack, Microsoft Teams, text messages, email): how the hub hears it, the address
// to give it, the steps to set it up, its keys (typed in, said only to be set), and Check it.

const base = { binderId: 'b1', folder: 'Inbox', createdAt: 'then', createdBy: 'you', mode: 'watch' as const, from: 'anyone' as const }
const manifest = { features: { bot_user: { display_name: 'Binders' } }, settings: { event_subscriptions: { request_url: 'https://hub.test/webhooks/in/main/l5' } } }
const slack: ListenerView = { ...base, id: 'l5', name: 'Team chat', kind: 'slack', hearing: 'told', takes: 'all', address: 'https://hub.test/webhooks/in/main/l5', keys: [], manifest } as ListenerView

/** The hub with `listeners`, answering what Settings → Listeners asks, keys and checks too. `sent` has each request. */
function listenHub(listeners: ListenerView[], options: { mayManage?: boolean; check?: Record<string, unknown> } = {}) {
  const mayManage = options.mayManage ?? true
  standInHub(() => ({ ...hubState(), binders: [{ id: 'b1', name: 'Server' }] }), { ...me, role: mayManage ? 'owner' : 'member' })
  window.localStorage.setItem('binders-settings-part', 'listeners')
  const held = listeners.map((l) => ({ ...l }))
  const sent: { method: string; path: string; body?: Record<string, unknown> }[] = []
  const stand = globalThis.fetch
  const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const path = String(url).split('?')[0]
    if (!path.startsWith('/api/listen')) return stand(url, init)
    const method = init?.method ?? 'GET'
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined
    sent.push({ method, path, body })
    if (method === 'GET') return json({ listeners: mayManage ? held : held.map(({ keys: _keys, ...rest }) => rest), mayManage })
    if (method === 'POST' && path === '/api/listen') {
      const kind = body?.kind as ListenerView['kind']
      const told = body?.hearing !== 'asked'
      const made = { ...base, id: 'l9', name: String(body?.name), kind, folder: String(body?.folder), keys: [], ...(body?.hearing ? { hearing: body.hearing } : {}), ...(body?.mailbox ? { mailbox: { port: 993, folder: 'INBOX', ...(body.mailbox as object) } } : {}), ...(told ? { address: 'https://hub.test/webhooks/in/main/l9' } : {}) } as ListenerView
      held.push(made)
      return json({ listener: made, ...(kind === 'email' && told ? { secret: 'bnl_mail_secret' } : {}) })
    }
    const at = held.find((l) => path.startsWith(`/api/listen/${l.id}`))
    if (method === 'PUT' && path.endsWith('/keys') && at) {
      at.keys = [...new Set([...(at.keys ?? []), ...Object.keys(body ?? {})])].sort()
      return json({ keys: at.keys })
    }
    if (method === 'POST' && path.endsWith('/check') && at) {
      const answer = options.check ?? { ok: true, account: 'Acme on Slack' }
      if (answer.ok) at.account = answer.account as string
      else at.failing = answer.line as string
      return json({ ...answer, listener: at })
    }
    if (method === 'PUT' && at) { Object.assign(at, body); return json({ listener: at }) }
    return json({})
  }))
  return sent
}

const open = async (name: string) => {
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }))
  return within(screen.getByRole('dialog', { name }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.location.hash = ''
})

describe('a Slack listener’s settings', () => {
  it('give the address, the steps with an app made from the hub’s manifest, and the keys for how it hears', async () => {
    listenHub([slack])
    await mount(<Settings />)
    const dialog = await open('Team chat')
    expect(dialog.getByText('https://hub.test/webhooks/in/main/l5')).toBeTruthy()
    const create = dialog.getByRole('link', { name: /Create the Slack app/ }) as HTMLAnchorElement
    expect(create.href).toContain('https://api.slack.com/apps?new_app=1&manifest_json=')
    expect(JSON.parse(decodeURIComponent(create.href.split('manifest_json=')[1])).settings.event_subscriptions.request_url).toBe('https://hub.test/webhooks/in/main/l5')
    expect(dialog.getByText('/invite @Binders')).toBeTruthy()
    expect(dialog.getByLabelText('Signing secret')).toBeTruthy()
    expect(dialog.getByLabelText('Bot token')).toBeTruthy()
    expect(dialog.queryByLabelText('App-level token')).toBeNull()
    expect((dialog.getByRole('radio', { name: 'Everything said where it’s been added' }) as HTMLInputElement).checked).toBe(true)
  })

  it('saves only the keys typed, and says they’re set without showing them', async () => {
    const sent = listenHub([slack])
    await mount(<Settings />)
    const dialog = await open('Team chat')
    expect(dialog.getAllByText('Not set')).toHaveLength(2)
    fireEvent.change(dialog.getByLabelText('Signing secret'), { target: { value: 'shh-123' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Save keys' }))
    await waitFor(() => expect(dialog.getAllByText('Set')).toHaveLength(1))
    expect(sent.find((s) => s.path.endsWith('/keys'))).toEqual({ method: 'PUT', path: '/api/listen/l5/keys', body: { signingSecret: 'shh-123' } })
    expect((dialog.getByLabelText('Signing secret') as HTMLInputElement).value).toBe('')
    expect((dialog.getByLabelText('Signing secret') as HTMLInputElement).type).toBe('password')
  })

  it('checks its keys and says what they reach, or why they don’t', async () => {
    listenHub([slack])
    await mount(<Settings />)
    let dialog = await open('Team chat')
    fireEvent.click(dialog.getByRole('button', { name: 'Check it' }))
    expect(await dialog.findByText('Acme on Slack')).toBeTruthy()
    cleanup()
    vi.unstubAllGlobals()
    listenHub([slack], { check: { ok: false, line: 'Slack doesn’t take the bot token: copy it again from the app’s settings.' } })
    await mount(<Settings />)
    dialog = await open('Team chat')
    fireEvent.click(dialog.getByRole('button', { name: 'Check it' }))
    expect(await dialog.findByText(/Slack doesn’t take the bot token/)).toBeTruthy()
  })

  it('asks for the app-level token, and gives no address, when the hub keeps a line open instead', async () => {
    const sent = listenHub([slack])
    await mount(<Settings />)
    const dialog = await open('Team chat')
    fireEvent.click(dialog.getByRole('radio', { name: 'The hub keeps a line open' }))
    await waitFor(() => expect(sent.some((s) => s.method === 'PUT' && s.body?.hearing === 'asked')).toBe(true))
    expect(await dialog.findByLabelText('App-level token')).toBeTruthy()
    expect(dialog.queryByLabelText('Signing secret')).toBeNull()
  })

  it('shows no keys and no Check it to someone who can’t change it', async () => {
    listenHub([{ ...slack, account: 'Acme on Slack' }], { mayManage: false })
    await mount(<Settings />)
    const dialog = await open('Team chat')
    expect(dialog.getByText('Acme on Slack')).toBeTruthy()
    expect(dialog.queryByRole('button', { name: 'Check it' })).toBeNull()
    expect(dialog.queryByText('Keys')).toBeNull()
    expect(dialog.queryByText('How to set it up')).toBeNull()
  })
})

describe('adding a service', () => {
  it('reads a mailbox: it asks for the server and who signs in, then for the password', async () => {
    const sent = listenHub([])
    await mount(<Settings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add a listener/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Email/ }))
    const add = within(screen.getByRole('dialog', { name: 'Add a listener' }))
    fireEvent.change(add.getByLabelText('Name'), { target: { value: 'Support mail' } })
    fireEvent.click(add.getByRole('radio', { name: 'The hub reads a mailbox' }))
    const create = add.getByRole('button', { name: 'Create' }) as HTMLButtonElement
    expect(create.disabled).toBe(true)
    fireEvent.change(add.getByLabelText('IMAP server'), { target: { value: 'imap.example.com' } })
    fireEvent.change(add.getByLabelText(/^Signs in as/), { target: { value: 'support@example.com' } })
    expect(create.disabled).toBe(false)
    fireEvent.click(create)
    expect(await add.findByLabelText('Password')).toBeTruthy()
    expect(sent.find((s) => s.method === 'POST' && s.path === '/api/listen')!.body).toMatchObject({ kind: 'email', name: 'Support mail', hearing: 'asked', mailbox: { host: 'imap.example.com', user: 'support@example.com' } })
  })

  it('forwarded mail: its secret first, said once, then the steps for a mail service', async () => {
    listenHub([])
    await mount(<Settings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add a listener/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Email/ }))
    const add = within(screen.getByRole('dialog', { name: 'Add a listener' }))
    fireEvent.change(add.getByLabelText('Name'), { target: { value: 'Support mail' } })
    fireEvent.click(add.getByRole('button', { name: 'Create' }))
    expect(await add.findByText('bnl_mail_secret')).toBeTruthy()
    expect(add.getByText(/message\/rfc822/)).toBeTruthy()
    fireEvent.click(add.getByRole('button', { name: 'I’ve copied it' }))
    expect(await add.findByText(/Postmark:/)).toBeTruthy()
    expect(add.queryByText('bnl_mail_secret')).toBeNull()
  })

  it('Teams: straight to the steps, with the address to give it', async () => {
    listenHub([])
    await mount(<Settings />)
    fireEvent.click(await screen.findByRole('button', { name: /Add a listener/ }))
    fireEvent.click(await screen.findByRole('button', { name: /^Microsoft Teams/ }))
    const add = within(screen.getByRole('dialog', { name: 'Add a listener' }))
    expect(add.queryByText('How it connects')).toBeNull()
    fireEvent.change(add.getByLabelText('Name'), { target: { value: 'Teams' } })
    fireEvent.click(add.getByRole('button', { name: 'Create' }))
    expect(await add.findByText(/Create an outgoing webhook/)).toBeTruthy()
    expect(add.getByText('https://hub.test/webhooks/in/main/l9')).toBeTruthy()
    expect(add.getByLabelText('Security token')).toBeTruthy()
    // It's made: going back would make it again.
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull()
  })
})

describe('a service’s settings, for a screen reader', () => {
  it('give axe nothing to object to', async () => {
    listenHub([slack, { ...slack, id: 'l6', name: 'Support texts', kind: 'sms', hearing: 'asked', number: '+15550100123', failing: 'Twilio doesn’t take the auth token.' } as ListenerView])
    await mount(<Settings />)
    await open('Team chat')
    const quiet = { rules: { 'color-contrast': { enabled: false }, region: { enabled: false } } }
    const { violations } = await axe.run(screen.getByRole('dialog'), quiet)
    expect(violations.flatMap((v) => v.nodes.map((n) => `${v.id}: ${n.target.join(' ')}`))).toEqual([])
  })
})
