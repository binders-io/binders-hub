// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { lazyScreen } from '../src/lazyScreens'
import { useRoute, type Route } from '../src/route'

// Going to another screen: one whose code is here is drawn in the task the address changed in; one whose code is still
// on its way leaves the screen you're on, dimmed, until it can be drawn.

afterEach(() => {
  cleanup()
  window.location.hash = ''
})

function walk(drawnAtOnce: (screen: Route['screen']) => boolean) {
  const seen: string[] = []
  function Shell() {
    const [route, moving] = useRoute(drawnAtOnce)
    seen.push(`${route.screen}${moving ? ' (moving)' : ''}`)
    return null
  }
  window.location.hash = '#/home'
  render(<Shell />)
  act(() => {
    window.location.hash = '#/flow'
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
  return seen
}

describe('going to another screen', () => {
  it('draws one whose code is here at once, with no moment of the last one dimmed', () => {
    expect(walk(() => true)).toEqual(['home', 'flow'])
  })

  it('keeps the screen you’re on, dimmed, while the next one’s code is on its way', () => {
    expect(walk(() => false)).toEqual(['home', 'home (moving)', 'flow'])
  })
})

describe('a screen loaded when it’s needed', () => {
  it('says its code is here once it’s been fetched', async () => {
    const Ahead = lazyScreen(() => Promise.resolve({ Ahead: () => null }), 'Ahead')
    expect(Ahead.here()).toBe(false)
    await Ahead.preload()
    expect(Ahead.here()).toBe(true)
  })
})
