import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, Copy } from 'lucide-react'

// The small parts the listener settings are made of: a choice with a line under it, a field that keeps what's typed
// when it loses focus, and a button that copies.

/** A radio button with its words beside it and a line under them. */
export function Choice({ name, id, checked, label, hint, onPick }: { name: string; id: string; checked: boolean; label: string; hint: string; onPick: () => void }) {
  return (
    <div className="listen-choice">
      <input type="radio" name={name} id={id} checked={checked} onChange={onPick} aria-describedby={`${id}-hint`} />
      <label htmlFor={id}>{label}</label>
      <span className="field-hint" id={`${id}-hint`}>{hint}</span>
    </div>
  )
}

/**
 * A one-line field that keeps what's typed when it loses focus (or on Enter), and goes back to what the hub has if the
 * hub refuses it, whose words show as a toast.
 */
export function SavedText({ id, label, value, onSave, hint, saved, type = 'text', mono, inputMode, min, max }: {
  id: string
  label: string
  value: string
  onSave: (value: string) => Promise<boolean>
  hint?: string
  saved: ReactNode
  type?: 'text' | 'number'
  mono?: boolean
  inputMode?: 'url'
  min?: number
  max?: number
}) {
  // What's being typed, until it's kept or refused: then the field shows the hub's again.
  const [draft, setDraft] = useState<string>()
  const text = draft ?? value
  const commit = async () => {
    const next = text.trim()
    if (next !== value) await onSave(next)
    setDraft(undefined)
  }
  return (
    <div className="field">
      <div className="field-head"><label className="field-label" htmlFor={id}>{label}</label>{saved}</div>
      <input id={id} type={type} className={mono ? 'mono' : undefined} value={text} inputMode={inputMode} min={min} max={max} autoComplete="off" spellCheck={false} aria-describedby={hint ? `${id}-hint` : undefined}
        onChange={(e) => setDraft(e.target.value)} onBlur={() => void commit()} onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
      {hint && <span className="field-hint" id={`${id}-hint`}>{hint}</span>}
    </div>
  )
}

/** A button that puts words on the clipboard, and says so for a moment. */
export function CopyButton({ text, what }: { text: string; what: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<number>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch { /* Blocked: the words are on screen to select. */ }
    setCopied(true)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setCopied(false), 1600)
  }
  return (
    <>
      <button type="button" className="button listen-copy" onClick={() => void copy()} aria-label={`Copy ${what}`}>{copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}</button>
      <span className="sr-only" role="status">{copied ? `Copied ${what}` : ''}</span>
    </>
  )
}
