import type { State } from './store'

// A spec: the note work starts from. Written by a person, read by Distill, which proposes the work it holds; accepted,
// that work goes on the board for agents. A new spec goes in the binder's Specs folder, made the first time it's needed,
// and starts from a few headings that say what a spec needs.

/** The name of the folder specs go in, at the top of a binder. */
export const specsFolder = 'Specs'

/** What a spec's Why says until it's written. */
const whyPrompt = '_What’s wrong today, and who it’s for._'

/**
 * A spec's first words: its title and what to build, from a line typed on Home or nothing at all, and, when it starts
 * from somewhere else (the Brain's answer), what that said, as its What.
 */
export function specText(words = '', what?: string) {
  const said = words.trim()
  const firstLine = said.split('\n')[0] ?? ''
  const title = firstLine ? (firstLine.length > 80 ? `${firstLine.slice(0, 78).trimEnd()}…` : firstLine) : 'New spec'
  return [
    `# ${title}`,
    '',
    '## Why',
    whyPrompt,
    '',
    '## What',
    what?.trim() || said || '_What changes, in a few lines an agent can build from._',
    '',
    '## Done when',
    '- _How you’ll know it works._',
    '',
    '## Not now',
    '- _What’s left out on purpose._',
    '',
  ].join('\n')
}

interface SpecStore {
  current: () => State
  addNote: (binderId: string, folderId?: string, text?: string) => string
  addFolder: (binderId: string, parentId?: string) => string
  renameFolder: (id: string, name: string) => void
}

/**
 * Makes a spec in a binder's Specs folder (and the folder, if it has none yet), and gives back the new note's id. Asked
 * for one with nothing to say, it opens the blank one you started and never wrote in, rather than leave another
 * "New spec" in the folder.
 */
export function newSpec(store: SpecStore, binderId: string, words?: string, what?: string) {
  const state = store.current()
  let folder = state.folders.find((f) => f.binderId === binderId && !f.parentId && f.name.toLowerCase() === specsFolder.toLowerCase())?.id
  if (!folder) {
    folder = store.addFolder(binderId)
    store.renameFolder(folder, specsFolder)
  }
  const text = specText(words, what)
  if (!words?.trim() && !what?.trim()) {
    const me = state.me?.user.login
    const blank = state.notes.findLast((n) => n.binderId === binderId && n.folderId === folder && (!n.editedBy || n.editedBy === me) && untouched(n, text))
    if (blank) return blank.id
  }
  return store.addNote(binderId, folder, text)
}

/** A note still word for word what it started as, whether its text is here or only what stands in for it. */
function untouched(note: State['notes'][number], text: string) {
  if (note.left) return note.left.size === text.length && text.startsWith(note.left.head)
  return note.text === text
}

/**
 * Where the caret goes in a spec not yet written: on its title when it has none of its own, to be typed over, else on the
 * line that asks why. Nothing for any other note.
 */
export function specCaret(text: string): { from: number; to: number } | undefined {
  const untitled = '# New spec\n'
  if (text.startsWith(untitled) && text.includes(whyPrompt)) return { from: 2, to: untitled.length - 1 }
  const at = text.indexOf(`## Why\n${whyPrompt}`)
  if (at < 0) return undefined
  const from = at + '## Why\n'.length
  return { from, to: from + whyPrompt.length }
}

/** The sections a spec has, in order, and whether each says more than its prompt yet. */
export interface SpecProgress { sections: { name: string; written: boolean }[]; ready: boolean }

const sectionNames = ['Why', 'What', 'Done when', 'Not now']

/**
 * How far a spec is written: each of its sections and whether it holds words of its own (not empty, not only the
 * italic prompt it started with). Ready for Distill once its Why, What and Done when are written; Not now may stay
 * empty. Nothing for a note that isn't a spec: one without the Why, What and Done when headings.
 */
export function specProgress(text: string | undefined): SpecProgress | undefined {
  if (!text) return undefined
  const lines = text.split('\n')
  const at = (name: string) => lines.findIndex((l) => l.trim().toLowerCase() === `## ${name.toLowerCase()}`)
  if (at('Why') < 0 || at('What') < 0 || at('Done when') < 0) return undefined
  const sections = sectionNames.filter((name) => at(name) >= 0).map((name) => {
    const from = at(name) + 1
    const next = lines.findIndex((l, i) => i >= from && /^#{1,2}\s/.test(l))
    const body = lines.slice(from, next < 0 ? undefined : next)
    const written = body.some((l) => {
      const t = l.trim().replace(/^[-*]\s+/, '')
      return t.length > 0 && !/^_.*_$/.test(t)
    })
    return { name, written }
  })
  const must = sections.filter((s) => s.name !== 'Not now')
  return { sections, ready: must.every((s) => s.written) }
}

/**
 * How far a spec has got, for the tree: of Why, What and Done when, how many are written, and whether that makes it
 * ready. From the whole text when it's here, or from its first words when only they are; a section cut off at their end
 * might go on to say something, so a spec that would hang on it says nothing. Nothing for a note that isn't a spec.
 */
export function specStanding(note: { text: string; left?: { size: number; head: string } }): { written: number; ready: boolean } | undefined {
  const text = note.left ? note.left.head : note.text
  const progress = specProgress(text)
  if (!progress) return undefined
  const must = progress.sections.filter((s) => s.name !== 'Not now')
  const cut = !!note.left && note.left.size > note.left.head.length
  if (cut) {
    // The section the first words end in: the last heading they reach.
    const lines = text.split('\n')
    const last = [...must].sort((a, b) => lines.findIndex((l) => l.trim() === `## ${b.name}`) - lines.findIndex((l) => l.trim() === `## ${a.name}`))[0]
    const after = lines.slice(lines.findIndex((l) => l.trim() === `## ${last.name}`) + 1).some((l) => /^#{1,2}\s/.test(l))
    if (!last.written && !after) return undefined
  }
  const written = must.filter((s) => s.written).length
  return { written, ready: progress.ready }
}
