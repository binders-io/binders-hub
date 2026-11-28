import { useEffect, type ReactNode, type RefObject } from 'react'
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ClipboardPaste, Keyboard } from 'lucide-react'
import { Terminal as XTerm } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import '@xterm/xterm/css/xterm.css'

// What every terminal in the app shares: its colours, its text's size, the keys a phone lacks, and the room a phone's
// keyboard leaves. An agent's terminal screen and the multiplexer's panes are each made of these.

/** A terminal's colours, the same in either theme: the tools draw for a dark terminal. */
export const theme = {
  background: '#0e0f14', foreground: '#e4e4ea', cursor: '#b7adff', cursorAccent: '#0e0f14', selectionBackground: '#4b3fb066',
  black: '#1b1c24', red: '#ff6b7a', green: '#5fd38d', yellow: '#f2c55c', blue: '#7aa2ff', magenta: '#b48cff', cyan: '#5cd3e0', white: '#d8d8e0',
  brightBlack: '#5c5e6e', brightRed: '#ff8a96', brightGreen: '#7fe0a6', brightYellow: '#f7d57e', brightBlue: '#9bbaff', brightMagenta: '#c9a8ff', brightCyan: '#82e2ec', brightWhite: '#ffffff',
}

/** A phone, or a window as narrow as one: the terminal takes the screen, with the keys a phone's keyboard lacks. */
export const narrowQuery = '(max-width: 700px)'
export const narrow = () => window.matchMedia(narrowQuery).matches
export const touch = () => window.matchMedia('(pointer: coarse), (max-width: 700px)').matches

// The text's size, the same in every tab and kept for next time: smaller on a phone, for the columns tools need.
export const fontKey = 'binders-terminal-font'
export const fontEvent = 'binders-terminal-font'
export const fontSizes = [9, 10, 11, 11.5, 12, 13, 14, 15, 16]
export function savedFont() {
  try {
    const saved = Number(window.localStorage.getItem(fontKey))
    if (fontSizes.includes(saved)) return saved
  } catch { /* only a convenience */ }
  return narrow() ? 11 : 13
}

/**
 * A terminal in `box`: the theme, the saved size, links that open, and a phone's keyboard as a terminal wants it (no
 * capitals, corrections or suggestions put in for you). `fit` sizes it to its box.
 */
export function makeTerminal(box: HTMLElement) {
  const term = new XTerm({ theme, fontFamily: 'ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Consolas, monospace', fontSize: savedFont(), lineHeight: 1.15, cursorBlink: true, scrollback: 5000, allowProposedApi: true, macOptionIsMeta: true })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.loadAddon(new WebLinksAddon())
  term.open(box)
  const area = box.querySelector('textarea')
  for (const [name, value] of [['autocapitalize', 'off'], ['autocorrect', 'off'], ['autocomplete', 'off'], ['spellcheck', 'false'], ['enterkeyhint', 'enter']]) area?.setAttribute(name, value)
  return { term, fit }
}

/** The key typed after Ctrl from the keys bar, as Ctrl and it (Ctrl-C, Ctrl-R…); undefined for one that has no Ctrl. */
export const withCtrl = (data: string) => (data.length === 1 && /[a-z@[\\\]^_ ]/i.test(data) ? String.fromCharCode(data === ' ' ? 0 : data.toUpperCase().charCodeAt(0) & 0x1f) : undefined)

/**
 * Where a phone's keyboard covers the page: iOS leaves the page its full height and slides the keyboard over it, so the
 * terminal is lifted by as much, and the app's top bar goes while it's up. Android's browsers shrink the page instead
 * (the viewport's interactive-widget), so nothing's covered there.
 */
