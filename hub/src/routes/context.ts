import type { DialedMachines } from '../brain/dialed.ts'
import type { Inference } from '../inference/catalogue.ts'
import type { CloudSetups } from '../cloud/setup.ts'
import type { CloudStore } from '../cloud/store.ts'
import type { Backends } from '../cloud/runs.ts'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { Refusal, type Auth } from '../auth.ts'
import { GitHubError } from '../github.ts'
import { Refused } from '../hub.ts'
import type { OptionsStore } from '../options.ts'
import type { BrainSettingsStore } from '../brain/settings.ts'
import type { BrainMachines } from '../brain/machines.ts'
import type { Sandboxes } from '../sandbox.ts'
import { readBody } from '../schemas.ts'
import type { ServerOptions } from '../server.ts'
import type { Spaces } from '../spaces.ts'
import { Terminals } from '../terminals.ts'

// What the routes share: who's asking, what they may do, and how a route says no. Each file beside this one is a part
// of the API, given the app and this.

export type Context = ReturnType<typeof makeContext>

export function makeContext(spaces: Spaces, deps: { auth: Auth; options?: OptionsStore; brain?: BrainSettingsStore; machines?: BrainMachines; sandboxes?: Sandboxes; backends?: Backends; clouds?: CloudStore; setups?: CloudSetups; dialed?: DialedMachines; inference?: Inference }, options: ServerOptions) {
  const { auth } = deps
  const hubOptions = deps.options
  const brainSettings = deps.brain
  const brainMachines = deps.machines
  const secure = options.publicUrl.startsWith('https:')
  const callback = new URL('/auth/github/callback', options.publicUrl).toString()
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(options.publicUrl)
  const terminals = new Terminals()
  terminals.setMaxListeners(0)

  /** The Binder a call back from GitHub is for: the one in its path, else the first. */
  const backFor = (request: FastifyRequest) => spaces.get((request.params as { space?: string }).space ?? spaces.list()[0]?.id ?? '')
  /** The request's Binder; the hook has made sure there is one for everything else. */
  const sp = (request: FastifyRequest) => {
    if (!request.space) throw new Refused('Open a Binder first.')
    return request.space
  }
  const login = (request: FastifyRequest) => request.user!.login
  const param = (request: FastifyRequest, name: string) => (request.params as Record<string, string>)[name]

  /** The first Binder's GitHub: whoever made its app is one of the hub's admins, as when the hub had one Binder. */
  const firstGitHub = () => spaces.get(spaces.list()[0]?.id ?? '')?.github
  /** Who may run the hub (make Binders, change its options): its admins, or, before anyone's named, whoever can sign in. */
  const isAdmin = (login: string) => {
    const admins = [...(firstGitHub()?.admins() ?? []), ...(options.admins ?? []), ...(hubOptions?.get().admins ?? [])].map((a) => a.toLowerCase())
    return admins.length ? admins.includes(login.toLowerCase()) : true
  }
  /**
   * Who may add an agent, in any binder: on a hub that lets only its admins (Settings → Agents), its admins; else anyone
   * the binder lets (each route checks that). A person's own MCP client isn't an agent, and isn't asked about here.
   */
  const mayAddAgents = (login: string) => hubOptions?.get().addAgents !== 'admins' || isAdmin(login)
  /** Someone named as one of the hub's admins: not the "whoever can sign in" of a hub that has named nobody yet. */
  const namedAdmin = (login: string) => [...(firstGitHub()?.admins() ?? []), ...(options.admins ?? []), ...(hubOptions?.get().admins ?? [])].some((a) => a.toLowerCase() === login.toLowerCase())
  /** Who may change how a Binder reaches GitHub: its owners and admins (the hub's admins, while it has no owner). */
  // A Binder on the hub's app (a personal one too) reaches GitHub through its home Binder's: changed there, by that
  // Binder's owners, not from here.
  const mayManageGitHub = (request: FastifyRequest) => !spaces.info(request.space?.id ?? '')?.personal && (request.role === 'owner' || request.role === 'admin')

  /**
   * The Binder to sign in through: the one named, when it has a GitHub App, else the one chosen in Settings, else the
   * first that has one. A personal Binder signs in through its home's app, and keeps the grant there.
   */
  const signInSpace = (named?: string) => spaces.signInThrough(named, hubOptions?.get().signInBinder)

  const fail = (reply: FastifyReply, error: unknown) => {
    if (error instanceof Refused || error instanceof Refusal) return reply.code(422).send({ error: error.message })
    throw error
  }
  const act = <T>(work: (request: FastifyRequest) => Promise<T>) => async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      return (await work(request)) ?? { ok: true }
    } catch (error) {
      return fail(reply, error)
    }
  }
  /** A request's body, as its route takes it. */
  const bodyOf = <T>(schema: Parameters<typeof readBody<T>>[0], request: FastifyRequest) => {
    const read = readBody(schema, request.body)
    if (read.wrong) throw new Refused(`That request can’t be used: ${read.wrong}.`)
    return read.body as T
  }

  /**
   * Whether this person may link a repo to a project or an agent: only one GitHub says they can push to, so a Binder
   * never works in a repo its people couldn't work in themselves.
   */
  const mayLink = async (request: FastifyRequest, repo: string, binderRepo = false) => {
    const token = request.githubToken
    // A binder's own repo: its owners and admins link any its GitHub App reaches (one it made, say), as they run its
    // GitHub. An agent's repos stay within its owner's own reach.
    const appReaches = async () => binderRepo && mayManageGitHub(request) && sp(request).github.status().mode === 'app' && !!(await sp(request).github.gitAccess(repo).catch(() => undefined))
    if (await appReaches()) return
    if (!token) {
      // Signed in by name, on a hub tried out on this machine: no GitHub to ask.
      if (auth.options.devLogin()) return
      throw new Refused('Connect your GitHub to this binder first (Your account, from your picture at the top → Connect), with the account that can push to these repos: the hub links only repos you can push to, and each binder keeps its own GitHub sign-in.')
    }
    let access
    try {
      access = await sp(request).github.access(token, repo)
    } catch (error) {
      if (error instanceof GitHubError && error.status === 401) {
        await auth.forgetGitHub(login(request), sp(request).id)
        throw new Refused('GitHub turned your sign-in down: sign in with GitHub again to link a repo.')
      }
      throw new Refused(`GitHub didn’t say whether you can push to ${repo}. Try again in a moment.`)
    }
    // Said as the GitHub account the binder acts as for them, which may not be the one that can (an organization of
    // Enterprise Managed Users lets in only its own accounts).
    const as = `@${(await auth.githubLink(login(request), sp(request).id)).as ?? login(request)}`
    const other = 'If another GitHub account of yours can, connect it: Your account (your picture, top right) → Use another GitHub account.'
    if (access === 'read') throw new Refused(`As ${as}, GitHub lets you read ${repo} but not push to it, so it can’t be linked here. ${other}`)
    if (access === 'none') throw new Refused(`As ${as}, GitHub doesn’t let you reach ${repo}. ${other}`)
  }
  /** The repos in `repos` that aren't in `before`, each checked as above: a few at a time, as many can be added at once. */
  const mayLinkAll = async (request: FastifyRequest, repos: unknown, before: string[] = []) => {
    if (!Array.isArray(repos)) return
    const known = new Set(before.map((r) => r.toLowerCase()))
    const fresh = repos.filter((repo): repo is string => typeof repo === 'string' && !known.has(repo.toLowerCase()))
    for (let at = 0; at < fresh.length; at += 8) await Promise.all(fresh.slice(at, at + 8).map((repo) => mayLink(request, repo)))
  }

  /** A note's or card's address in the web app: the first Binder's at the hub's own, as its links have always been. */
  const webUrl = (space: string, kind: 'note' | 'card', id: string) => `${options.publicUrl}${space === spaces.list()[0]?.id ? '' : `/${space}`}/#/${kind === 'note' ? 'notes' : 'work'}/${encodeURIComponent(id)}`

  return { spaces, auth, hubOptions, brainSettings, brainMachines, dialed: deps.dialed, inference: deps.inference, sandboxes: deps.sandboxes, backends: deps.backends, clouds: deps.clouds, setups: deps.setups, webUrl, options, secure, callback, isLocal, terminals, backFor, sp, login, param, firstGitHub, isAdmin, namedAdmin, mayAddAgents, mayManageGitHub, signInSpace, fail, act, bodyOf, mayLink, mayLinkAll }
}
