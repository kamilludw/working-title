import { assert, describe, it, vi } from '@effect/vitest'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { readAt, unhurried } from '../src/backend/git/handlers.ts'
import { inTurn } from '../src/backend/git/turns.ts'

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

describe('reading what changed in a repo', () => {
  /** When each read began, with ones of a second, and changes and the app's own actions at these times. */
  const beganAt = async (at: {
    readonly changes?: ReadonlyArray<number>
    readonly actions?: ReadonlyArray<number>
  }) => {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] })
    try {
      const start = performance.now()
      const began: Array<number> = []
      const changes = Effect.runSync(Queue.unbounded<void>())
      const read = Effect.andThen(
        Effect.sync(() => began.push(performance.now() - start)),
        Effect.sleep(1_000),
      )
      const fiber = Effect.runFork(Stream.runDrain(readAt('/shop', Stream.fromQueue(changes), read)))
      Queue.offerUnsafe(changes, undefined)
      for (let time = 0; time <= 10_000; time += 100) {
        if (at.changes?.includes(time)) Queue.offerUnsafe(changes, undefined)
        if (at.actions?.includes(time)) await Effect.runPromiseExit(inTurn('/shop')(Effect.fail('refused')))
        // Fibers go on in steps that aren't timers.
        for (let step = 0; step < 20; step++) await new Promise((resolve) => setImmediate(resolve))
        await vi.advanceTimersByTimeAsync(100)
      }
      await Effect.runPromise(Fiber.interrupt(fiber))
      return began
    } finally {
      vi.useRealTimers()
    }
  }

  it('rests after what an agent changed, but not after what the app did, also when that failed', async () => {
    assert.deepStrictEqual(await beganAt({ changes: [1_500] }), [0, 3_000])
    assert.deepStrictEqual(await beganAt({ actions: [1_500] }), [0, 1_500])
    // It waits for the rest already.
    assert.deepStrictEqual(await beganAt({ changes: [1_200], actions: [1_500] }), [0, 1_500, 4_500])
  })

  it('reads once more without a rest when the app did something meanwhile', async () => {
    assert.deepStrictEqual(await beganAt({ actions: [500] }), [0, 1_000])
    assert.deepStrictEqual(await beganAt({ changes: [200, 300], actions: [400, 500, 600] }), [0, 1_000])
  })
})
