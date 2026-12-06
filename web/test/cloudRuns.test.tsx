// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent } from '../src/data/model'
import { Agents } from '../src/screens/Agents'
import { ContextMenuHost } from '../src/components/ContextMenu'
import { agent, hubState, me, mount, standInHub } from './harness'

// Cloud runs on the Agents page: an agent set to work in the cloud shows where, and its runs as they go; its owner sets
// where its machines run.

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  window.localStorage.clear()
})

const owner = { ...me, role: 'owner' }
const cloudy: Agent = { ...agent, id: 'c1', name: 'Cloudy', owner: me.user.login, runner: { tool: 'claude', access: 'full', timeoutMinutes: 60, worktrees: true }, cloud: { on: true, size: 'large', most: 2 } }

/** The stand-in hub, with an agent's runs in its presence and the hub's backends, keeping what's posted to cloud settings. */
function standIn(agents: Agent[], runs: unknown[] = []) {
  standInHub(() => hubState({ agents }), owner)
  const hub = globalThis.fetch
  const saved: unknown[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    if (url.split('?')[0] === '/api/state') return json({ version: 1, state: hubState({ agents }), presence: { c1: { at: new Date().toISOString(), listening: false, runs } } })
    if (url === '/api/cloud') return json({ backends: [{ id: 'host:m1', kind: 'host', label: 'Studio (your machine)', ready: true }, { id: 'local', kind: 'local', label: 'This hub’s own machine', ready: true }], runs: [] })
    if (url === '/api/agents/c1/cloud') {
      saved.push(JSON.parse(String(init?.body)))
      return json({ agent: cloudy })
    }
    return hub(url, init)
  }))
  return { saved }
}

describe('an agent in the cloud', () => {
  it('shows where it works and its runs as they go, with no runner of its own to start', async () => {
    standIn([cloudy], [{ id: 'run-1', job: 'card-9', title: 'Add a health check', state: 'running', backend: 'host:m1', size: 'large', since: new Date().toISOString() }])
    await mount(<Agents />)
    const card = (await screen.findByRole('heading', { name: 'Cloudy' })).closest('article') as HTMLElement
    await waitFor(() => expect(within(card).getByText('Add a health check')).toBeTruthy())
    expect(within(card).getByText(/Working on a machine of yours m1/)).toBeTruthy()
    expect(within(card).getByText('In the cloud, large')).toBeTruthy()
    expect(within(card).queryByText('Its runner isn’t running.')).toBeNull()
  })

  it('says nothing runs between jobs when it has none', async () => {
    standIn([cloudy])
    await mount(<Agents />)
    const card = (await screen.findByRole('heading', { name: 'Cloudy' })).closest('article') as HTMLElement
    expect(within(card).getByText(/Nothing running: a machine starts when there’s work/)).toBeTruthy()
  })

  it('has its owner choose where its machines run, how big and how many at once', async () => {
    const plain: Agent = { ...cloudy, cloud: undefined, runsOn: 'studio' }
    const { saved } = standIn([plain])
    await mount(<><Agents /><ContextMenuHost /></>)
    // Where it works is on its card, and its ⋯ changes it, in words: no button there to read as where it runs.
    expect(await screen.findByText('On studio')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^(in the )?cloud/i })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'More for Cloudy' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Run its cards in the cloud…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Cloudy in the cloud' })
    await within(dialog).findByRole('option', { name: 'Studio (your machine)' })
    fireEvent.change(within(dialog).getByLabelText(/Runs on/), { target: { value: 'host:m1' } })
    fireEvent.change(within(dialog).getByLabelText(/Machine size/), { target: { value: 'small' } })
    fireEvent.change(within(dialog).getByLabelText(/At once/), { target: { value: '3' } })
    fireEvent.change(within(dialog).getByLabelText(/Before each job/), { target: { value: 'mise install && npm ci' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved.at(-1)).toEqual({ on: true, backend: 'host:m1', size: 'small', most: 3, minutes: null, setup: 'mise install && npm ci' }))
  })
})

