import { useEffect, useRef, useState } from 'react'
import { Inbox } from 'lucide-react'
import { forAttention } from '../../../shared/waiting.ts'
import { useWaiting } from '../data/notify'
import { useHub } from '../data/store'
import { heard } from '../data/sync'
import { WaitingList } from './Waiting'

/**
 * What waits on you, from any screen: a count in the top bar that opens the same list Home has. Going anywhere from it,
 * pressing outside it or Escape closes it.
 */
export function InboxButton({ binder }: { binder: string }) {
  const rows = useWaiting(binder)
  const loaded = useHub((state) => heard(state.sync))
  const count = forAttention(rows).length
  const [open, setOpen] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLElement>(null)
  useEffect(() => {
    if (!open) return
    const outside = (event: MouseEvent) => { if (!box.current?.contains(event.target as Node)) setOpen(false) }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !event.defaultPrevented) setOpen(false) }
    const moved = () => setOpen(false)
    document.addEventListener('mousedown', outside)
    window.addEventListener('keydown', key)
    window.addEventListener('hashchange', moved)
    return () => {
      document.removeEventListener('mousedown', outside)
      window.removeEventListener('keydown', key)
      window.removeEventListener('hashchange', moved)
    }
  }, [open])
  return (
    <div className="inbox" ref={box}>
      <button type="button" className={`icon-button inbox-button${count ? ' has' : ''}${open ? ' on' : ''}`} onClick={() => setOpen(!open)} aria-expanded={open}
        aria-label={count ? `Inbox: ${count} waiting on you` : 'Inbox: nothing waits on you'} title={count ? `${count} waiting on you` : 'Nothing waits on you'}>
        <Inbox size={18} aria-hidden="true" />
        {count > 0 && <em className="num" aria-hidden="true">{count > 99 ? '99+' : count}</em>}
      </button>
      {open && (
        <div className="inbox-pop">
          <WaitingList rows={rows} showBinder={binder === 'all'} loaded={loaded} ref={list} />
        </div>
      )}
    </div>
  )
}
