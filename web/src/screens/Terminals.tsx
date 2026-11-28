import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { AnimatePresence } from 'motion/react'
import { Columns2, Kanban, Maximize2, Minimize2, Plus, Rows2, SquareCheck, SquareTerminal, X } from 'lucide-react'
import { call } from '../data/api'
import { mux } from '../data/mux'
import { useHub, type State } from '../data/store'
import {
  addWorkspace, changeWorkspace, closePane, closeWorkspace, findPane, layouts, neighbour, panesOf, rectsOf, setRatio, setView, splitPane, useLayouts, whole,
  type Direction, type PaneKind, type PaneTile, type PaneView, type Rect, type Workspace,
} from '../data/layouts'
import { BoardPane, CardPane, MuxTerminal, TerminalPicker } from '../components/MuxPanes'
import { narrowQuery, touch, useKeyboardRoom } from '../components/termKit'
import { Kbd, useMedia } from '../components/bits'
import { Dialog, MenuButton, type MenuItem } from '../kit'
import type { Card } from '../data/model'
import { terminalName, type MachineTerminals } from '../../../shared/terminal.ts'

// Terminals: every terminal of yours, on any of your machines, in panes side by side, as tmux has them in a terminal.
// Workspaces are tabs; each is a tiling of panes, split right or down, sized by dragging the line between them. A pane
// shows a terminal, a card, or the board. Ctrl-Space, then a key, does to the panes what tmux's prefix does; every
// other key goes to the terminal in the focused pane. On a phone, one pane at a time.

/** Every terminal of yours: over HTTP first, for when the socket takes a moment, then as the socket says. */
function useMachines() {
  const [machines, setMachines] = useState<MachineTerminals[] | undefined>(mux.machines)
  useEffect(() => {
    let current = true
    if (!mux.machines) {
      void call<MachineTerminals[]>('GET', '/api/me/terminals').then(
        (found) => { if (current && Array.isArray(found) && !mux.machines) setMachines(found) },
        () => { if (current && !mux.machines) setMachines((now) => now ?? []) },
      )
    }
    const stop = mux.onMachines(setMachines)
    return () => {
      current = false
      stop()
    }
  }, [])
  return machines
}

const selectCards = (state: State) => state.cards

/** A pane's name, and where it is: a terminal's name and its machine, a card's title. */
function paneTitle(view: PaneView, machines: MachineTerminals[] | undefined, cards: Card[]): { title: string; where?: string; named?: string } {
  if (view.kind === 'board') return { title: 'Board' }
  if (view.kind === 'card') return { title: view.card ? cards.find((c) => c.id === view.card)?.title ?? 'A card' : 'Choose a card', where: view.card ? 'Card' : undefined }
  if (!view.agent) return { title: 'Choose a terminal' }
  const machine = machines?.find((m) => m.agentId === view.agent && (!view.space || m.space === view.space))
  const session = view.sid ? machine?.sessions.find((s) => s.sid === view.sid) : undefined
  return {
    title: session ? session.name ?? session.tool : view.sid ? 'Terminal' : 'New terminal',
    named: session?.name,
    where: machine ? `${machine.agentName}${machine.runsOn ? ` on ${machine.runsOn}` : ''}` : undefined,
  }
}