describe('Settings → Cloud runners', () => {
  it('connects Azure in one paste: a region, its Cloud Shell opened, the line on the clipboard, and its steps as they go', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const posted: unknown[] = []
    let steps: { at: string; text: string }[] = []
    let state = 'waiting'
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds') return json({ clouds: [], backends: state === 'done' ? [{ id: 'azure:azure-eastus2', kind: 'azure', label: 'Azure Container Apps sessions (Azure eastus2)', ready: true }] : [] })
      if (url === '/api/cloud/regions') return json({ azure: [{ id: 'eastus2', name: 'East US 2' }, { id: 'westeurope', name: 'West Europe' }], aws: [{ id: 'eu-west-1', name: 'Europe (Ireland)' }], cloudflareToken: 'https://dash.cloudflare.com/profile/api-tokens?x', hubUrl: 'https://hub.example' })
      if (url === '/api/cloud/setup') {
        posted.push(JSON.parse(String(init?.body)))
        return json({ code: 'code-123456789012345678', command: 'echo H4sIAAAA | base64 -d | gunzip | bash', script: '#!/usr/bin/env bash\nREGION=westeurope', open: 'https://shell.azure.com/bash' })
      }
      if (url === '/api/cloud/setup/code-123456789012345678/paste') {
        posted.push(JSON.parse(String(init?.body)))
        return json({ ok: true })
      }
      if (url === '/api/cloud/setup/code-123456789012345678') return json({ code: 'code-123456789012345678', kind: 'azure', state, steps })
      return hub(url, init)
    }))
    const opened: string[] = []
    vi.stubGlobal('open', (href: string) => { opened.push(href); return null })
    const clipboard: string[] = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { clipboard.push(text) } }, configurable: true })
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('radio', { name: /Azure/ }))
    const region = await screen.findByLabelText('Region')
    await waitFor(() => expect((region as HTMLSelectElement).value).toBe('eastus2'))
    fireEvent.change(region, { target: { value: 'westeurope' } })
    // The hub reaches its machines unless asked otherwise; the other way names where they'd reach it.
    expect((screen.getByRole('radio', { name: /The hub reaches them/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByText(/A Container Apps job: nothing runs between jobs/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /Open Azure Cloud Shell/ }))
    expect(opened).toEqual(['https://shell.azure.com/bash'])
    await waitFor(() => expect(posted).toEqual([{ kind: 'azure', region: 'westeurope', reach: 'hub' }]))
    expect(await screen.findByText(/The line is on your clipboard: paste it in Azure Cloud Shell/)).toBeTruthy()
    expect(clipboard).toEqual(['echo H4sIAAAA | base64 -d | gunzip | bash'])
    expect(screen.getByText('See what it runs')).toBeTruthy()
    // A shell that can't reach the hub ends with a line to paste back.
    fireEvent.change(screen.getByPlaceholderText('binders-setup:…'), { target: { value: 'binders-setup:c2VhbGVk' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    await waitFor(() => expect(posted.at(-1)).toEqual({ line: 'binders-setup:c2VhbGVk' }))
    steps = [{ at: 'now', text: 'Making the session pool of binders-machine' }]
    state = 'running'
    expect(await screen.findByText('Making the session pool of binders-machine', {}, { timeout: 4000 })).toBeTruthy()
    steps = [...steps, { at: 'now', text: 'Connected: Azure is ready for cloud runs' }]
    state = 'done'
    expect(await screen.findByText('Azure Container Apps sessions (Azure eastus2)', {}, { timeout: 4000 })).toBeTruthy()
  })

  it('lists the Binder’s agents and where each works, and sends one to the cloud from there', async () => {
    standInHub(() => hubState({ agents: [{ ...cloudy, cloud: undefined, runsOn: 'studio' }] }), owner)
    const hub = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds') return json({ clouds: [], backends: [{ id: 'azure:azure-eastus2', kind: 'azure', label: 'Azure Container Apps sessions (Azure eastus2)', ready: true }] })
      if (url.startsWith('/api/cloud')) return json({ backends: [{ id: 'azure:azure-eastus2', kind: 'azure', label: 'Azure Container Apps sessions (Azure eastus2)', ready: true }], runs: [] })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    expect(await screen.findByText('On its own runner, studio')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /In the cloud…/ }))
    expect(await screen.findByRole('dialog', { name: 'Cloudy in the cloud' })).toBeTruthy()
  })

  it('sets Azure up as a Container Apps job whose machines reach the hub at its private address', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const posted: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds') return json({ clouds: [], backends: [] })
      if (url === '/api/cloud/regions') return json({ azure: [{ id: 'eastus2', name: 'East US 2' }], aws: [], hubUrl: 'https://hub.example', privateHubUrl: { azure: 'http://10.100.10.4:4400' } })
      if (url === '/api/cloud/setup') {
        posted.push(JSON.parse(String(init?.body)))
        return json({ code: 'code-123456789012345678', command: 'echo H4sI | base64 -d | gunzip | bash', open: 'https://shell.azure.com/bash' })
      }
      if (url === '/api/cloud/setup/code-123456789012345678') return json({ code: 'code-123456789012345678', kind: 'azure', state: 'waiting', steps: [] })
      return hub(url, init)
    }))
    vi.stubGlobal('open', () => null)
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('radio', { name: /Azure/ }))
    fireEvent.click(await screen.findByRole('radio', { name: /They reach the hub/ }))
    expect(screen.getByText(/A Container Apps job: nothing runs between jobs/)).toBeTruthy()
    const address = await screen.findByLabelText('The hub’s address, as they reach it')
    await waitFor(() => expect((address as HTMLInputElement).value).toBe('http://10.100.10.4:4400'))
    fireEvent.click(screen.getByRole('button', { name: /Open Azure Cloud Shell/ }))
    await waitFor(() => expect(posted).toEqual([{ kind: 'azure', region: 'eastus2', reach: 'machine', hubUrl: 'http://10.100.10.4:4400' }]))
  })

  it('connects Cloudflare from the token its page made, and makes a line for a machine of yours', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const posted: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds') return json({ clouds: [], backends: [] })
      if (url === '/api/cloud/regions') return json({ azure: [], aws: [], cloudflareToken: 'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=x' })
      if (url === '/api/cloud/cloudflare') {
        const body = JSON.parse(String(init?.body)) as { account?: string }
        posted.push(body)
        return json(body.account ? { code: 'cf-code-1234567890123456' } : { accounts: [{ id: 'a1', name: 'Acme' }, { id: 'a2', name: 'Side' }] })
      }
      if (url === '/api/cloud/setup/cf-code-1234567890123456') return json({ code: 'cf-code-1234567890123456', kind: 'cloudflare', state: 'running', steps: [{ at: 'now', text: 'Copying binders-machine into your Cloudflare registry' }] })
      if (url === '/api/brain/machines/command') return json({ install: 'curl -fsSL https://hub.example/install | sh -s -- add --token bnj_abc' })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('radio', { name: /Cloudflare/ }))
    expect((await screen.findByRole('link', { name: /Create the token/ })).getAttribute('href')).toBe('https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=x')
    fireEvent.change(screen.getByLabelText(/Paste it/), { target: { value: 'cf-token-abcdefghijklmnopqrstuvwxyz' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    fireEvent.change(await screen.findByLabelText('Which account'), { target: { value: 'a2' } })
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }))
    expect(await screen.findByText('Copying binders-machine into your Cloudflare registry', {}, { timeout: 4000 })).toBeTruthy()
    expect(posted).toEqual([{ token: 'cf-token-abcdefghijklmnopqrstuvwxyz', reach: 'hub' }, { token: 'cf-token-abcdefghijklmnopqrstuvwxyz', reach: 'hub', account: 'a2' }])
    fireEvent.click(screen.getByRole('radio', { name: /A machine of yours/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Make the line' }))
    expect(await screen.findByText('curl -fsSL https://hub.example/install | sh -s -- host --token bnj_abc')).toBeTruthy()
    expect(screen.getByText(/Waiting for it to link/)).toBeTruthy()
  })

  it('has the hub dial a machine of yours that can’t reach it: the line, then its pairing line pasted back', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const posted: unknown[] = []
    let dialed: unknown[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url === '/api/cloud/clouds') return json({ clouds: [], backends: [] })
      if (url === '/api/brain/dialed' && init?.method === 'POST') {
        posted.push(JSON.parse(String(init.body)))
        dialed = [{ id: 'd1', name: 'Studio', addresses: ['100.64.0.7'], port: 4410, open: false }]
        return json({ machine: dialed[0] })
      }
      if (url === '/api/brain/dialed') return json({ machines: dialed })
      if (url === '/api/brain/machines/command') return json({ install: 'curl -fsSL https://hub.example/install | sh -s -- add --token bnj_abc', listen: 'echo H4sI | base64 -d | gunzip | sh -s -- host --listen 4410 --token bnj_abc' })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('radio', { name: /A machine of yours/ }))
    fireEvent.click(await screen.findByRole('radio', { name: /The hub reaches it/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Make the line' }))
    expect(await screen.findByText('echo H4sI | base64 -d | gunzip | sh -s -- host --listen 4410 --token bnj_abc')).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText('binders-host:…'), { target: { value: 'binders-host:eyJ2IjoxfQ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Dial it' }))
    await waitFor(() => expect(posted).toEqual([{ line: 'binders-host:eyJ2IjoxfQ' }]))
    expect(await screen.findByText(/Dialing it/)).toBeTruthy()
    expect(await screen.findByText('The hub dials it at 100.64.0.7, port 4410', {}, { timeout: 4000 })).toBeTruthy()
  })
})

