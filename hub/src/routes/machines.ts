import { readFile } from 'node:fs/promises'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { sharedFileMost } from '../../../shared/sharedTree.ts'
import { mcpServer } from '../mcp.ts'
import { personServer } from '../mcpPerson.ts'
import { verify } from '../webhooks.ts'
import { handleWebhook } from '../jira.ts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Context } from './context.ts'

// What machines reach: the runner and its installer, agents and people over MCP, and GitHub's webhooks.

export async function machineRoutes(app: FastifyInstance, context: Context) {
  const { spaces, auth, options, backFor, isAdmin, namedAdmin, mayAddAgents } = context
  // The runner, as one file to download: code, no secrets, so no sign-in needed.
  app.get('/runner/binders-runner.mjs', async (_request, reply) => {
    try {
      const file = await readFile(new URL('../../../runner/dist/binders-runner.mjs', import.meta.url))
      return reply.type('text/javascript; charset=utf-8').header('cache-control', 'no-cache').send(file)
    } catch {
      return reply.code(404).type('text/plain').send('The runner isn’t built on this hub: run "npm run build" in runner/.')
    }
  })

  // The installer: the runner and its `binders` command on this machine, then `binders` with what's passed, so one line
  // sets an agent up in the background: curl -fsSL <hub>/install | sh -s -- add --token bnd_… --workspace ~/code/app, or
  // a whole machine from the Agents page's line: curl -fsSL <hub>/install | sh -s -- join bnj_…
  app.get('/install', async (_request, reply) => reply.type('text/plain; charset=utf-8').header('cache-control', 'no-cache').send(installer(options.publicUrl)))
  app.get('/install.ps1', async (_request, reply) => reply.type('text/plain; charset=utf-8').header('cache-control', 'no-cache').send(windowsInstaller(options.publicUrl)))

  // MCP for agents and people ----------------------------------------------------------------------------------------

  /** The binder a request names, for /<binder>/mcp: the one its path says, or none for the hub's /mcp. */
  const namedSpace = (request: FastifyRequest) => (request.params as { space?: string }).space

  /** A 401 that tells an MCP client where to sign in: the hub's OAuth server, for a person token. */
  const unauthorized = (reply: FastifyReply, request: FastifyRequest) => {
    const named = namedSpace(request)
    const metadata = new URL(`/.well-known/oauth-protected-resource${named ? `/${named}/mcp` : ''}`, options.publicUrl).toString()
    return reply.code(401).header('www-authenticate', `Bearer realm="binders", resource_metadata="${metadata}"`).send({ jsonrpc: '2.0', error: { code: -32001, message: 'This hub doesn’t know that token. An agent uses the token from its Agents page; a person connects with OAuth, through the browser.' }, id: null })
  }

  /**
   * A token set by hand in a client's settings that can't work here. A 403, never a 401: mcp-remote sends its --header
   * over whatever token signing in gets it, so a 401 has it ask its person to allow it again and again, and get nowhere.
   */
  const setByHand = (reply: FastifyReply, message: string) => reply.code(403).send({ jsonrpc: '2.0', error: { code: -32001, message }, id: null })
  const agentStale = 'This agent’s token was replaced or revoked. Copy a new one from the Agents page into this client’s settings.'

  /** Runs one MCP server for this request: stateless, a server per call. */
  const serve = async (request: FastifyRequest, reply: FastifyReply, server: ReturnType<typeof mcpServer>) => {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    reply.hijack()
    reply.raw.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(request.raw, reply.raw, request.body)
  }

  const mcp = async (request: FastifyRequest, reply: FastifyReply) => {
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? '')?.[1]
    const named = namedSpace(request)
    // An agent's token: the runner's, for work it takes. A token made before the hub held several Binders is the first's.
    const agent = await auth.agentFor(token)
    if (agent) {
      // The agent's token is proof enough to start its Binder, if it's a personal one nothing has needed yet.
      const space = await spaces.start(agent.space ?? spaces.list()[0]?.id ?? '')
      if (space && named && named !== space.id) return setByHand(reply, 'This agent’s token is for another binder.')
      const there = space?.hub.state.agents.find((a) => a.id === agent.id && !a.revoked)
      if (!space || !there) return setByHand(reply, agentStale)
      // An agent acts with its owner's reach, which for a reader is none that changes anything.
      if (spaces.roleOf(space.id, there.owner) === 'reader') return setByHand(reply, `@${there.owner} can only read this binder, so ${there.name} can’t work in it. Ask one of its owners to let them change it, or set the agent up again under someone who can.`)
      // Its token speaks as its owner's agent, so only while its owner is in the Binder (one with no members is open to
      // everyone), or is one of the hub's named admins and it has no owner.
      if (!spaces.roleFor(space.id, there.owner, namedAdmin(there.owner))) return setByHand(reply, `@${there.owner} isn’t in this binder any more, so ${there.name} can’t work in it. Ask one of its owners to add them back, or set the agent up again under someone who is in it.`)
      return serve(request, reply, mcpServer(space.hub, space.actions, agent.id, { issueToken: (id) => auth.issueAgentToken(id, space.id), publicUrl: options.publicUrl, mayAdd: mayAddAgents }, space.jira, agent.run))
    }
    if (token?.startsWith('bnd_')) return setByHand(reply, agentStale)
    // A person's token: signed in through OAuth, acting as themselves in the binder the connection is for.
    const person = await auth.personFor(token)
    // An app's token is for /api: only a token made for MCP is a connection to a binder.
    if (person && person.kind !== 'mcp') return setByHand(reply, 'This token is an app’s, for the API. Take it out of this client’s settings to connect through the browser.')
    if (!person && (await auth.stoppedByHand(token))) return setByHand(reply, 'This token was stopped. Take it out of this client’s settings to connect through the browser, or make a new one.')
    if (!person) return unauthorized(reply, request)
    const mine = spaces.forPerson(person.user.login, isAdmin(person.user.login))
    // A connection is for the Binders the person allowed, and only while they're in them. It never moves to another, as
    // every binder's log calls its binder the same: a client that was removed from one would write in the next one
    // without knowing. Reached at one Binder's address, it works in that one alone.
    const refused = (message: string) => reply.code(403).send({ jsonrpc: '2.0', error: { code: -32002, message }, id: null })
    const allowed = person.spaces ?? (person.space ? [person.space] : [])
    if (named && !allowed.includes(named)) return refused(`This connection is for another binder. To use ${named}, connect to its address and allow it.`)
    const reached = mine.filter((s) => (named ? s.info.id === named : allowed.includes(s.info.id)))
    if (!reached.length) return refused(`@${person.user.login} isn’t in ${allowed.length > 1 ? 'any of the binders' : 'the binder'} this connection is for.`)
    // Started now, those of theirs that nothing has needed yet: the connection is theirs and for these Binders.
    const started = await Promise.all(reached.map((s) => spaces.start(s.info.id)))
    const places = reached.flatMap((s, i) => {
      const space = started[i]
      return space ? [{ id: s.info.id, name: s.info.name, role: s.role, hub: space.hub, actions: space.actions, brain: space.brain }] : []
    })
    if (!places.length) return unauthorized(reply, request)
    // Heard from: this client is available to its person in each binder it reaches, on the Network.
    for (const place of places) place.hub.clientSeen(person.user.login, person.app)
    return serve(request, reply, personServer(places, { login: person.user.login, name: person.user.name }, context.brainSettings ? { settings: context.brainSettings, url: context.webUrl } : undefined))
  }
  // The hub's own, for an agent's token and a person's; and a binder's, for a person connecting to one binder. A runner's
  // sync of a shared tree can carry one file of up to sharedFileMost characters, which JSON and UTF-8 can make longer.
  const mcpBody = { bodyLimit: 4 * sharedFileMost }
  app.post('/mcp', mcpBody, mcp)
  app.post('/:space/mcp', mcpBody, mcp)
  const notHere = async (_request: FastifyRequest, reply: FastifyReply) => reply.code(405).header('allow', 'POST').send({ error: 'This MCP server answers POST.' })
  app.get('/mcp', notHere)
  app.delete('/mcp', notHere)
  app.get('/:space/mcp', notHere)
  app.delete('/:space/mcp', notHere)

  // Jira's webhook, for this binder: its secret in the query string, which the hub's log leaves out.
  app.post('/webhooks/jira/:space', async (request, reply) => {
    const { space } = request.params as { space: string }
    const { secret } = request.query as { secret?: unknown }
    const binder = spaces.get(space)
    const jira = binder?.jira
    if (!binder || !jira || !binder.jiraIssues || typeof secret !== 'string' || !(await jira.knowsSecret(secret))) return reply.code(404).send({ error: 'No such Jira webhook.' })
    const body = request.body as Record<string, unknown> | undefined
    if (!body || typeof body !== 'object') return reply.code(400).send({ error: 'A Jira webhook posts JSON.' })
    try {
      return { ok: true, result: await handleWebhook(binder.hub, jira, binder.jiraIssues, body) }
    } catch (error) {
      return reply.code(500).send({ error: (error as Error).message })
    }
  })

  // GitHub's webhooks, with the raw body for the signature -------------------------------------------------------------

  await app.register(async (scope) => {
    scope.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
    const deliver = async (request: FastifyRequest, reply: FastifyReply) => {
      // Each Binder's app posts to its own path; the first's to the plain one.
      const space = backFor(request)
      const secret = space?.github.webhookSecret()
      if (!space || !secret) return reply.code(404).send({ error: 'Webhooks aren’t set up for that Binder.' })
      const raw = request.body as Buffer
      if (!verify(secret, raw, request.headers['x-hub-signature-256'] as string | undefined)) return reply.code(401).send({ error: 'Bad signature.' })
      // A real delivery: the webhook works, so asking GitHub can stand down.
      space.poller?.heardWebhook()
      const event = String(request.headers['x-github-event'] ?? '')
      if (event === 'ping') return { ok: true }
      const payload = JSON.parse(raw.toString('utf8'))
      // Repos added to or removed from one of its app's installations: the list its pickers search follows.
      if (event === 'installation_repositories' || event === 'installation') await space.github.heardInstallation(event, payload).catch(() => undefined)
      // People joining or leaving an organization it's installed on: the list its people pickers search follows.
      if (event === 'organization') await space.github.heardOrganization(payload).catch(() => undefined)
      const result = await space.webhooks.handle(event, payload)
      // Binders that use this one's app hear what it hears: each acts on its own repos.
      for (const other of spaces.all()) {
        if (other === space || other.github.borrowedFrom !== space.id) continue
        other.poller?.heardWebhook()
        await other.webhooks.handle(event, payload).catch((error: Error) => app.log.warn(`${other.id} couldn’t take a webhook from ${space.id}'s app: ${error.message}`))
      }
      return { ok: true, result }
    }
    scope.post('/webhooks/github', deliver)
    scope.post('/webhooks/github/:space', deliver)
  })
}

