import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { loadDocs } from '../data/liveNote'
import { MarkdownEditor } from './MarkdownEditor'

// The first note opened in a visit took twice as long as the next: CodeMirror's code and Automerge's ran for the first
// time, and CodeMirror put its styles into the page, which made the browser work out every element's style again. Here
// that happens once the page is quiet, in an editor no one sees, on a note made up for it; the note opened next is
// drawn as fast as a second one.

const sample = [
  '# A note',
  '',
  'A paragraph with **bold**, _emphasis_, `code`, a [link](https://example.com) and a [[Note]].',
  '',
  '## A list',
  '',
  '- One',
  '- [ ] Two',
  '1. Three',
  '',
  '> A quote',
  '',
  '```ts',
  'const a = 1',
  '```',
  '',
].join('\n')

const nothing = () => {}
const links = { titles: () => [], exists: () => false, open: nothing }
const marks = { work: [], open: nothing }

/** After the next frame, so the editor has measured itself, as one on screen does. */
const nextFrame = () => new Promise<void>((done) => (window.requestAnimationFrame ? window.requestAnimationFrame(() => done()) : window.setTimeout(done, 16)))

/** Each step in a quiet moment of its own, so none holds up a click for long. */
export async function warmNotes(quiet: () => Promise<unknown>) {
  // A note open already has done it.
  if (document.querySelector('.cm-editor')) return
  const host = document.createElement('div')
  host.setAttribute('aria-hidden', 'true')
  host.inert = true
  Object.assign(host.style, { position: 'fixed', top: '0', left: '-10000px', width: '720px', height: '480px', overflow: 'hidden', visibility: 'hidden', contain: 'strict', pointerEvents: 'none' })
  document.body.append(host)
  const root = createRoot(host)
  try {
    flushSync(() => root.render(<MarkdownEditor text={sample} onChange={nothing} links={links} marks={marks} raw={false} />))
    await nextFrame()
    await quiet()
  } finally {
    root.unmount()
    host.remove()
  }
  await quiet()
  const am = await loadDocs()
  am.load(am.save(am.noteDoc('warm', sample)))
}
