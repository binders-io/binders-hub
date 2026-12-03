/**
 * A spec's standing as a small ring, where a note's page icon goes: an arc for each of Why, What and Done when that's
 * written, and once all three are, a filled ring with a tick. The tree says the same in words after the title, for a
 * screen reader (`specWords`).
 */
export function SpecRing({ written, ready, size = 16 }: { written: number; ready: boolean; size?: number }) {
  const r = 6
  const arc = (i: number) => {
    // Three arcs a third of the ring each, a small gap between, from the top clockwise.
    const gap = 0.32
    const from = -Math.PI / 2 + (i * 2 * Math.PI) / 3 + gap / 2
    const to = from + (2 * Math.PI) / 3 - gap
    const x1 = 8 + r * Math.cos(from), y1 = 8 + r * Math.sin(from)
    const x2 = 8 + r * Math.cos(to), y2 = 8 + r * Math.sin(to)
    return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`
  }
  return (
    <svg className={`tree-icon spec-ring${ready ? ' ready' : ''}`} width={size} height={size} viewBox="0 0 16 16" aria-hidden="true">
      {ready ? (
        <>
          <circle cx="8" cy="8" r="7" className="spec-ring-fill" />
          <path d="M5.2 8.2 L7.2 10.1 L10.9 6.2" className="spec-ring-tick" />
        </>
      ) : [0, 1, 2].map((i) => <path key={i} d={arc(i)} className={i < written ? 'on' : 'off'} />)}
    </svg>
  )
}

/** A spec's standing in words, said after its title. */
export const specWords = ({ written, ready }: { written: number; ready: boolean }) => (ready ? '(a spec, ready to distill)' : `(a spec, ${written} of 3 written)`)
