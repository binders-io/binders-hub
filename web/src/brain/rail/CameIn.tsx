import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { Inbox, Mail } from 'lucide-react'
import { undoRow, useHeard, type Outcome } from '../../data/listen'
import { useActions, useHub } from '../../data/store'
import { askedWords } from '../../components/bits'
import { SettingsLink } from '../../components/SettingsLink'
import { useMayChangeBinder } from '../../screens/settings/access'
import { href } from '../../route'
import { HubError } from '../../data/api'
import { EmptyState, Skeleton, Status } from '../../kit'
import { RailSection } from './RailSection'

/** How many rows show at first, and the most "Show more" reveals. */
const firstRows = 6
const mostRows = 30

/**
 * The rail's third part: what came in through the Binder's listeners, newest first, and what the hub did with each.
 * It asks again whenever the hub says something was heard or taken back. A row that became a note opens it and, for
 * people who can change the Binder, can be taken back. Each is a row as the kit draws them: its title, where it came
 * from, the hub's line, and when, with Undo at its end. What came in is the store's, kept for the visit and asked for as
 * the Brain is pointed at in the sidebar (data/brain.ts): the rail is drawn with it, where it used to come a round trip later.
 */
export function CameIn() {
  const feed = useActions().brain.feed
  const kept = useSyncExternalStore(feed.subscribe, feed.get)
  const rows = kept ?? []
  const [failed, setFailed] = useState(false)
  const loaded = kept !== undefined || failed
  const [more, setMore] = useState(false)
  // Which row is being taken back, and a row the hub refused to take back, with its words.
  const [undoing, setUndoing] = useState<string>()
  const [refused, setRefused] = useState<{ id: string; why: string }>()
  const asked = useRef(0)
  const mayChange = useMayChangeBinder()
  const mayManage = useHub((state) => state.me?.role === 'owner' || state.me?.role === 'admin')
  // Whether the hub couldn't say, by the last time it was asked: an earlier time is out of date.
  const asking = useCallback((ask: () => Promise<boolean>) => {
    const mine = ++asked.current
    void ask().then((ok) => { if (mine === asked.current) setFailed(!ok) })
  }, [])
  const load = () => asking(feed.ask)
  useEffect(() => asking(feed.ask), [asking, feed])
  // Something was heard or taken back: what was asked before is older.
  useHeard(() => asking(feed.again))

  const undo = async (row: Outcome) => {
    setUndoing(row.id)
    setRefused(undefined)
    try {
      const done = await undoRow(row.id)
      feed.set((feed.get() ?? []).map((r) => (r.id === row.id ? done : r)))
    } catch (error) {
      setRefused({ id: row.id, why: error instanceof HubError ? error.message : 'Couldn’t take it back. Try again in a moment.' })
    }
    setUndoing(undefined)
  }

  const shown = rows.slice(0, more ? mostRows : firstRows)
  return (
    <RailSection id="came" title="Came in" count={rows.length}>
      {shown.length ? (
        <>
          <ul className="rows brain-came">
            {shown.map((row) => {
              const noted = row.did === 'noted'
              // Something that joined the note of its thread links to that note too, but isn't taken back from here.
              const filed = noted || row.did === 'added'
              const titleId = `brain-came-${row.id}`
              return (
                <li key={row.id} className={`rows-item brain-came-row${filed ? '' : ' quiet'}`}>
                  <span className="rows-icon" aria-hidden="true">{filed ? <Inbox size={16} /> : <Mail size={16} />}</span>
                  <div className="brain-came-text">
                    <div className="brain-came-title" id={titleId}>{filed && row.note ? <a href={href({ screen: 'notes', id: row.note })}>{row.title}</a> : row.title}</div>
                    <div className="brain-came-from">
                      <b>{row.listenerName}</b>
                      {row.sender && <span className="brain-came-sender">{row.sender}</span>}
                      {row.strength === 'outside' && <Status tone="waiting">From outside</Status>}
                    </div>
                    <div className="brain-came-line">{row.line}</div>
                    {refused?.id === row.id && <p className="brain-came-refused" role="alert">{refused.why}</p>}
                  </div>
                  <div className="brain-came-end">
                    <time dateTime={row.at}>{askedWords(row.at)}</time>
                    {noted && mayChange && <button type="button" className="text-button brain-came-undo" aria-describedby={titleId} disabled={undoing === row.id} onClick={() => void undo(row)}>Undo</button>}
                  </div>
                </li>
              )
            })}
          </ul>
          {!more && rows.length > firstRows && <button type="button" className="brain-came-more" onClick={() => setMore(true)}>Show more</button>}
        </>
      ) : !loaded ? (
        <div className="brain-rail-loading" role="status" aria-label="Loading"><Skeleton lines={2} /></div>
      ) : failed ? (
        <EmptyState compact icon={<Inbox size={18} />} title="Couldn’t load what came in." action={<button type="button" className="button small" onClick={load}>Try again</button>} />
      ) : (
        <EmptyState compact icon={<Inbox size={18} />} title="Nothing has come in." line={mayManage ? <>Add a listener in <SettingsLink section="listeners" />.</> : undefined} />
      )}
    </RailSection>
  )
}
