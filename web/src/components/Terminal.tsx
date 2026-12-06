import { useEffect, useRef, useState } from 'react'
import { motion } from 'motion/react'

/**
 * An agent's session as Claude Code shows it: your words after ›, what it says after a dot, tool output under ⎿. The dot
 * it writes is an emoji on an iPhone: it's drawn as ●. It only shows the session, so it doesn't say "esc to interrupt":
 * Escape does nothing here.
 */
export function Terminal({ lines, working, doing }: { lines: string[]; working: boolean; doing?: string }) {
  const box = useRef<HTMLDivElement>(null)
  // The lines it opened with are there at once, at its end; one that comes in after slides in, and the view follows it.
  const [had] = useState(lines.length)
  const opened = useRef(false)
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight, behavior: opened.current ? 'smooth' : 'auto' })
    opened.current = true
  }, [lines.length])

  return (
    <div className="terminal mono" ref={box}>
      {lines.map((line, index) => {
        const kind = line.startsWith('›') ? 'you' : line.startsWith('⏺') ? (/^⏺ [A-Z][a-zA-Z]+\(/.test(line) ? 'tool' : 'said') : 'out'
        return (
          <motion.div key={index} className={`t-line ${kind}`} initial={index >= had ? { opacity: 0, y: 4 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
            {kind === 'tool' ? <><span className="t-dot">●</span> <b>{line.slice(2, line.indexOf('('))}</b>{line.slice(line.indexOf('('))}</> : kind === 'said' ? <><span className="t-dot said">●</span>{line.slice(1)}</> : line}
          </motion.div>
        )
      })}
      {working && (
        <div className="t-line working">
          <span className="t-star">✻</span> {doing ?? 'Working'}…
        </div>
      )}
    </div>
  )
}
