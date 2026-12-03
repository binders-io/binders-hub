import { RefreshCw, TriangleAlert, type LucideIcon } from 'lucide-react'
import { EmptyState } from '../kit'
import { notOffered } from '../data/api'

/** Why a read came to nothing: the hub's words, and whether it turned the question down rather than failing. */
export interface Failed {
  why: string
  notHere: boolean
}

/** A failed read as `Failed`, for the state that holds it. */
export const failedFrom = (error: unknown): Failed => ({ why: error instanceof Error ? error.message : String(error), notHere: notOffered(error) })

/**
 * In place of a list the hub didn't give, so it neither loads for ever nor passes for empty. Turned down ("Not on this
 * hub"): the hub's words and nothing to try; failed: "Couldn't load …", why, and a way to try again.
 */
export function LoadFailed({ failed, what, icon: Icon = TriangleAlert, onRetry }: { failed: Failed; what: string; icon?: LucideIcon; onRetry: () => void }) {
  return (
    <EmptyState compact icon={failed.notHere ? <Icon size={18} /> : <TriangleAlert size={18} />} title={failed.notHere ? 'Not on this hub' : `Couldn’t load ${what}`} line={failed.why}
      action={failed.notHere ? undefined : <button type="button" className="button small" onClick={onRetry}><RefreshCw size={14} aria-hidden="true" />Try again</button>} />
  )
}
