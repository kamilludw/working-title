import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Clock, Effect, Fiber, Layer } from 'effect'
import { TestClock } from 'effect/testing'
import { Drivers, ProviderError, type ResetAttempt, type ResetOutcome } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import * as fakeDriver from '../src/backend/fakeDriver.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Store } from '../src/backend/Store.ts'
import { makeSavedReset } from '../src/backend/savedReset.ts'
import { Threads } from '../src/backend/Threads.ts'
import { AccountId, type PlanUse, type ThreadId, UNSET } from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { pretending } from './agents.ts'

const CODEX = AccountId.make('codex')
const temporary = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'saved-reset-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)

/** A stand-in for Codex's account. `lost`: the next answer never comes, though the reset was used. */
const makePlan = (outcome: ResetOutcome = 'reset') => ({
  outcome,
  percent: 100,
  resetsAt: null as number | null,
  /** What Codex says of it, if not what the percentage does. */
  allowed: undefined as boolean | null | undefined,
  /** A model whose own week is used up. */
  model: null as string | null,
  helps: true,
  lost: false,
  saved: [{ id: 'a', until: null }] as ReadonlyArray<{ readonly id: string; readonly until: number | null }>,
  tries: [] as Array<ResetAttempt>,
})
type Plan = ReturnType<typeof makePlan>

const layerOn = (dir: string, plan: Plan) =>
  Threads.layer.pipe(
    Layer.provideMerge(
      pretending(
        dir,
        Layer.effect(
          Drivers,
          Effect.map(Drivers, (all) => ({
            ...all,
            codex: {
              ...all.codex,
              usage: () =>
                Effect.sync((): PlanUse => {
                  const [first] = plan.saved
                  const limit = { period: 'Week', model: null, percent: plan.percent, resetsAt: plan.resetsAt }
                  const resets = first && { count: plan.saved.length, first }
                  const { allowed = plan.percent < 100 } = plan
                  const own = plan.model === null ? [] : [{ ...limit, model: plan.model, percent: 100 }]
                  return { limits: [limit, ...own], allowed, ...(resets && { resets }) }
                }),
              useReset: (attempt: ResetAttempt) =>
                Effect.suspend(() => {
                  const isAgain = plan.tries.some(({ key }) => key === attempt.key)
                  plan.tries.push(attempt)
                  if (plan.outcome === 'reset' && !isAgain) {
                    plan.saved = plan.saved.slice(1)
                    if (plan.helps) plan.percent = 0
                  }
                  if (plan.lost) return new ProviderError({ message: 'Codex didn’t answer. Try again.' })
                  return Effect.succeed(isAgain ? 'alreadyRedeemed' : plan.outcome)
                }),
            },
          })),
        ).pipe(Layer.provide(fakeDriver.layer)),
      ),
    ),
    Layer.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
    Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
    Layer.fresh,
  )

const stopped = Effect.fnUntraced(function* (dir: string, model: string | null = null) {
  const threads = yield* Threads
  const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
  yield* threads.configureThread(id, CODEX, { ...UNSET, model })
  yield* threads.sendTurn(id, 'limit 3600')
  yield* settled(id, 'Failed')
  return id
})
const settled = Effect.fnUntraced(function* (id: ThreadId, tag: string) {
  const threads = yield* Threads
  yield* Effect.repeat(
    Effect.andThen(
      Effect.promise(() => new Promise(setImmediate)),
      threads.findThread(id),
    ),
    {
      until: ({ state }) => state._tag === tag,
    },
  )
})
/** How often it was asked to go on. */
const wentOn = Effect.fnUntraced(function* (id: ThreadId) {
  const items = (yield* (yield* Threads).peek(id))?.items ?? []
  return items.filter(({ content }) => content._tag === 'UserMessage' && content.text === GO_ON.text).length
})
/** Lets the time pass that it gives a reset to show, whenever it comes to wait for it. */
const inTime = Effect.fnUntraced(function* <A, E, R>(use: Effect.Effect<A, E, R>) {
  const fiber = yield* Effect.forkChild(Effect.exit(use))
  while (!fiber.pollUnsafe()) {
    yield* TestClock.adjust('1 second')
    // Slowly, or the limit would end by its own time first.
    yield* Effect.promise(() => new Promise((next) => setTimeout(next, 5)))
  }
  return yield* Effect.flatten(Fiber.join(fiber))
})
const using = Effect.fnUntraced(function* (id: ThreadId) {
  return yield* inTime((yield* makeSavedReset).use(id))
})
const on = (
  plan: Plan,
  run: (dir: string) => Effect.Effect<void, unknown, Layer.Success<ReturnType<typeof layerOn>>>,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now())
    const dir = yield* temporary
    yield* run(dir).pipe(Effect.provide(layerOn(dir, plan)), Effect.scoped)
  })

