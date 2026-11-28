import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir, hostname } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { UnauthorizedError, type OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js'
import { cliArgs } from '../../shared/agentCli.ts'
import { runnerVersion } from '../../shared/agents.ts'
import { personHelp, personVerb } from '../../shared/personCli.ts'

// The binders command a person runs in their own terminal: Binders' person tools (hub/src/mcpPerson.ts), one verb each
// (shared/personCli.ts), as an MCP client of the hub signed in as them. `binders login` signs in the way any MCP client
// does: it registers itself with the hub's OAuth server, opens the browser at the hub's Allow page, and takes the code
// back on a loopback address of its own (RFC 8252). The tokens are kept in a file only this user can read, and renewed
// as they run out.

const home = () => process.env.BINDERS_HOME ?? join(homedir(), '.binders')
const dir = () => join(home(), 'person')
/** Which hub, and which of its Binders, the person's commands go to unless they say. */
const defaultFile = () => join(dir(), 'default.json')
const keyOf = (mcpUrl: string) => new URL(mcpUrl).host.replace(/[^\w.-]/g, '_') + new URL(mcpUrl).pathname.replace(/\/mcp\/?$/, '').replace(/[^\w.-]/g, '_')
const fileOf = (mcpUrl: string) => join(dir(), `${keyOf(mcpUrl)}.json`)

interface Kept {
  mcpUrl: string
  client?: OAuthClientInformationMixed
  tokens?: OAuthTokens
  verifier?: string
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T
  } catch {
    return undefined
  }
}

async function writePrivate(path: string, value: unknown) {
  await mkdir(dir(), { recursive: true, mode: 0o700 })
  await writeFile(path, JSON.stringify(value, null, 2), { mode: 0o600 })
  await chmod(path, 0o600)
}

/** The hub's MCP address for a hub and, when named, one of its Binders. */
export function mcpUrlOf(hub: string, binder?: string) {
  const base = hub.replace(/\/$/, '')
  return binder ? `${base}/${encodeURIComponent(binder)}/mcp` : `${base}/mcp`
}

/**
 * The person's sign-in, kept in their file. `redirect` is the loopback address a login listens on; without one (any
 * other command), a hub asking to sign in again is told to the person, not opened.
 */
class Login implements OAuthClientProvider {
  private kept: Kept
  private file: string
  private redirect?: string
  private open?: (url: URL) => void
  private expectedState = randomBytes(16).toString('hex')
  constructor(kept: Kept, file: string, redirect?: string, open?: (url: URL) => void) {
    this.kept = kept
    this.file = file
    this.redirect = redirect
    this.open = open
  }
  // Always a loopback address: the SDK takes a provider without one for a client that never asks a person, and then
  // doesn't renew its token. Outside a login nothing listens there; a sign-in that ran out is told to the person.
  get redirectUrl() {
    return this.redirect ?? 'http://127.0.0.1/callback'
  }
  get clientMetadata(): OAuthClientMetadata {
    return { client_name: `binders command on ${hostname().replace(/\.local$/, '')}`, redirect_uris: [this.redirect ?? 'http://127.0.0.1/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }
  }
  state() {
    return this.expectedState
  }
  clientInformation() {
    return this.kept.client
  }
  async saveClientInformation(client: OAuthClientInformationMixed) {
    this.kept.client = client
    await writePrivate(this.file, this.kept)
  }
  tokens() {
    return this.kept.tokens
  }
  async saveTokens(tokens: OAuthTokens) {
    this.kept.tokens = tokens
    await writePrivate(this.file, this.kept)
  }
  redirectToAuthorization(url: URL) {
    if (!this.open) throw new Error('Your sign-in to this hub ran out: binders login again.')
    this.open(url)
  }
  async saveCodeVerifier(verifier: string) {
    this.kept.verifier = verifier
    await writePrivate(this.file, this.kept)
  }
  codeVerifier() {
    if (!this.kept.verifier) throw new Error('No sign-in was started here: binders login.')
    return this.kept.verifier
  }
  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    if (scope === 'all' || scope === 'client') this.kept.client = undefined
    if (scope === 'all' || scope === 'tokens') this.kept.tokens = undefined
    if (scope === 'all' || scope === 'verifier') this.kept.verifier = undefined
    await writePrivate(this.file, this.kept)
  }
}

/** Opens a page in the person's browser, as their system does. */
function openInBrowser(url: string) {
  const [command, args] = process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]]
  try {
    spawn(command, args, { stdio: 'ignore', detached: true }).unref()
  } catch {
    // The address is printed too.
  }
}

/** Listens on a free loopback port for the hub's answer: the code, once, with the state it was sent. */
async function listenForCode(state: () => string): Promise<{ redirect: string; code: Promise<string>; close: () => void }> {
  let server: Server | undefined
  let settle: { resolve: (code: string) => void; reject: (error: Error) => void } | undefined
  const code = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
  server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      response.writeHead(404).end()
      return
    }
    const page = (text: string) => response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><meta charset="utf-8"><title>Binders</title><body style="font-family: system-ui, sans-serif; max-width: 30rem; margin: 4rem auto">${text}</body>`)
    if (url.searchParams.get('state') !== state()) {
      page('<p>That sign-in wasn’t started by this binders command. Run <code>binders login</code> again.</p>')
      settle?.reject(new Error('The hub answered a sign-in this command didn’t start.'))
      return
    }
    const error = url.searchParams.get('error')
    const got = url.searchParams.get('code')
    if (error || !got) {
      page(`<p>Not signed in: ${(url.searchParams.get('error_description') ?? error ?? 'no code').replace(/[<>&]/g, '')}.</p>`)
      settle?.reject(new Error(`The hub didn’t sign you in: ${url.searchParams.get('error_description') ?? error ?? 'no code'}.`))
      return
    }
    page('<p>Signed in. You can close this tab and go back to your terminal.</p>')
    settle?.resolve(got)
  })
  await new Promise<void>((done) => server!.listen(0, '127.0.0.1', () => done()))
  const port = (server.address() as { port: number }).port
  const timer = setTimeout(() => settle?.reject(new Error('No sign-in within 5 minutes: binders login again.')), 5 * 60_000)
  return { redirect: `http://127.0.0.1:${port}/callback`, code, close: () => { clearTimeout(timer); server?.close() } }
}