export function useKeyboardRoom() {
  useEffect(() => {
    const view = window.visualViewport
    if (!view) return
    const root = document.documentElement
    const fit = () => {
      const covered = Math.max(0, Math.round(window.innerHeight - view.height - view.offsetTop))
      const open = covered > 80
      root.style.setProperty('--keyboard', `${open ? covered : 0}px`)
      document.body.classList.toggle('keyboard-open', open)
      // iOS scrolls the page to the caret; the terminal is above the keyboard already.
      if (open && window.scrollY) window.scrollTo(0, 0)
    }
    fit()
    view.addEventListener('resize', fit)
    view.addEventListener('scroll', fit)
    return () => {
      view.removeEventListener('resize', fit)
      view.removeEventListener('scroll', fit)
      root.style.removeProperty('--keyboard')
      document.body.classList.remove('keyboard-open')
    }
  }, [])
}

/**
 * The keys a phone's keyboard doesn't have, for the tools that need them: Esc to stop Claude Code, Tab and Shift-Tab,
 * the arrows to move through a menu, Ctrl for the next key, Ctrl-C. Pressing one leaves the keyboard as it was.
 */
export function TermKeys({ term, send, ctrl, onCtrl, box }: {
  term: RefObject<XTerm | undefined>
  send: (data: string) => void
  ctrl: boolean
  onCtrl: (on: boolean) => void
  box: RefObject<HTMLDivElement | null>
}) {
  // The arrows as the tool asked for them: a full-screen tool turns on "application" cursor keys.
  const arrow = (key: 'A' | 'B' | 'C' | 'D') => `\x1b${term.current?.modes.applicationCursorKeysMode ? 'O' : '['}${key}`
  const typing = () => document.activeElement === box.current?.querySelector('textarea')
  const font = (step: number) => {
    const now = fontSizes.indexOf(savedFont())
    const next = fontSizes[Math.max(0, Math.min(fontSizes.length - 1, (now < 0 ? 5 : now) + step))]
    try { window.localStorage.setItem(fontKey, String(next)) } catch { /* only a convenience */ }
    window.dispatchEvent(new Event(fontEvent))
  }
  const paste = async () => {
    const text = await navigator.clipboard?.readText().catch(() => '')
    if (text) term.current?.paste(text)
  }
  const keys: { label: ReactNode; name: string; act: () => void; on?: boolean }[] = [
    { label: 'Esc', name: 'Escape', act: () => send('\x1b') },
    { label: 'Tab', name: 'Tab', act: () => send('\t') },
    { label: '⇧Tab', name: 'Shift-Tab', act: () => send('\x1b[Z') },
    { label: <ArrowUp size={15} />, name: 'Up', act: () => send(arrow('A')) },
    { label: <ArrowDown size={15} />, name: 'Down', act: () => send(arrow('B')) },
    { label: <ArrowLeft size={15} />, name: 'Left', act: () => send(arrow('D')) },
    { label: <ArrowRight size={15} />, name: 'Right', act: () => send(arrow('C')) },
    { label: 'Ctrl', name: 'Ctrl, for the next key', act: () => onCtrl(!ctrl), on: ctrl },
    { label: '^C', name: 'Ctrl-C', act: () => send('\x03') },
    { label: <ClipboardPaste size={15} />, name: 'Paste', act: () => void paste() },
    { label: 'A−', name: 'Smaller text', act: () => font(-1) },
    { label: 'A+', name: 'Larger text', act: () => font(1) },
    { label: <Keyboard size={15} />, name: 'Show or hide the keyboard', act: () => {
      const area = box.current?.querySelector('textarea')
      if (typing()) area?.blur()
      else area?.focus()
    } },
  ]
  return (
    <div className="term-keys" role="toolbar" aria-label="Keys">
      {keys.map((key) => (
        <button key={key.name} type="button" className={key.on ? 'on' : undefined} aria-label={key.name} title={key.name}
          aria-pressed={key.on === undefined ? undefined : key.on}
          // Pressing a key doesn't take the focus from the terminal, so the keyboard stays up.
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            const was = typing()
            key.act()
            if (was && key.name !== 'Show or hide the keyboard') box.current?.querySelector('textarea')?.focus()
          }}>
          {key.label}
        </button>
      ))}
    </div>
  )
}
