import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Context, Effect, Layer, Option, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Exec } from '../src/backend/Exec.ts'
import { saidIn } from '../src/backend/handOver.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Store } from '../src/backend/Store.ts'
import { layer as sleeps } from '../src/backend/sleeps.ts'
import { Threads } from '../src/backend/Threads.ts'
import { afterReply, replyAtEnd } from '../src/renderer/rows.ts'
import { type Item, type ItemContent, ItemId, ThreadId } from '../src/shared/domain.ts'
import { mayGoOnAlone } from '../src/shared/limits.ts'
import { sleptText } from '../src/shared/obstacleText.ts'
import { seenIn } from '../src/shared/openQuestions.ts'
import { toHandOver } from '../src/shared/transcript.ts'
import { pretending } from './agents.ts'
import { sleepingMac } from './sleeping.ts'
import { soon } from './soon.ts'

const MINUTE = 60_000

const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), 'sleeps-'))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const context = yield* Layer.build(
    sleeps.pipe(
      Layer.provideMerge(Threads.layer),
      Layer.provide(pretending(dir)),
      Layer.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
      Layer.provideMerge(Store.layer(join(dir, 'data.db'))),
    ),
  )
  const threads = Context.get(context, Threads)
  const { id: projectId } = yield* threads.addProject(dir)
  const items = (id: ThreadId) =>
    Stream.runHead(threads.watch(id)).pipe(
      Effect.map(Option.getOrThrow),
      Effect.map((first) => (first._tag === 'Snapshot' ? first.items : [])),
    )
  const until = <A, E>(read: Effect.Effect<A, E>, is: (value: A) => boolean) =>
    read.pipe(
      Effect.tap((value) => (is(value) ? Effect.void : Effect.promise(() => new Promise((go) => setTimeout(go, 20))))),
      Effect.repeat({ until: is }),
      soon,
    )
  /** Real time for what the clock of the test has started. */
  const moment = Effect.promise(() => new Promise((go) => setTimeout(go, 200)))
  return {
    threads,
    until,
    items,
    /** Every line about a sleep, in minutes. */
    lines: (id: ThreadId) =>
      Effect.andThen(
        moment,
        Effect.map(items(id), (all) =>
          all.flatMap(({ content }) => (content._tag === 'Slept' ? [(content.until - content.from) / MINUTE] : [])),
        ),
      ),
    begin: Effect.fnUntraced(function* (text: string) {
      const { id } = yield* threads.createThread(projectId)
      yield* threads.sendTurn(id, text)
      yield* until(threads.findThread(id), ({ state }) => state._tag !== 'Idle' && state._tag !== 'Starting')
      yield* moment
      return id
    }),
  }
})

describe('a sleep of the Mac', () => {
  it.effect(
    'is one line in the chats that were at work, from five minutes on',
    () =>
      Effect.gen(function* () {
        const mac = yield* sleepingMac
        yield* Effect.gen(function* () {
          const { begin, items, lines, threads } = yield* setup
          const [works, asks] = [yield* begin('wait'), yield* begin('approve this')]
          yield* TestClock.adjust('20 seconds')
          yield* mac.sleep(3 * MINUTE)
          yield* TestClock.adjust('20 seconds')
          assert.deepStrictEqual(yield* lines(works), [])
          yield* TestClock.adjust('2 minutes')
          yield* mac.sleep(6 * MINUTE)
          yield* TestClock.adjust('20 seconds')
          assert.deepStrictEqual((yield* lines(works)).map(Math.round), [6])
          assert.deepStrictEqual(yield* lines(asks), [])
          // Nothing to hear about.
          assert.isNull((yield* threads.findThread(works)).unread)
          assert.strictEqual((yield* items(works)).at(-1)?.content._tag, 'Slept')
        }).pipe(Effect.provide(mac.layer))
      }),
    120_000,
  )

  it.effect(
    'goes on when the Mac was only awake for a moment, also when none of them was long',
    () =>
      Effect.gen(function* () {
        const mac = yield* sleepingMac
        yield* Effect.gen(function* () {
          const { begin, lines } = yield* setup
          const id = yield* begin('wait')
          yield* TestClock.adjust('20 seconds')
          for (let count = 0; count < 3; count++) {
            yield* mac.sleep(3 * MINUTE)
            yield* TestClock.adjust('30 seconds')
          }
          const [slept, ...others] = yield* lines(id)
          assert.isAbove(slept ?? 0, 9)
          assert.deepStrictEqual(others, [])
          yield* TestClock.adjust('70 seconds')
          yield* mac.sleep(10 * MINUTE)
          yield* TestClock.adjust('20 seconds')
          assert.strictEqual((yield* lines(id)).length, 2)
        }).pipe(Effect.provide(mac.layer))
      }),
    120_000,
  )

  it('names the days once it was as long as one', () => {
    const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).getTime()
    const text = (from: number, until: number) => sleptText({ from, until })
    assert.strictEqual(text(at(28, 23, 40), at(29, 7, 55)), 'The Mac slept from 23:40 to 07:55.')
    assert.strictEqual(
      text(at(28, 23, 40), at(29, 23, 40)),
      'The Mac slept from Mon 28 Dec, 23:40 to Tue 29 Dec, 23:40.',
    )
  })

  const item = (id: string, content: ItemContent, status: Item['status'] = 'completed'): Item => ({
    id: ItemId.make(id),
    status,
    content,
  })
  const asked = item('asked', { _tag: 'UserMessage', text: 'x' })
  const said = item('said', { _tag: 'AgentMessage', text: 'Done.' })
  const slept = item('slept', { _tag: 'Slept', from: 0, until: 1 })
  it('is no message, and nothing that an agent did', () => {
    assert.strictEqual(replyAtEnd([asked, said, slept])?.id, 'said')
    assert.isNull(afterReply([asked, said, slept], 'said'))
    assert.deepStrictEqual(toHandOver([asked, slept]), [])
    assert.deepStrictEqual(
      saidIn(ThreadId.make('fork'), [said, slept]).map(({ content }) => content._tag),
      ['AgentMessage'],
    )
    // A fork doesn't have it, so nothing may be named by it.
    assert.strictEqual(seenIn([asked, said, slept]).upTo, 'said')
    const resetsAt = Date.now() + 3_600_000
    const obstacle = { _tag: 'Limit', limit: null, resetsAt } as const
    const thread = {
      ...{ account: 'a', providerThreadOf: 'a', archived: false, queue: [] },
      state: { _tag: 'Failed', reason: 'x', obstacle },
    } as unknown as Parameters<typeof mayGoOnAlone>[0]
    const again = item('again', { _tag: 'UserMessage', text: 'x', by: 'limit' })
    assert.isTrue(mayGoOnAlone(thread, [asked, again, said], 'hours', Date.now()))
    assert.isFalse(mayGoOnAlone(thread, [asked, again, slept], 'hours', Date.now()))
  })

  it.live('stays behind when the chat is forked', () =>
    Effect.gen(function* () {
      const { begin, items, threads, until } = yield* setup
      const id = yield* begin('slow')
      yield* until(threads.findThread(id), ({ state }) => state._tag === 'Idle')
      yield* threads.putItem(id, slept)
      const fork = yield* threads.forkThread(id, null)
      assert.isFalse((yield* items(fork.id)).some(({ content }) => content._tag === 'Slept'))
    }).pipe(Effect.scoped),
  )
})
