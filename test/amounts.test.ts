import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { momentOf } from '../src/shared/obstacleText.ts'

describe('a time', () => {
  beforeEach(() => void vi.useFakeTimers({ now: new Date(2026, 11, 25, 6, 0) }))
  afterEach(() => void vi.useRealTimers())
  it('has two digits for the hour, with and without the day', () => {
    expect(momentOf(new Date(2026, 11, 25, 7, 36).getTime())).toMatch(/^07:36/)
    expect(momentOf(new Date(2026, 11, 29, 6, 6).getTime())).toMatch(/^\D+06:06/)
  })
})