describe('Settings → Cloud runners: removing a cloud', () => {
  const aws = { id: 'aws:aws-us-east-1', kind: 'aws', name: 'AWS us-east-1', region: 'us-east-1', addedBy: 'boss', ready: true }
  const backend = { id: 'aws:aws-us-east-1', kind: 'aws', label: 'AWS Lambda MicroVMs (AWS us-east-1)', ready: true }

  it('cleans up in the cloud too: the line for its own shell, its steps, and the cloud gone when it’s done', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const asked: string[] = []
    let removing: string | undefined
    let state = 'waiting'
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url.startsWith('/api/cloud/clouds')) asked.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/cloud/clouds') return json(state === 'done' ? { clouds: [], backends: [] } : removing ? { clouds: [{ ...aws, removing }], backends: [] } : { clouds: [aws], backends: [backend] })
      if (url === '/api/cloud/clouds/aws%3Aaws-us-east-1/teardown') {
        removing = 'now'
        return json({ code: 'td-code-12345678901234567', command: 'echo H4sITEAR | base64 -d | gunzip | bash', script: '#!/usr/bin/env bash\nKEEP_IAM=0', open: 'https://us-east-1.console.aws.amazon.com/cloudshell/home?region=us-east-1' })
      }
      if (url === '/api/cloud/setup/td-code-12345678901234567') return json({ code: 'td-code-12345678901234567', kind: 'aws', state, steps: state === 'waiting' ? [] : [{ at: 'now', text: 'Deleting the bucket binders-runs-123456789012-us-east-1' }, ...(state === 'done' ? [{ at: 'now', text: 'Done: what Binders made in AWS is deleted, and the hub has forgotten the cloud' }] : [])] })
      if (url === '/api/cloud/regions') return json({})
      if (url.startsWith('/api/cloud')) return json({ backends: [], runs: [], live: [], paused: [] })
      return hub(url, init)
    }))
    const opened: string[] = []
    vi.stubGlobal('open', (href: string) => { opened.push(href); return null })
    const clipboard: string[] = []
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { clipboard.push(text) } }, configurable: true })
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('button', { name: /Remove…/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove AWS us-east-1' })
    expect(within(dialog).getByText(/the MicroVM image of binders-machine, its network connector/)).toBeTruthy()
    expect(within(dialog).getByText(/Nothing in it is deleted/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: /Open AWS CloudShell with the line/ }))
    expect(await within(dialog).findByText('echo H4sITEAR | base64 -d | gunzip | bash')).toBeTruthy()
    expect(clipboard).toEqual(['echo H4sITEAR | base64 -d | gunzip | bash'])
    expect(opened).toEqual(['https://us-east-1.console.aws.amazon.com/cloudshell/home?region=us-east-1'])
    expect(asked).toContain('POST /api/cloud/clouds/aws%3Aaws-us-east-1/teardown')
    expect(within(dialog).getByRole('button', { name: 'Finish removing it' })).toBeTruthy()
    expect(within(dialog).queryByText(/Only forget it here/)).toBeNull()
    state = 'running'
    expect(await within(dialog).findByText('Deleting the bucket binders-runs-123456789012-us-east-1', {}, { timeout: 4000 })).toBeTruthy()
    state = 'done'
    expect(await within(dialog).findByText(/the hub has forgotten the cloud/, {}, { timeout: 4000 })).toBeTruthy()
    await waitFor(() => expect(asked.filter((a) => a === 'GET /api/cloud/clouds').length).toBeGreaterThan(1))
    expect(asked.some((a) => a.startsWith('DELETE'))).toBe(false)
  })

  it('only forgets it here, after asking, and says what stays in the cloud', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url.startsWith('/api/cloud/clouds')) asked.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/cloud/clouds') return json({ clouds: [aws], backends: [backend] })
      if (url === '/api/cloud/clouds/aws%3Aaws-us-east-1') return json({ removed: true })
      if (url.startsWith('/api/cloud')) return json({ backends: [], runs: [], live: [], paused: [] })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    fireEvent.click(await screen.findByRole('button', { name: /Remove…/ }))
    const dialog = await screen.findByRole('dialog', { name: 'Remove AWS us-east-1' })
    expect(within(dialog).getByText(/the roles and the hub’s IAM user with its keys stay/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Only forget it here' }))
    expect(asked.some((a) => a.startsWith('DELETE'))).toBe(false)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Forget it here only? Press again' }))
    await waitFor(() => expect(asked).toContain('DELETE /api/cloud/clouds/aws%3Aaws-us-east-1'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('shows a cloud being removed, which takes no runs, and keeps it if asked', async () => {
    standInHub(() => hubState({ agents: [] }), owner)
    const hub = globalThis.fetch
    const asked: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
      if (url.startsWith('/api/cloud/clouds')) asked.push(`${init?.method ?? 'GET'} ${url}`)
      if (url === '/api/cloud/clouds') return json({ clouds: [{ ...aws, removing: '2026-11-30T10:00:00.000Z' }], backends: [] })
      if (url === '/api/cloud/clouds/aws%3Aaws-us-east-1/keep') return json({ cloud: aws })
      if (url.startsWith('/api/cloud')) return json({ backends: [], runs: [], live: [], paused: [] })
      return hub(url, init)
    }))
    const { Clouds } = await import('../src/screens/settings/Clouds')
    await mount(<Clouds />)
    expect(await screen.findByText('Being removed')).toBeTruthy()
    expect(screen.getByText(/no runs go to it while it’s being removed/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }))
    await waitFor(() => expect(asked).toContain('POST /api/cloud/clouds/aws%3Aaws-us-east-1/keep'))
  })
})
