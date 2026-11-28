import { useEffect, useSyncExternalStore } from 'react'
import { call, HubError } from './api'

// The multiplexer's layout: workspaces, each a tiling of panes, and what each pane shows. It's the person's, kept by the
// hub so it's the same on every computer they open it on, and in this browser too, for when the hub can't keep it.

/** What a pane shows: a terminal (none chosen yet: a list to choose from), a card, or the board. */
export type PaneView =
  | { kind: 'terminal'; space?: string; agent?: string; sid?: string }
  | { kind: 'card'; card?: string }
  | { kind: 'board' }

export type PaneKind = PaneView['kind']

export interface PaneTile {
  id: string
  view: PaneView
}

/** Two tiles side by side (row) or one over the other (column); `ratio` is the first one's share. */
export interface SplitTile {
  id: string
  dir: 'row' | 'column'
  ratio: number
  a: Tile
  b: Tile
}

export type Tile = PaneTile | SplitTile

export interface Workspace {
  id: string
  name: string
  root: Tile
  /** The pane keys go to. */
  focus: string
  /** A pane filling the workspace for now. */
  zoom?: string
  /** The card it was opened for (its cockpit): opening that card again comes back here. */
  card?: string
}

export interface Layouts {
  workspaces: Workspace[]
  current: string
  /** When it last changed: of the hub's copy and this browser's, the later wins. */
  at: number
}

export const isPane = (tile: Tile): tile is PaneTile => 'view' in tile