/** The PowerShell script /install.ps1 serves: the same as /install, for Windows. */
export function windowsInstaller(publicUrl: string) {
  const hub = publicUrl.replace(/\/$/, '').replace(/[^\w:/.@%+~-]/g, '')
  return `# Binders: installs (or updates) the runner and its binders command for ${hub}, then runs binders with what was passed.
#   & ([scriptblock]::Create((irm ${hub}/install.ps1))) login       (your binders in a terminal, signed in as you)
#   & ([scriptblock]::Create((irm ${hub}/install.ps1))) add --token bnd_... --workspace C:\\code\\app
#   & ([scriptblock]::Create((irm ${hub}/install.ps1))) join bnj_...
$ErrorActionPreference = 'Stop'
$Hub = '${hub}'
$Dir = Join-Path $HOME '.binders'
$Node = Get-Command node -ErrorAction SilentlyContinue
if (-not $Node) { throw 'Binders needs Node 22 or newer: https://nodejs.org, or: winget install OpenJS.NodeJS' }
if ([int](& node -p "process.versions.node.split('.')[0]") -lt 22) { throw "Binders needs Node 22 or newer; this is $(& node -v). https://nodejs.org" }
New-Item -ItemType Directory -Force -Path (Join-Path $Dir 'bin') | Out-Null
$Runner = Join-Path $Dir 'binders-runner.mjs'
Invoke-WebRequest -UseBasicParsing -Uri "$Hub/runner/binders-runner.mjs" -OutFile "$Runner.new"
Move-Item -Force "$Runner.new" $Runner
$Command = Join-Path $Dir 'bin\\binders.cmd'
[IO.File]::WriteAllText($Command, "@if not defined BINDERS_URL set \`"BINDERS_URL=$Hub\`"\`r\`n@\`"$($Node.Source)\`" \`"$Runner\`" %*\`r\`n")
$Bin = Join-Path $Dir 'bin'
$UserPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (($UserPath -split ';') -notcontains $Bin) { [Environment]::SetEnvironmentVariable('Path', "$Bin;$UserPath", 'User') }
if (($env:Path -split ';') -notcontains $Bin) { $env:Path = "$Bin;$env:Path" }
Write-Host 'Done: binders is installed. A new window has it on its PATH.'
if ($args.Count -gt 0) { & $Command @args; if ($LASTEXITCODE) { throw "binders stopped with $LASTEXITCODE" } }
else { Write-Host "Next: binders login, to sign in to $Hub as you. Then binders help lists what it does." }
`
}

