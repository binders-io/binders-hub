import { useCallback, useEffect, useReducer, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react'
import { flushSync } from 'react-dom'

// How the notes screen is laid out: the notes list, the note and the panel beside it (chat or Distill), each resizable
// or hidden, the panel wide; and one of them full screen. Remembered in this browser. A popped-out window shows one
// part alone.

export type Focus = 'none' | 'note' | 'chat'

export interface NotesLayout {
  tree: number
  side: number
  treeOpen: boolean
  sideOpen: boolean
  wide: boolean
}

const key = 'binders-notes-layout'
const fallback: NotesLayout = { tree: 268, side: 360, treeOpen: true, sideOpen: true, wide: false }

/** The part this window shows alone, when it was popped out: ?popout=note or ?popout=chat. */
export const poppedOut = (): Focus => {
  const part = new URLSearchParams(window.location.search).get('popout')
  return part === 'note' || part === 'chat' ? part : 'none'
}

/** Opens the note, or its chat, in a window of its own, kept live like any other tab. */
export function popOut(part: 'note' | 'chat', noteId: string) {
  const url = `${window.location.origin}${window.location.pathname}?popout=${part}#/notes/${noteId}`
  window.open(url, `binders-${part}-${noteId}`, part === 'chat' ? 'popup,width=520,height=820' : 'popup,width=980,height=1000')
}

const sideKey = 'binders-note-side'
/** How long a request to open a note on Distill holds: it's for the screen about to draw, not one drawn much later. */
const askedForMs = 10_000
let asked: { noteId: string; at: number } | undefined
const askers = new Set<() => void>()

/**
 * For another screen to call just before it goes to a note: the note opens with Distill showing, the panel open on a
 * desktop and the Distill view on a phone. It also makes Distill the side tab to come back to.
 */
export function openOnDistill(noteId: string) {
  try { window.localStorage.setItem(sideKey, 'distill') } catch { /* only a convenience */ }
  asked = { noteId, at: Date.now() }
  askers.forEach((answer) => answer())
}

/** Calls `open` once for each request to open this note on Distill: one made before it drew, or while it's showing. */
export function useDistillAsked(noteId: string, open: () => void) {
  const latest = useRef(open)
  useEffect(() => { latest.current = open })
  useEffect(() => {
    const answer = () => {
      if (!asked || asked.noteId !== noteId) return
      const fresh = Date.now() - asked.at < askedForMs
      asked = undefined
      if (fresh) latest.current()
    }
    answer()
    askers.add(answer)
    return () => { askers.delete(answer) }
  }, [noteId])
}

/** The tab the side panel last showed, in this browser. */
export const rememberedSide = (): 'chat' | 'distill' => {
  try { return window.localStorage.getItem(sideKey) === 'distill' ? 'distill' : 'chat' } catch { return 'chat' }
}

export const rememberSide = (side: 'chat' | 'distill') => {
  try { window.localStorage.setItem(sideKey, side) } catch { /* only a convenience */ }
}

export function useNotesLayout() {
  const [layout, setLayout] = useState<NotesLayout>(() => {
    try {
      return { ...fallback, ...(JSON.parse(window.localStorage.getItem(key) ?? '{}') as Partial<NotesLayout>) }
    } catch {
      return fallback
    }
  })
  const [focus, setFocusState] = useState<Focus>(poppedOut)
  const popped = poppedOut() !== 'none'

  const change = useCallback((fields: Partial<NotesLayout>) => {
    setLayout((was) => {
      const next = { ...was, ...fields }
      try { window.localStorage.setItem(key, JSON.stringify(next)) } catch { /* only a convenience */ }
      return next
    })
  }, [])

  // Full screen hides the rest of the app too, and asks the browser for the whole screen; leaving either leaves both.
  const setFocus = useCallback((next: Focus) => {
    if (popped) return
    setFocusState(next)
    document.body.classList.toggle('focus-mode', next !== 'none')
    if (next !== 'none' && !document.fullscreenElement) void document.documentElement.requestFullscreen?.().catch(() => {})
    if (next === 'none' && document.fullscreenElement) void document.exitFullscreen().catch(() => {})
  }, [popped])

  useEffect(() => {
    if (popped) return
    const left = () => { if (!document.fullscreenElement) { setFocusState('none'); document.body.classList.remove('focus-mode') } }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape' && document.body.classList.contains('focus-mode')) setFocus('none') }
    document.addEventListener('fullscreenchange', left)
    window.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('fullscreenchange', left)
      window.removeEventListener('keydown', escape)
      document.body.classList.remove('focus-mode')
    }
  }, [popped, setFocus])

  /** Dragging an edge: the notes list's right edge, or the panel's left edge, from the width it's drawn at. */
  const drag = useCallback((which: 'tree' | 'side', from?: number) => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const startX = event.clientX
    const start = from ?? (which === 'tree' ? layout.tree : layout.side)
    const handle = event.currentTarget
    handle.setPointerCapture(event.pointerId)
    document.body.classList.add('resizing')
    const move = (e: PointerEvent) => {
      const delta = e.clientX - startX
      const size = which === 'tree' ? start + delta : start - delta
      const most = which === 'tree' ? 480 : Math.round(window.innerWidth * 0.7)
      change({ [which]: Math.max(which === 'tree' ? 180 : 280, Math.min(most, Math.round(size))), ...(which === 'side' ? { wide: false } : {}) })
    }
    const up = () => {
      handle.removeEventListener('pointermove', move)
      handle.removeEventListener('pointerup', up)
      document.body.classList.remove('resizing')
    }
    handle.addEventListener('pointermove', move)
    handle.addEventListener('pointerup', up)
  }, [layout.tree, layout.side, change])

  return { layout, change, focus, setFocus, popped, drag }
}