let made = 0
export const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${(++made).toString(36)}`

export const newPane = (view: PaneView = { kind: 'terminal' }): PaneTile => ({ id: newId('p'), view })

export function newWorkspace(name: string, root: Tile = newPane(), card?: string): Workspace {
  const panes = panesOf(root)
  const focus = panes.find((p) => p.view.kind === 'terminal' && p.view.agent) ?? panes[0]
  return { id: newId('w'), name, root, focus: focus.id, ...(card ? { card } : {}) }
}

export const fresh = (): Layouts => {
  const workspace = newWorkspace('Workspace 1')
  return { workspaces: [workspace], current: workspace.id, at: 0 }
}

/** A name for one more workspace: the next number not taken. */
export function nextName(layouts: Layouts) {
  let n = layouts.workspaces.length + 1
  while (layouts.workspaces.some((w) => w.name === `Workspace ${n}`)) n++
  return `Workspace ${n}`
}

/** The panes, in reading order. */
export function panesOf(tile: Tile): PaneTile[] {
  return isPane(tile) ? [tile] : [...panesOf(tile.a), ...panesOf(tile.b)]
}

/** The tile with this pane in place of `id`'s, the rest as they were. */
function mapPane(tile: Tile, id: string, change: (pane: PaneTile) => Tile): Tile {
  if (isPane(tile)) return tile.id === id ? change(tile) : tile
  const a = mapPane(tile.a, id, change)
  const b = mapPane(tile.b, id, change)
  return a === tile.a && b === tile.b ? tile : { ...tile, a, b }
}

/** A new pane beside this one (row: to its right; column: under it), with the keys. */
export function splitPane(workspace: Workspace, id: string, dir: SplitTile['dir'], view?: PaneView): Workspace {
  const added = newPane(view)
  const root = mapPane(workspace.root, id, (pane) => ({ id: newId('s'), dir, ratio: 0.5, a: pane, b: added }))
  if (root === workspace.root) return workspace
  return { ...workspace, root, focus: added.id, zoom: undefined }
}

/** The workspace without this pane, its neighbour taking its room; undefined when it was the last. */
export function closePane(workspace: Workspace, id: string): Workspace | undefined {
  const without = (tile: Tile): Tile | undefined => {
    if (isPane(tile)) return tile.id === id ? undefined : tile
    const a = without(tile.a)
    const b = without(tile.b)
    if (!a) return b
    if (!b) return a
    return a === tile.a && b === tile.b ? tile : { ...tile, a, b }
  }
  const root = without(workspace.root)
  if (!root) return undefined
  const panes = panesOf(root)
  // The keys go to the neighbour that took its place.
  const before = panesOf(workspace.root).findIndex((p) => p.id === id)
  const focus = panes.some((p) => p.id === workspace.focus) ? workspace.focus : panes[Math.max(0, Math.min(panes.length - 1, before - 1))].id
  return { ...workspace, root, focus, zoom: workspace.zoom === id ? undefined : workspace.zoom }
}

export function setView(workspace: Workspace, id: string, view: PaneView): Workspace {
  const root = mapPane(workspace.root, id, (pane) => ({ ...pane, view }))
  return root === workspace.root ? workspace : { ...workspace, root }
}

export function setRatio(workspace: Workspace, splitId: string, ratio: number): Workspace {
  const change = (tile: Tile): Tile => {
    if (isPane(tile)) return tile
    if (tile.id === splitId) return { ...tile, ratio: clampRatio(ratio) }
    const a = change(tile.a)
    const b = change(tile.b)
    return a === tile.a && b === tile.b ? tile : { ...tile, a, b }
  }
  return { ...workspace, root: change(workspace.root) }
}

export const clampRatio = (ratio: number) => Math.min(0.95, Math.max(0.05, Number.isFinite(ratio) ? ratio : 0.5))

/** A place in the workspace, as shares of its width and height. */
export interface Rect {
  x: number
  y: number
  w: number
  h: number
}

export const whole: Rect = { x: 0, y: 0, w: 1, h: 1 }

/** Where each pane goes, and each divider between two tiles (with the room the two of them share). */
export function rectsOf(root: Tile) {
  const panes = new Map<string, Rect>()
  const dividers: { id: string; dir: SplitTile['dir']; ratio: number; area: Rect }[] = []
  const place = (tile: Tile, area: Rect) => {
    if (isPane(tile)) {
      panes.set(tile.id, area)
      return
    }
    dividers.push({ id: tile.id, dir: tile.dir, ratio: tile.ratio, area })
    if (tile.dir === 'row') {
      const w = area.w * tile.ratio
      place(tile.a, { ...area, w })
      place(tile.b, { ...area, x: area.x + w, w: area.w - w })
    } else {
      const h = area.h * tile.ratio
      place(tile.a, { ...area, h })
      place(tile.b, { ...area, y: area.y + h, h: area.h - h })
    }
  }
  place(root, whole)
  return { panes, dividers }
}

export type Direction = 'left' | 'right' | 'up' | 'down'

/** The pane next to this one that way: the nearest that touches it along that side, the one most beside it first. */
export function neighbour(root: Tile, id: string, direction: Direction): string | undefined {
  const { panes } = rectsOf(root)
  const from = panes.get(id)
  if (!from) return undefined
  const near = 1e-6
  let best: { id: string; gap: number; overlap: number } | undefined
  for (const [other, r] of panes) {
    if (other === id) continue
    const across = direction === 'left' || direction === 'right'
    const gap = direction === 'left' ? from.x - (r.x + r.w) : direction === 'right' ? r.x - (from.x + from.w) : direction === 'up' ? from.y - (r.y + r.h) : r.y - (from.y + from.h)
    if (gap < -near) continue
    const overlap = across ? Math.min(from.y + from.h, r.y + r.h) - Math.max(from.y, r.y) : Math.min(from.x + from.w, r.x + r.w) - Math.max(from.x, r.x)
    if (overlap <= near) continue
    if (!best || gap < best.gap - near || (Math.abs(gap - best.gap) <= near && overlap > best.overlap)) best = { id: other, gap, overlap }
  }
  return best?.id
}

/** Where a pane is, in which workspace. */
export function findPane(layouts: Layouts, id: string) {
  for (const workspace of layouts.workspaces) {
    const pane = panesOf(workspace.root).find((p) => p.id === id)
    if (pane) return { workspace, pane }
  }
  return undefined
}

export function changeWorkspace(layouts: Layouts, id: string, change: (workspace: Workspace) => Workspace | undefined): Layouts {
  const workspace = layouts.workspaces.find((w) => w.id === id)
  if (!workspace) return layouts
  const next = change(workspace)
  if (next === workspace) return layouts
  if (next) return { ...layouts, workspaces: layouts.workspaces.map((w) => (w.id === id ? next : w)) }
  return closeWorkspace(layouts, id)
}

/** Without this workspace; the last one goes back to a single empty pane instead. */
export function closeWorkspace(layouts: Layouts, id: string): Layouts {
  const index = layouts.workspaces.findIndex((w) => w.id === id)
  if (index < 0) return layouts
  const rest = layouts.workspaces.filter((w) => w.id !== id)
  if (!rest.length) {
    const workspace = newWorkspace('Workspace 1')
    return { ...layouts, workspaces: [workspace], current: workspace.id }
  }
  const current = layouts.current === id ? rest[Math.max(0, index - 1)].id : layouts.current
  return { ...layouts, workspaces: rest, current }
}

export function addWorkspace(layouts: Layouts, workspace: Workspace = newWorkspace(nextName(layouts))): Layouts {
  return { ...layouts, workspaces: [...layouts.workspaces, workspace], current: workspace.id }
}

// What's kept is read back carefully: it was written by another version of this page, or another computer's.

const most = { workspaces: 24, panes: 32, depth: 16 }
const text = (value: unknown, length = 80) => (typeof value === 'string' ? value.slice(0, length) : undefined)

function viewFrom(raw: unknown): PaneView {
  const view = (raw ?? {}) as Record<string, unknown>
  if (view.kind === 'card') return { kind: 'card', ...(text(view.card) ? { card: text(view.card) } : {}) }
  if (view.kind === 'board') return { kind: 'board' }
  const space = text(view.space)
  const agent = text(view.agent)
  const sid = text(view.sid)
  return { kind: 'terminal', ...(agent ? { space: space ?? '', agent, ...(sid ? { sid } : {}) } : {}) }
}

function tileFrom(raw: unknown, depth: number, seen: Set<string>): Tile | undefined {
  const tile = (raw ?? {}) as Record<string, unknown>
  if (typeof tile !== 'object' || depth > most.depth) return undefined
  if ('view' in tile) {
    const id = text(tile.id, 40)
    if (!id || seen.has(id) || seen.size >= most.panes) return undefined
    seen.add(id)
    return { id, view: viewFrom(tile.view) }
  }
  const a = tileFrom(tile.a, depth + 1, seen)
  const b = tileFrom(tile.b, depth + 1, seen)
  if (!a || !b) return a ?? b
  return { id: text(tile.id, 40) ?? newId('s'), dir: tile.dir === 'column' ? 'column' : 'row', ratio: clampRatio(Number(tile.ratio)), a, b }
}

/** A layout as kept, made safe to show; undefined when there's nothing usable in it. */
export function layoutsFrom(raw: unknown): Layouts | undefined {
  const kept = raw as Record<string, unknown> | null | undefined
  if (!kept || typeof kept !== 'object' || !Array.isArray(kept.workspaces)) return undefined
  const seen = new Set<string>()
  const workspaces: Workspace[] = []
  for (const item of kept.workspaces.slice(0, most.workspaces)) {
    const w = (item ?? {}) as Record<string, unknown>
    const root = tileFrom(w.root, 0, seen)
    if (!root) continue
    const panes = panesOf(root)
    const focus = panes.find((p) => p.id === w.focus)?.id ?? panes[0].id
    const zoom = panes.find((p) => p.id === w.zoom)?.id
    const card = text(w.card)
    workspaces.push({ id: text(w.id, 40) ?? newId('w'), name: text(w.name, 40) || `Workspace ${workspaces.length + 1}`, root, focus, ...(zoom ? { zoom } : {}), ...(card ? { card } : {}) })
  }
  if (!workspaces.length) return undefined
  const current = workspaces.find((w) => w.id === kept.current)?.id ?? workspaces[0].id
  return { workspaces, current, at: Number(kept.at) || 0 }
}

// Kept: by the hub, and in this browser.

const localKey = 'binders-terminal-layouts'
const saveAfter = 800

function readLocal() {
  try {
    return layoutsFrom(JSON.parse(window.localStorage.getItem(localKey) ?? 'null'))
  } catch {
    return undefined
  }
}

function writeLocal(layouts: Layouts) {
  try { window.localStorage.setItem(localKey, JSON.stringify(layouts)) } catch { /* the hub's copy is the one that counts */ }
}

class LayoutStore {
  private value?: Layouts
  private loading?: Promise<Layouts>
  /** The hub keeps layouts: one that doesn't yet (404) leaves them to this browser. */
  private hubKeeps = true
  private timer?: number
  private rounds = 0
  private listeners = new Set<() => void>()

  get = () => this.value

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** The layout, from the hub or this browser, whichever changed last; a single empty pane when neither has one. */
  load(): Promise<Layouts> {
    if (this.value) return Promise.resolve(this.value)
    if (this.loading) return this.loading
    const round = ++this.rounds
    this.loading = (async () => {
      let kept: Layouts | undefined
      try {
        kept = layoutsFrom((await call<{ layouts?: unknown } | undefined>('GET', '/api/me/layouts'))?.layouts)
      } catch (error) {
        if (error instanceof HubError && error.status === 404) this.hubKeeps = false
      }
      const chosen = [kept, readLocal()].filter((l): l is Layouts => !!l).sort((a, b) => b.at - a.at)[0] ?? fresh()
      // Forgotten while it loaded: what it found is no one's now.
      if (round !== this.rounds) return chosen
      this.value = chosen
      this.emit()
      return chosen
    })()
    return this.loading
  }

  /** A change to the layout: shown at once, kept in this browser at once, and by the hub a moment after the last one. */
  update(change: (now: Layouts) => Layouts) {
    if (!this.value) {
      void this.load().then(() => this.update(change))
      return
    }
    const next = change(this.value)
    if (next === this.value) return
    this.value = { ...next, at: Date.now() }
    writeLocal(this.value)
    this.emit()
    window.clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.save(), saveAfter)
  }

  /** Sends what's waiting now: the page is going. */
  flush() {
    if (this.timer === undefined) return
    window.clearTimeout(this.timer)
    this.save()
  }

  /** Forgets it, for a fresh start (a test). */
  reset() {
    window.clearTimeout(this.timer)
    this.timer = undefined
    this.value = undefined
    this.loading = undefined
    this.rounds++
    this.hubKeeps = true
    this.emit()
  }

  private save() {
    this.timer = undefined
    if (!this.hubKeeps || !this.value) return
    void call('PUT', '/api/me/layouts', { layouts: this.value }).catch((error: unknown) => {
      if (error instanceof HubError && error.status === 404) this.hubKeeps = false
      // Otherwise it's kept in this browser, and goes with the next change.
    })
  }

  private emit() {
    for (const listener of [...this.listeners]) listener()
  }
}

/** The person's layout, for the page. */
export const layouts = new LayoutStore()

if (typeof window !== 'undefined') window.addEventListener('pagehide', () => layouts.flush())

/** The layout, loaded when first asked for: undefined until it's here. */
export function useLayouts() {
  useEffect(() => { void layouts.load() }, [])
  return useSyncExternalStore(layouts.subscribe, layouts.get)
}