/** The shell script /install serves: installs or updates the runner and the `binders` command, then runs `binders`. */
/**
 * The installer, for a machine that reaches this hub; or, given where else the runner comes from (`runnerUrl`, Binders'
 * own release), for one the hub dials, which can't reach the hub to fetch it (binders host --listen).
 */
export function installer(publicUrl: string, runnerUrl?: string) {
  const hub = publicUrl.replace(/\/$/, '').replace(/[^\w:/.@%+~-]/g, '')
  const runner = runnerUrl ? runnerUrl.replace(/[^\w:/.@%+~-]/g, '') : '$HUB/runner/binders-runner.mjs'
  return `#!/bin/sh
# Binders: installs (or updates) the runner and its \`binders\` command for ${hub}, then runs binders with what was passed.
#   curl -fsSL ${hub}/install | sh -s -- login        (your binders in a terminal, signed in as you)
#   curl -fsSL ${hub}/install | sh -s -- add --token bnd_… --workspace ~/code/app
#   curl -fsSL ${hub}/install | sh -s -- join bnj_…
set -e
HUB="${hub}"
DIR="$HOME/.binders"
command -v node >/dev/null 2>&1 || { echo "Binders needs Node 22 or newer: https://nodejs.org, or: brew install node"; exit 1; }
MAJOR=$(node -p 'process.versions.node.split(".")[0]')
[ "$MAJOR" -ge 22 ] || { echo "Binders needs Node 22 or newer; this is $(node -v). brew upgrade node, or https://nodejs.org"; exit 1; }
mkdir -p "$DIR/bin"
curl -fsSL "${runner}" -o "$DIR/binders-runner.mjs.new"
mv "$DIR/binders-runner.mjs.new" "$DIR/binders-runner.mjs"
NODE=$(command -v node)
printf '#!/bin/sh\\nBINDERS_URL="\${BINDERS_URL:-%s}" exec "%s" "$HOME/.binders/binders-runner.mjs" "$@"\\n' "$HUB" "$NODE" > "$DIR/bin/binders"
chmod +x "$DIR/bin/binders"
# On the PATH: linked into a folder the PATH already has and this user can write to; else, how to add it.
LINKED=""
for d in "$HOME/.local/bin" "$HOME/bin" /usr/local/bin /opt/homebrew/bin; do
  case ":$PATH:" in *":$d:"*) if [ -d "$d" ] && [ -w "$d" ]; then ln -sf "$DIR/bin/binders" "$d/binders"; LINKED="$d"; break; fi ;; esac
done
if [ -n "$LINKED" ]; then echo "✓ binders is installed ($LINKED/binders)"; else echo "✓ binders is installed in ~/.binders/bin. To type just binders: echo 'export PATH=\\"\\$HOME/.binders/bin:\\$PATH\\"' >> ~/.zshrc"; fi
if [ $# -gt 0 ]; then exec "$DIR/bin/binders" "$@"; fi
echo "Next: binders login, to sign in to $HUB as you. Then binders help lists what it does."
`
}
