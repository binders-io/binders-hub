// Claude Code asks "Do you trust the files in this folder?" the first time it starts in a folder. In a held terminal no
// one is watching, so a run in a folder the runner has just made sat at that question, said nothing, and was stopped
// as stuck. The runner answers it for its own folders only, the way a person would once: in Claude Code's settings.
import { readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative, isAbsolute } from 'node:path'

/** Claude Code's own settings file, where it keeps the folders a person said they trust. */
export function claudeSettingsFile(env: NodeJS.ProcessEnv = process.env) {
  return join(env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json')
}

let queue: Promise<unknown> = Promise.resolve()

/**
 * Trusts `dir` in Claude Code's settings, when it's a folder under `root` (where this runner makes its worktrees). A
 * person's own folders, and the workspace itself, keep asking. No settings file means Claude Code was never set up
 * here: nothing is written, and it asks as it would. Says whether it wrote anything.
 */
export function trustForClaude(file: string, root: string, dir: string): Promise<boolean> {
  const next = queue.then(async () => {
    const [realRoot, realDir] = await Promise.all([realpath(root), realpath(dir)])
    const under = relative(realRoot, realDir)
    if (!under || under.startsWith('..') || isAbsolute(under)) return false
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined
      throw error
    })
    if (text === undefined) return false
    const settings = JSON.parse(text) as { projects?: Record<string, Record<string, unknown>> }
    const projects = settings.projects ?? {}
    if (projects[realDir]?.hasTrustDialogAccepted === true) return false
    settings.projects = { ...projects, [realDir]: { ...projects[realDir], hasTrustDialogAccepted: true } }
    // Written whole and moved into place: Claude Code reading it never sees half a file.
    const temp = `${file}.binders-${process.pid}-${Date.now()}`
    await writeFile(temp, JSON.stringify(settings, null, 2), { mode: 0o600 })
    await rename(temp, file)
    return true
  })
  queue = next.catch(() => undefined)
  return next
}
