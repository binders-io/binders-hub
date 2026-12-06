// The browser tells a page each time an animation goes round again, but only a page that listens for it. React listens,
// on its root and on every portal's container, for onAnimationIteration, which nothing here uses. With that listener,
// every live indicator on screen (an agent's ring, a pulsing dot) woke the page's main thread at each turn, and it laid
// out what was painted again: on a busy Home, a tenth of a second of every four, with nobody touching anything. Without
// it, those animations run on the compositor and the page sleeps. So nothing may listen for it; quiet.test.ts fails if
// something in the app starts to.
const listen = EventTarget.prototype.addEventListener
EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
  if (type === 'animationiteration') return
  return listen.call(this, type, listener, options)
} as typeof EventTarget.prototype.addEventListener