// A window too narrow for the notes list, the note and the panel at the widths they were set to gave the note what was
// left: at 1100 pixels, about 200, four words a line. Now the note keeps room for about 60 characters a line: the panel
// gives up room first, then the list, each down to its least; past that, one of them steps aside until there's room
// again. The widths set are kept, and come back in a wider window.

/** The least each is drawn at beside the others: the note about 60 characters a line; the list's names and the chat's box still fit. */
export const noteAtLeast = 480
export const treeAtLeast = 200
export const sideAtLeast = 300

/** The list's and the panel's widths; one not there isn't drawn. The panel 'wide' is half the screen. */
export interface Columns { tree?: number; side?: number | 'wide' }

/**
 * What the list and the panel are drawn at in a screen `width` wide, of what's `want`ed: as set while the note keeps its
 * room; else the panel gives up room, then the list; and when that's not enough, the one not `kept` steps aside. A wide
 * panel was asked for wide, and keeps its half. 0 is a screen not measured yet: what's wanted.
 */
export function fitColumns(width: number, want: Columns, kept: 'tree' | 'side'): Columns {
  if (!width) return want
  const side = want.side === 'wide' ? Math.max(360, width / 2) : want.side
  const over = (want.tree ?? 0) + (side ?? 0) + noteAtLeast - width
  if (over <= 0) return want
  const sideGives = side === undefined || want.side === 'wide' ? 0 : Math.max(0, side - sideAtLeast)
  const treeGives = want.tree === undefined ? 0 : Math.max(0, want.tree - treeAtLeast)
  // Both there and too much over: one steps aside, and the other has the room again.
  if (want.tree !== undefined && side !== undefined && over > sideGives + treeGives) return fitColumns(width, kept === 'side' ? { side: want.side } : { tree: want.tree }, kept)
  const fromSide = Math.min(over, sideGives)
  const fromTree = Math.min(over - fromSide, treeGives)
  return {
    ...(want.tree !== undefined ? { tree: Math.round(want.tree - fromTree) } : {}),
    ...(want.side !== undefined ? { side: want.side === 'wide' && !fromSide ? 'wide' : Math.round(side! - fromSide) } : {}),
  }
}

const sameColumns = (a: Columns, b: Columns) => a.tree === b.tree && a.side === b.side

/** How wide the app's screens are laid out, as last measured: the notes screen's width on a desktop. 0 until it has been. */
let screenWidth = 0

/** Watches the element the app draws its screens in, so the notes screen is drawn at its fitted widths from the start. */
export function watchScreenWidth(element: HTMLElement) {
  if (typeof ResizeObserver === 'undefined') return undefined
  const observer = new ResizeObserver(([entry]) => { screenWidth = Math.round(entry.contentRect.width) })
  observer.observe(element)
  return () => observer.disconnect()
}

/**
 * The columns `fitColumns` gives the notes screen at the width the browser lays it out: from the app's screen's width at
 * first, then watched as it's laid out, and drawn again before it's painted only when that changes what's drawn. `on` false (a phone, full screen): what's wanted.
 * The ref goes on the screen's element.
 */
export function useFittedColumns(want: Columns, kept: 'tree' | 'side', on: boolean) {
  // The app's screen is as wide as this one will be: with it, the first drawing is fitted, and isn't drawn again.
  const width = useRef(screenWidth)
  const latest = useRef({ want, kept, on })
  latest.current = { want, kept, on }
  const [, redraw] = useReducer((n: number) => n + 1, 0)
  const fit = ({ want, kept, on }: typeof latest.current) => (on ? fitColumns(width.current, want, kept) : want)
  const ref = useCallback((element: HTMLElement | null) => {
    if (!element || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(([entry]) => {
      const before = fit(latest.current)
      width.current = Math.round(entry.contentRect.width)
      if (!sameColumns(before, fit(latest.current))) flushSync(redraw)
    })
    observer.observe(element)
    return () => observer.disconnect()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  return { columns: fit(latest.current), ref }
}
