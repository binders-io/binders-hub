import { useMemo } from 'react'
import { useHub } from '../data/store'

/**
 * An agent's last twelve hours at a glance: a bar for each half hour, as tall as how much it did in it (steps, what it
 * said, cards taken), the bars of the last hour in the accent. `width` stretches the bars to fill it.
 */
export function AgentPulse({ agentId, width = 72, height = 24 }: { agentId: string; width?: number; height?: number }) {
  const cards = useHub((state) => state.cards)
  const bars = useMemo(() => {
    const slots = 24
    const span = 12 * 3600_000
    const now = Date.now()
    const counts = new Array<number>(slots).fill(0)
    for (const card of cards) {
      for (const a of card.activity) {
        if (a.by !== agentId) continue
        const back = now - Date.parse(a.at)
        if (back < 0 || back >= span) continue
        counts[slots - 1 - Math.floor(back / (span / slots))]++
      }
    }
    return counts
  }, [cards, agentId])
  const most = Math.max(1, ...bars)
  const total = bars.reduce((n, b) => n + b, 0)
  const pitch = width / bars.length
  const bar = Math.max(2, pitch * 0.66)
  return (
    <svg className="agent-pulse" width={width} height={height} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={total ? `${total} ${total === 1 ? 'thing' : 'things'} done in the last twelve hours` : 'Nothing done in the last twelve hours'}>
      <title>{total ? `${total} in the last 12 hours` : 'Quiet for 12 hours'}</title>
      {bars.map((b, i) => {
        const h = b ? Math.max(3, Math.round((b / most) * (height - 2))) : 2
        return <rect key={i} x={i * pitch} y={height - h} width={bar} height={h} rx="1" className={b ? (i >= bars.length - 2 ? 'now' : 'on') : 'off'} />
      })}
    </svg>
  )
}
