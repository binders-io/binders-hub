// @vitest-environment jsdom
import { Suspense, useState } from 'react'
import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { lazyScreen } from '../src/lazyScreens'

// A screen whose code comes when it's needed: drawn at once when its code was fetched ahead, and kept as it is when
// its code comes while it's open.

afterEach(cleanup)

function Counter({ label }: { label: string }) {
  const [count, setCount] = useState(0)
  return <button type="button" onClick={() => setCount(count + 1)}>{label} {count}</button>
}
const shell = (children: React.ReactNode) => <Suspense fallback={<p>Loading</p>}>{children}</Suspense>

describe('a screen loaded when it’s needed', () => {
  it('is drawn at once, with no loading in between, when its code was fetched ahead', async () => {
    const Ahead = lazyScreen(() => Promise.resolve({ Counter }), 'Counter')
    await Ahead.preload()
    render(shell(<Ahead label="Ahead" />))
    expect(screen.getByRole('button', { name: 'Ahead 0' })).toBeTruthy()
    expect(screen.queryByText('Loading')).toBeNull()
  })

  it('opened before its code comes, waits for it, then stays what it is', async () => {
    let arrive: (module: { Counter: typeof Counter }) => void = () => {}
    const Late = lazyScreen(() => new Promise<{ Counter: typeof Counter }>((resolve) => { arrive = resolve }), 'Counter')
    const view = render(shell(<Late label="Late" />))
    expect(screen.getByText('Loading')).toBeTruthy()
    await act(async () => arrive({ Counter }))
    act(() => screen.getByRole('button', { name: 'Late 0' }).click())
    // Drawn again with new props after its code came: the same screen, its state kept.
    view.rerender(shell(<Late label="Still" />))
    expect(screen.getByRole('button', { name: 'Still 1' })).toBeTruthy()
  })
})
