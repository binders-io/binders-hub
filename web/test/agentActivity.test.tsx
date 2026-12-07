// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentActivity } from '../src/components/AgentActivity'
import { agent, card } from './harness'

// Home's chart of agent activity today: drawn at the width of its panel from its first frame, where it was drawn at a
// width of its own and stretched once it was measured, a moment after Home showed.

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

const worked = [card('c1', 'working', { agentId: 'a1', activity: [{ at: new Date(Date.now() - 1000).toISOString(), by: 'a1', kind: 'step', text: 'Read src/a.ts' }] })]
const panel = (width: number) => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { width: this.classList.contains('activity-chart') ? width : 0, height: 0, top: 0, left: 0, right: width, bottom: 0, x: 0, y: 0, toJSON() {} } as DOMRect
  })
}
const drawnWidth = () => document.querySelector('.activity-chart svg')?.getAttribute('width')

describe('the chart of agent activity', () => {
  it('is drawn at the width of its panel from its first frame', () => {
    panel(1052)
    render(<AgentActivity agents={[agent]} cards={worked} chats={[]} />)
    expect(drawnWidth()).toBe('1052')
  })

  it('drawn again, starts at the width it was last drawn at', () => {
    panel(930)
    render(<AgentActivity agents={[agent]} cards={worked} chats={[]} />)
    cleanup()
    // Nothing to measure this time, as where there's no layout yet.
    panel(0)
    render(<AgentActivity agents={[agent]} cards={worked} chats={[]} />)
    expect(drawnWidth()).toBe('930')
  })
})
