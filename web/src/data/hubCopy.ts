// Something the hub has, as this page last heard it: kept by the store for the visit and shared by everything that shows
// it. A screen that mounts shows it at once and asks again; one request is out at a time, for everyone who asks while it
// is; and whoever changes it hands the new one to all of them. A screen's sidebar link can ask before it's clicked, so the
// screen is drawn with it.

/** How long an answer is new enough that a screen opening asks nothing: the one its sidebar link asked for as it was pointed at. */
const freshMs = 3000

export class HubCopy<T> {
  private view: T | undefined
  private asking: Promise<boolean> | undefined
  /** Changes made here so far: an answer to a request sent before one is older than it, and is dropped. */
  private changes = 0
  private askedAt = -1
  private heardAt = 0
  private heard = new Set<() => void>()

  /** What the hub answered, or undefined for an answer that isn't it. */
  private readonly load: () => Promise<T | undefined>

  constructor(load: () => Promise<T | undefined>) {
    this.load = load
  }

  subscribe = (listener: () => void) => {
    this.heard.add(listener)
    return () => void this.heard.delete(listener)
  }

  get = () => this.view

  /**
   * Asks the hub, unless it answered a moment ago or a request is already out. One that fails leaves what was there.
   * Whether the hub answered with it, for a part that says when it couldn't.
   */
  ask = (): Promise<boolean> => {
    if (this.asking && this.askedAt === this.changes) return this.asking
    if (this.view !== undefined && Date.now() - this.heardAt < freshMs) return Promise.resolve(true)
    const at = (this.askedAt = this.changes)
    const asking = this.load()
      .then((found) => {
        if (found === undefined) return false
        if (at !== this.changes) return true
        this.heardAt = Date.now()
        this.show(found)
        return true
      })
      .catch(() => false)
      .finally(() => { if (this.asking === asking) this.asking = undefined })
    this.asking = asking
    return asking
  }

  /** Something changed at the hub that this page doesn't have the new one of: asks again, and drops what was asked before. */
  again = () => {
    this.changes++
    this.heardAt = 0
    return this.ask()
  }

  /** What it is now, from a change made here: the newest there is. The same again changes nothing, so nothing is drawn again. */
  set = (next: T) => {
    this.changes++
    this.heardAt = Date.now()
    this.show(next)
  }

  private show(next: T) {
    if (this.view !== undefined && JSON.stringify(this.view) === JSON.stringify(next)) return
    this.view = next
    for (const listener of this.heard) listener()
  }
}
