import { describe, expect, it } from 'vitest'
import { describeCron, runAt as when } from '../../shared/schedule.ts'

// A schedule's rule is said in the 24-hour clock, and its next run is said the same way beside it.

describe('when a schedule runs next', () => {
  it('is said in the 24-hour clock, as its rule is', () => {
    const nine = new Date('2026-12-07T09:00:00Z')
    expect(describeCron('0 9 * * *')).toBe('Every day at 09:00')
    expect(when(nine, 'UTC')).toMatch(/09:00/)
    expect(when(nine, 'UTC')).not.toMatch(/AM|PM/)
    expect(when(new Date('2026-12-07T21:30:00Z'), 'UTC')).toMatch(/21:30/)
  })
})