/** The hub and Binder a command goes to: its flags, else what the last login said. */
async function target(named: { hub?: string; binder?: string }) {
  const saved = await readJson<{ hub?: string; binder?: string }>(defaultFile())
  const hub = named.hub ?? process.env.BINDERS_URL ?? saved?.hub
  if (!hub) throw new Error('Which hub? binders login --hub https://your-hub first.')
  return mcpUrlOf(hub, named.binder ?? (named.hub ? undefined : saved?.binder))
}

/** Signs in to a hub as the person: the browser's Allow page, the code back here, the tokens kept. */
export async function login(named: { hub?: string; binder?: string }, print: (line: string) => void, open: (url: string) => void = openInBrowser) {
  const mcpUrl = await target(named)
  const file = fileOf(mcpUrl)
  const kept: Kept = { mcpUrl }
  let provider: Login | undefined
  const listening = await listenForCode(() => provider!.state())
  provider = new Login(kept, file, listening.redirect, (url) => {
    print(`Opening ${url.origin} to sign you in. If no browser opens, go to:\n${url.toString()}`)
    open(url.toString())
  })
  try {
    const first = new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: provider })
    const client = new Client({ name: 'binders', version: runnerVersion })
    try {
      await client.connect(first)
    } catch (error) {
      if (!(error instanceof UnauthorizedError)) throw error
      await first.finishAuth(await listening.code)
      await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: new Login(kept, file) }))
    }
    const me = await callOn(client, 'whoami', {})
    await client.close()
    await writePrivate(defaultFile(), { hub: new URL(mcpUrl).origin, ...(named.binder ? { binder: named.binder } : {}) })
    return me
  } finally {
    listening.close()
  }
}

async function callOn(client: Client, tool: string, args: Record<string, unknown>) {
  const result = (await client.callTool({ name: tool, arguments: args })) as { content: { text: string }[]; isError?: boolean }
  const text = result.content.map((c) => c.text ?? '').join('\n')
  if (result.isError) throw new Error(text)
  return text
}

/** One of the person's tools, with the kept sign-in. */
export async function call(named: { hub?: string; binder?: string }, tool: string, args: Record<string, unknown>) {
  const mcpUrl = await target(named)
  const kept = await readJson<Kept>(fileOf(mcpUrl))
  if (!kept?.tokens) throw new Error(`You’re not signed in to ${new URL(mcpUrl).origin} from here: binders login${named.hub ? ` --hub ${named.hub}` : ''}.`)
  const client = new Client({ name: 'binders', version: runnerVersion })
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl), { authProvider: new Login(kept, fileOf(mcpUrl)) }))
  } catch (error) {
    if (error instanceof UnauthorizedError) throw new Error('Your sign-in to this hub ran out: binders login again.')
    throw error
  }
  try {
    return await callOn(client, tool, args)
  } finally {
    await client.close().catch(() => undefined)
  }
}

/** Whether a word after `binders` is one of the person's commands. */
export const isPersonCommand = (word: string | undefined) => !!word && (word === 'login' || word === 'logout' || !!personVerb(word))

/** `binders login`, `binders logout` and the person's verbs, from argv after `binders`. */
export async function personCommand(argv: string[], print: (line: string) => void = console.log, complain: (line: string) => void = console.error): Promise<number> {
  const [verb, ...rest] = argv
  // --hub and --binder are the command's, wherever they are: the rest is the verb's.
  const named: { hub?: string; binder?: string } = {}
  const words: string[] = []
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--hub' && rest[i + 1] !== undefined) named.hub = rest[++i]
    else if (rest[i] === '--in' && rest[i + 1] !== undefined) named.binder = rest[++i]
    else words.push(rest[i])
  }
  try {
    if (verb === 'login') {
      const me = await login(named, print)
      print(`Signed in. ${pretty(me).split('\n').slice(0, 3).join(' ').slice(0, 200)}`)
      return 0
    }
    if (verb === 'logout') {
      await rm(fileOf(await target(named)), { force: true })
      print('Signed out here. The connection stays on the hub until you stop it there (Your account).')
      return 0
    }
    const entry = personVerb(verb)!
    print(pretty(await call(named, entry.tool, cliArgs(entry, words))))
    return 0
  } catch (error) {
    complain((error as Error).message)
    return 1
  }
}

const pretty = (text: string) => {
  try {
    return JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    return text
  }
}

export const personUsage = `Your binders, from this terminal, as you (sign in once with binders login):

  binders login --hub URL           sign in to a hub through your browser (--in BINDER for one Binder of it)
  binders logout                    forget the sign-in here
${personHelp()}

  --hub URL and --in BINDER on any of them reach another hub, or one Binder of it (acme, say); --binder is a
  binder inside it, as the tools name one.`