const kinds: { kind: PaneKind; label: string; icon: typeof SquareTerminal }[] = [
  { kind: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { kind: 'card', label: 'Card', icon: SquareCheck },
  { kind: 'board', label: 'Board', icon: Kanban },
]

const percent = (n: number) => `${(n * 100).toFixed(3)}%`
const placed = (r: Rect): CSSProperties => ({ left: percent(r.x), top: percent(r.y), width: percent(r.w), height: percent(r.h) })

// The changes, each to the layout as it is when it runs: keys and buttons alike.

/** A change to the workspace that has this pane. */
const inPane = (pane: string, change: (workspace: Workspace) => Workspace | undefined) =>
  layouts.update((l) => {
    const found = findPane(l, pane)
    return found ? changeWorkspace(l, found.workspace.id, change) : l
  })

const act = {
  split: (pane: string, dir: 'row' | 'column') => inPane(pane, (w) => splitPane(w, pane, dir)),
  close: (pane: string) => inPane(pane, (w) => closePane(w, pane)),
  zoom: (pane: string) => inPane(pane, (w) => ({ ...w, zoom: w.zoom === pane ? undefined : pane, focus: pane })),
  focus: (pane: string) => inPane(pane, (w) => (w.focus === pane ? w : { ...w, focus: pane })),
  view: (pane: string, view: PaneView) => inPane(pane, (w) => setView(w, pane, view)),
  ratio: (workspace: string, split: string, ratio: number) => layouts.update((l) => changeWorkspace(l, workspace, (w) => setRatio(w, split, ratio))),
  add: () => layouts.update((l) => addWorkspace(l)),
  show: (workspace: string) => layouts.update((l) => (l.current === workspace ? l : { ...l, current: workspace })),
  rename: (workspace: string, name: string) => layouts.update((l) => changeWorkspace(l, workspace, (w) => ({ ...w, name: name || w.name }))),
  closeWorkspace: (workspace: string) => layouts.update((l) => closeWorkspace(l, workspace)),
}

/** Puts the keyboard in a pane: its terminal, or the pane itself. After the change is drawn. */
function focusPane(pane: string) {
  requestAnimationFrame(() => {
    const element = document.querySelector<HTMLElement>(`[data-pane="${pane}"]`)
    const target = element?.querySelector<HTMLElement>('.xterm-helper-textarea') ?? element?.querySelector<HTMLElement>('.mux-frame')
    target?.focus({ preventScroll: true })
  })
}

const arrows: Record<string, Direction> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }

/** What a key does after Ctrl-Space: true when it did something. */
function command(key: string, help: () => void): boolean {
  const now = layouts.get()
  const workspace = now?.workspaces.find((w) => w.id === now.current)
  if (!now || !workspace) return false
  const pane = workspace.focus
  if (key === '|' || key === '%') act.split(pane, 'row')
  else if (key === '-' || key === '"') act.split(pane, 'column')
  else if (arrows[key]) {
    const next = neighbour(workspace.root, pane, arrows[key])
    if (!next) return false
    // Moving on undoes a zoom, as it does in tmux.
    layouts.update((l) => changeWorkspace(l, workspace.id, (w) => ({ ...w, focus: next, zoom: undefined })))
  } else if (key === 'x') act.close(pane)
  else if (key === 'z') act.zoom(pane)
  else if (key === 'c') act.add()
  else if (key === '?') help()
  else if (/^[1-9]$/.test(key)) {
    const target = now.workspaces[Number(key) - 1]
    if (!target) return false
    act.show(target.id)
  } else return false
  // The keys go where the focus went.
  const after = layouts.get()
  const shown = after?.workspaces.find((w) => w.id === after.current)
  if (shown) focusPane(shown.focus)
  return true
}

