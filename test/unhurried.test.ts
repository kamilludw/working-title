import { assert, describe, it, vi } from '@effect/vitest'
import { Effect } from 'effect'
import { unhurried } from '../src/backend/git/handlers.ts'

describe('unhurried', () => {
  it('rests twice as long as the last time took, but never for long', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    try {
      const restAfter = async (took: number, clockSetBack = 0) => {
        let ended = 0
        const read = unhurried(
          Effect.andThen(
            Effect.sleep(took),
            Effect.sync(() => (ended = performance.now())),
          ),
        )
        const one = Effect.runPromise(read)
        await vi.advanceTimersByTimeAsync(took)
        await one
        const first = ended
        vi.setSystemTime(Date.now() - clockSetBack)
        const other = Effect.runPromise(read)
        await vi.advanceTimersByTimeAsync(120_000)
        await other
        return ended - first - took
      }
      assert.strictEqual(await restAfter(100), 200)
      assert.strictEqual(await restAfter(8_000), 5_000)
      assert.strictEqual(await restAfter(100, 60_000), 200)
    } finally {
      vi.useRealTimers()
    }
  })
})
