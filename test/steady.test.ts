import { assert, describe, it } from '@effect/vitest'
import { makeSteady } from '../src/backend/steady.ts'

describe('makeSteady', () => {
  it('is so from the start, and after a sleep only once the Mac is awake for a minute', () => {
    const isSteady = makeSteady()
    const looks = [0, 20, 40, 3600, 3602, 7200, 7220, 7240, 7260, 7280].map((second) => isSteady(second * 1000))
    assert.deepStrictEqual(looks, [true, true, true, false, false, false, false, false, true, true])
  })
  it('doesn’t wait for the old time when the clock is set back', () => {
    const isSteady = makeSteady()
    assert.deepStrictEqual(
      [3600, 0, 40, 60].map((second) => isSteady(second * 1000)),
      [true, false, false, true],
    )
  })
})