describe('a saved reset of Codex', () => {
  it.effect('is used once, and the chat goes on', () => {
    const plan = makePlan()
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        assert.deepStrictEqual(yield* (yield* makeSavedReset).read(CODEX), { count: 1, until: null })
        assert.strictEqual(yield* using(id), 'goesOn')
        yield* settled(id, 'Idle')
        assert.strictEqual(yield* wentOn(id), 1)
        assert.lengthOf(plan.tries, 1)
        assert.strictEqual(plan.tries[0]?.creditId, 'a')
        assert.isNull(yield* (yield* makeSavedReset).read(CODEX))
        // The chat works again, so a second click finds nothing to do.
        assert.include((yield* Effect.flip(using(id))).message, 'No limit stops')
        assert.lengthOf(plan.tries, 1)
      }),
    )
  })

  it.effect('takes the place of the wait for the end of the limit', () => {
    const plan = makePlan()
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const threads = yield* Threads
        const id = yield* stopped(dir)
        yield* threads.continueAfterLimit(id)
        assert.strictEqual(yield* using(id), 'goesOn')
        yield* settled(id, 'Idle')
        assert.strictEqual(yield* wentOn(id), 1)
        assert.deepStrictEqual((yield* threads.findThread(id)).queue, [])
      }),
    )
  })

  it.effect('is tried again as it was when nobody knows how it ended, also after a restart', () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.now())
      const dir = yield* temporary
      const plan = makePlan()
      plan.saved = [...plan.saved, { id: 'b', until: null }]
      plan.lost = true
      plan.helps = false
      const id = yield* Effect.gen(function* () {
        const id = yield* stopped(dir)
        assert.include((yield* Effect.flip(using(id))).message, 'didn’t answer')
        assert.strictEqual(yield* wentOn(id), 0)
        return id
      }).pipe(Effect.provide(layerOn(dir, plan)), Effect.scoped)
      yield* Effect.gen(function* () {
        plan.lost = false
        assert.strictEqual(yield* using(id), 'usedBefore')
        assert.deepStrictEqual(plan.tries[1], plan.tries[0])
        assert.lengthOf(plan.saved, 1)
        // That one is settled, so the next click means another.
        plan.helps = true
        assert.strictEqual(yield* using(id), 'goesOn')
        assert.strictEqual(plan.tries[2]?.creditId, 'b')
        assert.notStrictEqual(plan.tries[2]?.key, plan.tries[0]?.key)
      }).pipe(Effect.provide(layerOn(dir, plan)), Effect.scoped)
    }),
  )

  it.effect('goes on when an earlier try did it after all', () => {
    const plan = makePlan()
    plan.lost = true
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        yield* Effect.flip(using(id))
        plan.lost = false
        // Codex may still say what was so before.
        plan.percent = 100
        const saved = yield* makeSavedReset
        const fiber = yield* Effect.forkChild(saved.use(id))
        yield* Effect.repeat(
          Effect.promise(() => new Promise(setImmediate)),
          { until: () => plan.tries.length === 2 },
        )
        plan.percent = 0
        yield* TestClock.adjust('10 seconds')
        assert.strictEqual(yield* Fiber.join(fiber), 'goesOn')
        assert.strictEqual(plan.tries[1]?.key, plan.tries[0]?.key)
      }),
    )
  })

  it.effect.each(['a click finds it over', 'its time has passed'] as const)(
    'is a new one at a later limit, once %s',
    (end) => {
      const plan = makePlan()
      plan.lost = true
      return on(plan, (dir) =>
        Effect.gen(function* () {
          plan.resetsAt = (yield* Clock.currentTimeMillis) + 3_600_000
          const id = yield* stopped(dir)
          yield* Effect.flip(using(id))
          plan.lost = false
          if (end === 'its time has passed') yield* TestClock.adjust('2 hours')
          else assert.strictEqual(yield* using(id), 'goesOn')
          plan.percent = 100
          plan.resetsAt = null
          plan.saved = [{ id: 'b', until: null }]
          assert.strictEqual(yield* using(yield* stopped(dir)), 'goesOn')
          assert.deepStrictEqual(
            plan.tries.map(({ creditId }) => creditId),
            ['a', 'b'],
          )
          assert.notStrictEqual(plan.tries[1]?.key, plan.tries[0]?.key)
        }),
      )
    },
  )

  it.effect('is still tried again as it was after a chat went on that this limit doesn’t stop', () => {
    const plan = makePlan()
    plan.percent = 3
    plan.model = 'GPT-6-Sol'
    plan.lost = true
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        yield* Effect.flip(using(id))
        plan.lost = false
        assert.strictEqual(yield* using(yield* stopped(dir, 'sol-5')), 'goesOn')
        assert.strictEqual(yield* using(id), 'usedBefore')
        assert.deepStrictEqual(plan.tries[1], plan.tries[0])
      }),
    )
  })

  it.effect.each(['nothingToReset', 'noCredit', 'noEffect'] as const)('sends nothing after “%s”', (end) => {
    const plan = makePlan(end === 'noEffect' ? 'reset' : end)
    plan.helps = false
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        assert.strictEqual(yield* using(id), end)
        assert.strictEqual(yield* wentOn(id), 0)
        assert.strictEqual((yield* (yield* Threads).findThread(id)).state._tag, 'Failed')
      }),
    )
  })

  it.effect('is kept when the limit is over already, or there is none', () => {
    const plan = makePlan()
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        plan.saved = []
        assert.strictEqual(yield* using(id), 'noCredit')
        plan.percent = 3
        assert.strictEqual(yield* using(id), 'goesOn')
        assert.deepStrictEqual(plan.tries, [])
      }),
    )
  })

  it.effect('goes by what Codex says of the limit, not by the percentage', () => {
    const plan = makePlan()
    plan.saved = [...plan.saved, { id: 'b', until: null }]
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const id = yield* stopped(dir)
        plan.percent = 99
        plan.allowed = false
        assert.strictEqual(yield* using(id), 'noEffect')
        assert.lengthOf(plan.tries, 1)
        assert.strictEqual(yield* wentOn(id), 0)
        // It doesn't know, so the percentage counts.
        plan.allowed = null
        assert.strictEqual(yield* using(id), 'goesOn')
        assert.lengthOf(plan.tries, 1)
      }),
    )
  })

  it.effect('is not for the limit of a model that the chat doesn’t use', () => {
    const plan = makePlan()
    plan.model = 'Spark'
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const other = yield* stopped(dir)
        assert.strictEqual(yield* using(yield* stopped(dir)), 'goesOn')
        assert.lengthOf(plan.tries, 1)
        plan.saved = [{ id: 'b', until: null }]
        assert.strictEqual(yield* using(other), 'goesOn')
        assert.lengthOf(plan.tries, 1)
        const own = yield* stopped(dir)
        plan.model = 'GPT-6-Sol'
        assert.strictEqual(yield* using(own), 'noEffect')
        assert.lengthOf(plan.tries, 2)
      }),
    )
  })

  it.effect('is used once for two chats at the same time', () => {
    const plan = makePlan()
    plan.saved = [...plan.saved, { id: 'b', until: null }]
    return on(plan, (dir) =>
      Effect.gen(function* () {
        const ids = [yield* stopped(dir), yield* stopped(dir)]
        const saved = yield* makeSavedReset
        const both = yield* inTime(Effect.forEach(ids, saved.use, { concurrency: 2 }))
        assert.deepStrictEqual(both, ['goesOn', 'goesOn'])
        assert.lengthOf(plan.tries, 1)
      }),
    )
  })
})
