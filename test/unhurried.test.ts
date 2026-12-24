import { assert, describe, it, vi } from '@effect/vitest'
import { Effect } from 'effect'
import { unhurried } from '../src/backend/git/handlers.ts'

describe('unhurried', () => {
  it('rests twice as long as the last time took, but never for long', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    try {
      const restAfter = async (took: number) => {
        let ended = 0
        const read = unhurried(
          Effect.andThen(
            Effect.sleep(took),
            Effect.sync(() => (ended = Date.now())),
          ),
        )
        const both = Effect.runPromise(Effect.andThen(read, read))
        await vi.advanceTimersByTimeAsync(took)
        const first = ended
        await vi.advanceTimersByTimeAsync(120_000)
        await both
        return ended - first - took
      }
      assert.strictEqual(await restAfter(100), 200)
      assert.strictEqual(await restAfter(8_000), 5_000)
    } finally {
      vi.useRealTimers()
    }
  })
})
