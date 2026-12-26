import { assert, it } from '@effect/vitest'
import { timeLeft } from '../src/renderer/leavingChats.ts'

it('a deleted chat can come back for ten seconds, whatever happens to the window or the clock', () => {
  assert.strictEqual(timeLeft(100_000, 100_000), 10_000)
  assert.strictEqual(timeLeft(100_000, 104_000), 6_000)
  assert.strictEqual(timeLeft(100_000, 200_000), 0)
  // The clock was set back.
  assert.strictEqual(timeLeft(100_000, 50_000), 10_000)
  // From an older build.
  assert.strictEqual(timeLeft(undefined, 100_000), 0)
})
