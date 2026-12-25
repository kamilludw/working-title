import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { momentOf } from '../src/shared/obstacleText.ts'

describe('a time', () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date(2026, 11, 25, 6, 0) }))
  afterEach(() => void vi.useRealTimers())
  it('has two digits for the hour, with and without the day', () => {
    expect(momentOf(new Date(2026, 11, 25, 7, 36).getTime())).toMatch(/^07:36/)
    expect(momentOf(new Date(2026, 11, 29, 6, 6).getTime())).toMatch(/^\D+06:06/)
  })
  it('has the date when the weekday alone could be another week’s', () => {
    const [hour, day] = [3_600_000, 24 * 3_600_000]
    const shown = (after: number) => momentOf(Date.now() + after)
    expect(shown(23 * hour)).not.toMatch(/Sat|26/)
    expect(shown(5 * day)).toMatch(/^Wed\D+06:00/)
    // A weekly limit that has just begun: today's own weekday.
    expect(shown(7 * day - 60_000)).toMatch(/^Fri\D+1\D+05:59/)
    expect(shown(30 * day)).toMatch(/24/)
    expect(shown(-15 * day)).toMatch(/10/)
  })
  it('has the weekday once it was on another day, but not when it comes tonight', () => {
    const [hour, midnight] = [3_600_000, new Date(2026, 11, 25).getTime()]
    expect(momentOf(midnight + 3 * hour)).toMatch(/^03:00/)
    expect(momentOf(midnight - hour / 6)).toMatch(/^Thu\D+11:50/)
    vi.setSystemTime(midnight - hour)
    expect(momentOf(midnight + 2 * hour)).toMatch(/^02:00/)
  })
})
