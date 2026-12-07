import type { PointerEvent } from 'react'

// What's about to be opened is asked for before the click: once a mouse has rested on it for a moment, or it's pressed or
// reached with the keyboard. A mouse passing over it on the way somewhere else asks for nothing.

/** How long a mouse rests on something before what it opens is asked for. */
const restMs = 80

/** The one wait there is: a mouse rests on one thing at a time, and moving to another starts it again. */
let resting: number | undefined

/** The handlers that call `preload` at those moments. */
export function preloadOn(preload: () => void) {
  const now = () => {
    window.clearTimeout(resting)
    preload()
  }
  return {
    onPointerEnter: (event: PointerEvent<HTMLElement>) => {
      if (event.pointerType !== 'mouse') return
      window.clearTimeout(resting)
      resting = window.setTimeout(now, restMs)
    },
    onPointerLeave: () => window.clearTimeout(resting),
    onPointerDown: now,
    onFocus: now,
  }
}