export function Terminals() {
  const kept = useLayouts()
  const machines = useMachines()
  const cards = useHub(selectCards)
  const phone = useMedia(narrowQuery)
  const [keys] = useState(touch)
  const [armed, setArmed] = useState(false)
  const armedRef = useRef(false)
  const [help, setHelp] = useState(false)
  const [renaming, setRenaming] = useState<string>()
  useKeyboardRoom()

  // Ctrl-Space, then a key: taken before the terminal or the app's own keys see either.
  useEffect(() => {
    const arm = (on: boolean) => {
      armedRef.current = on
      setArmed(on)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey && !event.metaKey && !event.altKey && (event.code === 'Space' || event.key === ' ')) {
        // Another dialog over the page (⌘K) has the keys.
        if (!armedRef.current && document.querySelector('[role="dialog"]:not([aria-label="Keys"])')) return
        event.preventDefault()
        event.stopImmediatePropagation()
        if (armedRef.current) {
          // Twice: Ctrl-Space itself, for the terminal.
          arm(false)
          const now = layouts.get()
          const focus = now?.workspaces.find((w) => w.id === now.current)?.focus
          if (focus) mux.input(focus, '\x00')
          return
        }
        arm(true)
        return
      }
      if (!armedRef.current || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      arm(false)
      command(event.key, () => setHelp(true))
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const workspace = kept?.workspaces.find((w) => w.id === kept.current)
  const panes = useMemo(() => (workspace ? panesOf(workspace.root) : []), [workspace])

  if (!kept || !workspace) return <p className="screen-loading" role="status">Loading…</p>

  return (
    <div className="mux">
      <div className="mux-bar">
        <div className="mux-tabs" role="group" aria-label="Workspaces">
          {kept.workspaces.map((w, index) => (
            <div key={w.id} className={`mux-tab${w.id === kept.current ? ' on' : ''}`}>
              {renaming === w.id ? (
                <form className="mux-tab-rename" onSubmit={(e) => {
                  e.preventDefault()
                  act.rename(w.id, String(new FormData(e.currentTarget).get('name') ?? '').replace(/\s+/g, ' ').trim().slice(0, 40))
                  setRenaming(undefined)
                }}>
                  <input name="name" autoFocus defaultValue={w.name} maxLength={40} aria-label="The workspace’s name"
                    onBlur={(e) => e.currentTarget.form?.requestSubmit()} onKeyDown={(e) => e.key === 'Escape' && setRenaming(undefined)} />
                </form>
              ) : (
                <button type="button" className="mux-tab-name" aria-current={w.id === kept.current ? 'true' : undefined}
                  onClick={() => act.show(w.id)} onDoubleClick={() => setRenaming(w.id)}
                  // A long press on a phone, a right-click with a mouse: there's no double-click on a touchscreen.
                  onContextMenu={(e) => { e.preventDefault(); setRenaming(w.id) }}
                  title={`${w.name}${index < 9 ? ` (Ctrl-Space ${index + 1})` : ''}. Double-click or long-press to rename.`}>
                  {w.name}
                </button>
              )}
              <button type="button" className="mux-tab-close" onClick={() => act.closeWorkspace(w.id)} aria-label={`Close ${w.name}`} title="Close: its terminals go on">
                <X size={12} />
              </button>
            </div>
          ))}
          <button type="button" className="mux-tab-add" onClick={act.add} aria-label="New workspace" title="New workspace (Ctrl-Space c)"><Plus size={14} /></button>
        </div>
        {phone && panes.length > 1 && (
          <select className="mux-switch" aria-label="Pane" value={workspace.focus} onChange={(e) => act.focus(e.target.value)}>
            {panes.map((p, index) => <option key={p.id} value={p.id}>{index + 1}. {paneTitle(p.view, machines, cards).title}</option>)}
          </select>
        )}
        <span className={armed ? 'mux-armed' : 'sr-only'} role="status">{armed ? 'Ctrl-Space: now a key' : ''}</span>
        {!phone && (
          <button type="button" className="mux-hint" onClick={() => setHelp(true)} aria-label="Keys: Ctrl-Space, then ?">
            <Kbd>Ctrl-Space</Kbd> <Kbd>?</Kbd>
          </button>
        )}
      </div>
      {!phone && <InstallTip />}
      <div className="mux-spaces">
        {kept.workspaces.map((w) => (
          <WorkspaceView key={w.id} workspace={w} shown={w.id === kept.current} phone={phone} keys={keys} machines={machines} cards={cards} />
        ))}
      </div>
      <AnimatePresence>
        {help && (
          <Dialog key="keys" title="Keys" size="small" onClose={() => setHelp(false)}>
            <KeyHelp />
          </Dialog>
        )}
      </AnimatePresence>
    </div>
  )
}

/** One workspace: its panes where its tiling puts them, and the lines between them to size them by. */
function WorkspaceView({ workspace, shown, phone, keys, machines, cards }: {
  workspace: Workspace
  shown: boolean
  phone: boolean
  keys: boolean
  machines?: MachineTerminals[]
  cards: Card[]
}) {
  const { panes: rects, dividers } = useMemo(() => rectsOf(workspace.root), [workspace.root])
  const panes = useMemo(() => panesOf(workspace.root), [workspace.root])
  // One pane fills it: the zoomed one, or on a phone the one you're on.
  const alone = phone ? workspace.focus : workspace.zoom && rects.has(workspace.zoom) ? workspace.zoom : undefined
  return (
    <div className={`mux-space${alone ? ' alone' : ''}`} hidden={!shown}>
      {panes.map((pane) => {
        const hidden = !!alone && alone !== pane.id
        return (
          <PaneView key={pane.id} pane={pane} rect={alone === pane.id ? whole : rects.get(pane.id) ?? whole} hidden={hidden} visible={shown && !hidden}
            focused={workspace.focus === pane.id} zoomed={workspace.zoom === pane.id} only={panes.length === 1} phone={phone} keys={keys} machines={machines} cards={cards} />
        )
      })}
      {!alone && dividers.map((d) => <Divider key={d.id} dir={d.dir} ratio={d.ratio} area={d.area} onRatio={(ratio) => act.ratio(workspace.id, d.id, ratio)} />)}
    </div>
  )
}

/** A pane: its header (what it shows, and what can be done to it) over what it shows. */
function PaneView({ pane, rect, hidden, visible, focused, zoomed, only, phone, keys, machines, cards }: {
  pane: PaneTile
  rect: Rect
  hidden: boolean
  visible: boolean
  focused: boolean
  zoomed: boolean
  only: boolean
  phone: boolean
  keys: boolean
  machines?: MachineTerminals[]
  cards: Card[]
}) {
  const { view } = pane
  const [renaming, setRenaming] = useState(false)
  const { title, where, named } = paneTitle(view, machines, cards)
  const joined = view.kind === 'terminal' && !!view.agent
  const Icon = kinds.find((k) => k.kind === view.kind)!.icon
  const menu = (): MenuItem[] => [
    { heading: 'Show' },
    // A terminal pane can show another terminal: the one it has goes on.
    ...kinds.map((k) => ({ label: joined && k.kind === 'terminal' ? 'Another terminal' : k.label, icon: <k.icon size={14} />, disabled: view.kind === k.kind && !joined, onSelect: () => act.view(pane.id, { kind: k.kind } as PaneView) })),
    ...(joined ? [
      { separator: true } as const,
      { label: 'Rename', onSelect: () => setRenaming(true), disabled: !view.sid },
      { label: 'End the terminal', danger: true, confirm: 'End it? Press again', onSelect: () => mux.end(pane.id) },
    ] : []),
  ]
  return (
    <section className={`mux-pane pane-${joined || view.kind !== 'terminal' ? view.kind : 'choosing'}${focused ? ' focused' : ''}`} data-pane={pane.id} hidden={hidden} style={placed(rect)} aria-label={`${title}${where ? `, ${where}` : ''}`}
      onFocusCapture={() => { if (!focused) act.focus(pane.id) }} onPointerDownCapture={() => { if (!focused) act.focus(pane.id) }}>
      <div className="mux-frame" tabIndex={-1}>
        <div className="mux-head">
          <Icon size={14} aria-hidden="true" className="mux-kind" />
          {renaming ? (
            <form className="mux-rename" onSubmit={(e) => {
              e.preventDefault()
              mux.rename(pane.id, terminalName(new FormData(e.currentTarget).get('name')))
              setRenaming(false)
            }}>
              <input name="name" autoFocus defaultValue={named ?? ''} placeholder={title} maxLength={40} aria-label="The terminal’s name"
                onBlur={(e) => e.currentTarget.form?.requestSubmit()} onKeyDown={(e) => e.key === 'Escape' && setRenaming(false)} />
            </form>
          ) : (
            <span className="mux-title" onDoubleClick={() => joined && view.sid && setRenaming(true)}>
              <b>{title}</b>{where && <span className="mux-where">{where}</span>}
            </span>
          )}
          <div className="mux-tools">
            <button type="button" className="icon-button" onClick={() => act.split(pane.id, 'row')} aria-label="Split right" title="Split right (Ctrl-Space |)"><Columns2 size={14} /></button>
            <button type="button" className="icon-button" onClick={() => act.split(pane.id, 'column')} aria-label="Split down" title="Split down (Ctrl-Space -)"><Rows2 size={14} /></button>
            {!phone && !only && (
              <button type="button" className="icon-button" onClick={() => act.zoom(pane.id)} aria-pressed={zoomed} aria-label="Zoom" title={zoomed ? 'Back to the others (Ctrl-Space z)' : 'Fill the workspace (Ctrl-Space z)'}>
                {zoomed ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
              </button>
            )}
            <MenuButton label={`More for ${title}`} items={menu} />
            <button type="button" className="icon-button" onClick={() => act.close(pane.id)} aria-label={joined ? `Detach ${title}` : `Close ${title}`}
              title={joined ? 'Close the pane: its terminal goes on (Ctrl-Space x)' : 'Close the pane (Ctrl-Space x)'}>
              <X size={14} />
            </button>
          </div>
        </div>
        <div className="mux-body">
          {view.kind === 'terminal' && view.agent && (
            <MuxTerminal key={`${view.space}/${view.agent}`} pane={pane.id} space={view.space ?? ''} agent={view.agent} sid={view.sid} visible={visible} keys={keys}
              onSid={(sid) => act.view(pane.id, { kind: 'terminal', space: view.space, agent: view.agent, ...(sid ? { sid } : {}) })}
              onChoose={() => act.view(pane.id, { kind: 'terminal' })} />
          )}
          {view.kind === 'terminal' && !view.agent && <TerminalPicker machines={machines} onPick={(want) => act.view(pane.id, { kind: 'terminal', ...want })} />}
          {view.kind === 'card' && <CardPane cardId={view.card} onPick={(card) => act.view(pane.id, { kind: 'card', card })} />}
          {view.kind === 'board' && <BoardPane />}
        </div>
      </div>
    </section>
  )
}

/** The line between two tiles: dragged, or moved with the arrow keys, it gives one more room and the other less. */
function Divider({ dir, ratio, area, onRatio }: { dir: 'row' | 'column'; ratio: number; area: Rect; onRatio: (ratio: number) => void }) {
  const [dragging, setDragging] = useState(false)
  const style: CSSProperties = dir === 'row'
    ? { left: percent(area.x + area.w * ratio), top: percent(area.y), height: percent(area.h) }
    : { top: percent(area.y + area.h * ratio), left: percent(area.x), width: percent(area.w) }
  const follow = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.parentElement?.getBoundingClientRect()
    if (!box?.width || !box.height) return
    onRatio(dir === 'row' ? ((event.clientX - box.left) / box.width - area.x) / area.w : ((event.clientY - box.top) / box.height - area.y) / area.h)
  }
  const step = (event: ReactKeyboardEvent) => {
    const less = dir === 'row' ? 'ArrowLeft' : 'ArrowUp'
    const more = dir === 'row' ? 'ArrowRight' : 'ArrowDown'
    if (event.key !== less && event.key !== more) return
    event.preventDefault()
    onRatio(ratio + (event.key === more ? 0.05 : -0.05))
  }
  return (
    <div className={`mux-divider split-${dir}${dragging ? ' dragging' : ''}`} style={style} role="separator" tabIndex={0}
      aria-orientation={dir === 'row' ? 'vertical' : 'horizontal'} aria-label="Pane size" aria-valuenow={Math.round(ratio * 100)} aria-valuemin={5} aria-valuemax={95}
      onPointerDown={(e) => {
        e.preventDefault()
        e.currentTarget.setPointerCapture?.(e.pointerId)
        setDragging(true)
      }}
      onPointerMove={(e) => dragging && follow(e)}
      onPointerUp={(e) => {
        e.currentTarget.releasePointerCapture?.(e.pointerId)
        setDragging(false)
      }}
      onPointerCancel={() => setDragging(false)}
      onKeyDown={step} />
  )
}

const bindings: [string[], string][] = [
  [['|', '%'], 'Split right'],
  [['-', '"'], 'Split down'],
  [['←', '→', '↑', '↓'], 'Move to the pane that way'],
  [['x'], 'Close the pane: its terminal goes on'],
  [['z'], 'Zoom the pane to fill the workspace, or back'],
  [['c'], 'New workspace'],
  [['1–9'], 'Go to that workspace'],
  [['?'], 'These keys'],
  [['Ctrl-Space'], 'Ctrl-Space itself, to the terminal'],
]

/** What Ctrl-Space then a key does. */
function KeyHelp() {
  return (
    <div className="mux-keys">
      <p>Press <Kbd>Ctrl-Space</Kbd>, let go, then one of these. Every other key goes to the terminal in the pane you’re in.</p>
      <dl>
        {bindings.map(([keys, what]) => (
          <div key={what}>
            {/* Two keys that do the same are "or"; the four arrows are one set. */}
            <dt>{keys.map((k, i) => <span key={k}>{i > 0 && (keys.length === 2 ? ' or ' : ' ')}<Kbd>{k}</Kbd></span>)}</dt>
            <dd>{what}</dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

const tipKey = 'binders-terminals-install-tip'

/** Installed as an app, the hub has more of the keys: a browser keeps some for its tabs and windows. Said once. */
function InstallTip() {
  const [gone, setGone] = useState(() => {
    const installed = window.matchMedia?.('(display-mode: standalone)').matches || !!(navigator as Navigator & { standalone?: boolean }).standalone
    try { return installed || window.localStorage.getItem(tipKey) === '1' } catch { return installed }
  })
  if (gone) return null
  return (
    <p className="mux-tip">
      <span>Install the hub as an app, from your browser’s menu, so the browser keeps fewer keys to itself.</span>
      <button type="button" className="icon-button" aria-label="Dismiss the tip" onClick={() => {
        setGone(true)
        try { window.localStorage.setItem(tipKey, '1') } catch { /* only a convenience */ }
      }}><X size={14} /></button>
    </p>
  )
}
