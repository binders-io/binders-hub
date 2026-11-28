// A shared working tree: the parts of a card split for a swarm, worked in one tree of files rather than a worktree each.
// The hub keeps what they've changed and not yet committed (in Redis, not the log); each part's runner keeps a copy of
// the tree on its machine, and Claude Code's hooks bring the others' changes in between the agent's steps and send its
// own out. These are the rules both ends keep.

/** The first runner that keeps a shared tree: an older one would work a part in a worktree of its own. */
export const sharedTreesSince = '0.20.0'

/**
 * The most of one file a shared tree carries, in characters. A bigger one stays on the machine it was made on. Generated
 * files the work must ship run to a few megabytes (an OpenAPI spec, the client generated from it): at 1,000,000 they
 * stayed behind, and the pull request went red on its stale-spec check.
 */
export const sharedFileMost = 8_000_000

/** The most a runner sends in one sync, in characters: changes past it go in the next round. A file bigger alone goes alone. */
export const sharedSyncMost = 3_000_000

/** Folders and files that never travel: git's own, agents' settings, the runner's, and what runs as a folder opens. */
const neverShared = new Set(['.git', '.claude', '.binders', '.mcp.json', '.envrc', 'node_modules'])

/** Whether a path in a repo stays on its machine: it's one of those, or in one of those folders. */
export function keptLocal(path: string) {
  return path.split('/').some((part) => neverShared.has(part))
}

/**
 * Files one part changes for all of them: what says which packages are in, and what they resolve to. Two parts adding a
 * package at once would each rewrite the whole of a lockfile, so the first to change one of these has it for the tree.
 */
const ownedNames = new Set([
  'package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
  'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum', 'Gemfile', 'Gemfile.lock', 'pyproject.toml', 'poetry.lock', 'uv.lock',
  'requirements.txt', 'Pipfile', 'Pipfile.lock', 'composer.json', 'composer.lock', 'Package.swift', 'Package.resolved',
  'mix.exs', 'mix.lock', 'pubspec.yaml', 'pubspec.lock',
])

export function ownedByOne(path: string) {
  return ownedNames.has(path.slice(path.lastIndexOf('/') + 1))
}

/** A file's place in a tree: its repo (owner/name, as GitHub has it, in lower case) and its path in that repo. */
export const treeKey = (repo: string, path: string) => `${repo.toLowerCase()}:${path}`
export const fromTreeKey = (key: string) => {
  const at = key.indexOf(':')
  return { repo: key.slice(0, at), path: key.slice(at + 1) }
}

/**
 * Git commands that would undo or send the tree's work from one machine: in a shared tree, what's changed is everyone's,
 * and the runner commits it, once, when every part is done. Reading git (status, diff, log, show, blame) is fine, and so
 * is what changes files as an edit would (rm, mv).
 */
const gitRefused = new Set(['checkout', 'switch', 'restore', 'reset', 'stash', 'clean', 'rebase', 'merge', 'pull', 'cherry-pick', 'revert', 'am', 'commit', 'push', 'worktree'])

/** Why a shell command can't run in a shared tree, if it can't. A guard against slips, not a sandbox. */
export function refusedInSharedTree(command: string): string | undefined {
  // git, with any options before its command (-C dir, -c key=value, --no-pager).
  for (const found of command.matchAll(/(?:^|[\s;&|(`$])git((?:\s+(?:-[Cc]\s+\S+|--?[\w-]+(?:=\S+)?))*)\s+([a-z][\w-]*)/g)) {
    const verb = found[2]
    if (gitRefused.has(verb)) return `git ${verb} isn’t for a shared tree: the other parts’ changes are in these files too, and they reach you as you work. Your changes are sent as you make them and committed with everyone’s, by the runner, when every part is done. To undo a change of yours, edit the file back.`
  }
  if (/(?:^|[\s;&|(`$])gh\s+pr\s+(?:create|merge)\b/.test(command)) return 'The pull request for a shared tree is opened by the runner, once, when every part is done: finish your part with a summary and no pull request.'
  return undefined
}
