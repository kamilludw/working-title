import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Exit, Layer, Option, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { vi } from 'vitest'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { type NewSchedule, Schedules } from '../src/backend/Schedules.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { refreshTimeZone } from '../src/backend/timeZone.ts'
import { AccountId, isActive, UNSET, type UsageLimit } from '../src/shared/domain.ts'
import { momentOf } from '../src/shared/obstacleText.ts'
import { leftOverText, nextRun, ScheduleId, type When } from '../src/shared/schedule.ts'
import { pretending, pretendingIn } from './agents.ts'
import { sleepingMac } from './sleeping.ts'

vi.mock('../src/backend/timeZone.ts', { spy: true })

const at = (text: string) => new Date(text).getTime()

describe('nextRun', () => {
  const weekdays: When = { _tag: 'Weekly', days: [1, 2, 3, 4, 5], time: '09:30' }
  it('finds the next wanted day and time, never the moment itself', () => {
    // A Wednesday.
    assert.strictEqual(nextRun(weekdays, at('2026-12-23T08:00')), at('2026-12-23T09:30'))
    assert.strictEqual(nextRun(weekdays, at('2026-12-23T09:30')), at('2026-12-24T09:30'))
    assert.strictEqual(nextRun(weekdays, at('2026-12-25T10:00')), at('2026-12-28T09:30'))
    assert.strictEqual(nextRun({ ...weekdays, days: [3] }, at('2026-12-23T09:30')), at('2026-12-30T09:30'))
  })
  it('keeps the time of day when the clocks change', () => {
    const daily: When = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:30' }
    let now = at('2027-03-20T00:00')
    for (let day = 0; day < 15; day++) {
      now = nextRun(daily, now) ?? 0
      assert.strictEqual(new Date(now).getHours(), 9)
      assert.strictEqual(new Date(now).getDate(), new Date(2027, 2, 20 + day).getDate())
    }
  })
  it('comes every few hours from midnight, on the wanted days', () => {
    const when: When = { _tag: 'Hourly', days: [3, 4], every: 8 }
    const from = (text: string) => nextRun(when, at(text))
    // A Wednesday.
    assert.strictEqual(from('2026-12-22T09:00'), at('2026-12-23T00:00'))
    assert.strictEqual(from('2026-12-23T00:00'), at('2026-12-23T08:00'))
    assert.strictEqual(from('2026-12-23T16:01'), at('2026-12-24T00:00'))
    assert.strictEqual(from('2026-12-24T16:00'), at('2026-12-30T00:00'))
  })
  it('comes every few hours also when the clocks change, and never twice', () => {
    const { TZ } = process.env
    process.env.TZ = 'Europe/London'
    try {
      const days = [0, 1, 2, 3, 4, 5, 6] as const
      const hoursOf = (every: 1 | 2, day: string) => {
        const found: Array<number> = []
        for (let now = at(`${day}T00:00`) - 1; ; ) {
          now = nextRun({ _tag: 'Hourly', days, every }, now) ?? 0
          if (new Date(now).getDate() !== Number(day.slice(-2))) return found
          found.push(new Date(now).getHours())
        }
      }
      // At 1:00 it becomes 2:00.
      assert.deepStrictEqual(hoursOf(2, '2027-03-28'), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22])
      assert.strictEqual(hoursOf(1, '2027-03-28').length, 23)
      // At 2:00 it becomes 1:00.
      assert.deepStrictEqual(hoursOf(2, '2027-10-31'), [0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22])
      assert.strictEqual(new Set(hoursOf(1, '2027-10-31')).size, 24)
      assert.strictEqual(hoursOf(1, '2027-10-31').length, 24)
    } finally {
      if (TZ === undefined) delete process.env.TZ
      else process.env.TZ = TZ
    }
  })
  it('runs once only once', () => {
    const once: When = { _tag: 'Once', at: '2027-01-04T09:30' }
    assert.strictEqual(nextRun(once, at('2027-01-01T00:00')), at('2027-01-04T09:30'))
    assert.isNull(nextRun(once, at('2027-01-04T09:30')))
  })
})

it('says from when one waits for what is left over, and never only without a limit of a week', () => {
  const hour = 3_600_000
  const now = Date.now()
  const limit = (period: string, resetsAt: number | null): UsageLimit => ({
    period,
    model: null,
    percent: 20,
    resetsAt,
  })
  const text = (...limits: ReadonlyArray<UsageLimit>) => leftOverText(limits, 0, now)
  const hours = limit('5 hours', now + hour)
  assert.strictEqual(text(hours, limit('Week', now + 50 * hour)), `if 30% is left, from ${momentOf(now + 26 * hour)}`)
  assert.strictEqual(text(hours, limit('Week', now - hour)), 'if 30% is left', 'read before the week was over')
  assert.strictEqual(text(hours, limit('Week', null)), 'if 30% is left')
  assert.strictEqual(text(hours), 'never: this account has no weekly limit')
  assert.strictEqual(leftOverText(null, 0, now), 'if 30% is left')
})

describe('Schedules', () => {
  const layerOn = (dir: string, threads = Threads.layer, agents = pretending) =>
    Schedules.layer.pipe(
      Layer.provideMerge(threads),
      Layer.provide(agents(dir)),
      Layer.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))),
      Layer.provide(Store.layer(join(dir, 'data.db'))),
      Layer.fresh,
    )
  const titles = Effect.flatMap(Threads, (threads) =>
    threads.workspace.pipe(
      Stream.take(1),
      Stream.runCollect,
      Effect.map(([workspace]) => workspace?.threads.map(({ permission, title }) => `${title} ${permission}`)),
    ),
  )

  /** Starting takes real time, which the clock of the test doesn't wait for. */
  const untilTitles = (isDone: (titles: ReadonlyArray<string>) => boolean) =>
    Effect.flatMap(Threads, (threads) =>
      threads.workspace.pipe(
        Stream.takeUntil((all) => isDone(all.threads.map(({ permission, title }) => `${title} ${permission}`))),
        Stream.runDrain,
      ),
    )
  const untilCount = (count: number) => untilTitles(({ length }) => length >= count)

  it.effect('start a chat when due, once after being missed, and not at all when that was long ago', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [schedules, threads] = [yield* Schedules, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const schedule = { id: null, projectId, message: 'look', account: AccountId.make('codex'), on: true } as const
        const daily = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:30' } as const
        yield* schedules.save({ ...schedule, name: 'Checks', permission: 'edit', when: daily })
        yield* schedules.save({
          ...schedule,
          name: 'Follow up',
          permission: 'ask',
          when: { _tag: 'Once', at: '2026-12-23T10:00' },
        })
        const passed = {
          ...schedule,
          name: 'Late',
          permission: 'ask',
          when: { _tag: 'Once', at: '2020-01-01T10:00' },
        } as const
        assert.match((yield* Effect.flip(schedules.save(passed))).message, /passed/)
        yield* TestClock.adjust('1 hour')
        assert.deepStrictEqual(yield* titles, [])
        yield* TestClock.adjust('31 minutes')
        yield* untilTitles(([first]) => /^Checks · .*23.* edit$/.test(first ?? ''))
        assert.strictEqual((yield* titles)?.length, 1)
        yield* TestClock.adjust('2 hours')
        yield* untilCount(2)
        assert.strictEqual((yield* titles)?.length, 2)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      // Missed by half an hour.
      yield* TestClock.setTime(at('2026-12-24T10:00'))
      yield* Effect.gen(function* () {
        yield* TestClock.adjust('1 minute')
        yield* untilCount(3)
        assert.strictEqual((yield* titles)?.length, 3)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      // The last one missed was yesterday.
      yield* TestClock.setTime(at('2026-12-29T08:00'))
      yield* Effect.gen(function* () {
        yield* TestClock.adjust('1 minute')
        assert.strictEqual((yield* titles)?.length, 3)
        yield* TestClock.adjust('2 hours')
        yield* untilCount(4)
        assert.strictEqual((yield* titles)?.length, 4)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      // Two were missed, of which one just now.
      yield* TestClock.setTime(at('2026-12-31T10:00'))
      yield* Effect.gen(function* () {
        yield* TestClock.adjust('1 minute')
        yield* untilCount(5)
        assert.strictEqual((yield* titles)?.length, 5)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  /** A Tuesday, a day before the week resets. */
  const RESET = at('2026-12-23T09:00')
  const HOUR = 3_600_000
  /** With a schedule for each name, in an app that can be started again. */
  const leftOver = Effect.fnUntraced(function* (names: ReadonlyArray<string>, message = 'look') {
    const dir = yield* Effect.acquireRelease(
      Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
      (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
    )
    const plan = { percent: 70, resetsAt: RESET, readings: 0, model: undefined as string | undefined }
    const agents = pretendingIn({
      get percent() {
        plan.readings++
        return plan.percent
      },
      get resetsAt() {
        return plan.resetsAt
      },
      get model() {
        return plan.model
      },
    })
    const layer = layerOn(dir, Threads.layer, agents)
    yield* TestClock.setTime(RESET - 26 * HOUR)
    yield* Effect.gen(function* () {
      const { id: projectId } = yield* (yield* Threads).addProject(dir)
      const account = AccountId.make('codex')
      const look = { projectId, message, account, permission: 'ask', on: true, when: { _tag: 'LeftOver' } } as const
      for (const name of names) yield* (yield* Schedules).save({ ...look, id: ScheduleId.make(name), name })
    }).pipe(Effect.provide(layer), Effect.scoped)
    return { dir, layer, plan }
  })
  /** As starting takes real time. */
  const rest = Effect.promise(() => new Promise((done) => setTimeout(done, 150)))
  /** `count`: how many chats there are to be then. */
  const pass = Effect.fnUntraced(function* (hours: number, count = 0) {
    for (let quarter = 0; quarter < hours * 4; quarter++) {
      yield* TestClock.adjust('15 minutes')
      yield* rest
    }
    // On a busy Mac it may have missed a turn of the clock, so give it more.
    for (let turn = 0; turn < 500 && ((yield* titles)?.length ?? 0) < count; turn++) {
      yield* TestClock.adjust('20 seconds')
      yield* rest
    }
    return ((yield* titles) ?? []).map((title) => title.split(' ')[0]).toSorted()
  })

  it.effect('start for what is left on the last day of the week, one after another, once a week', () =>
    Effect.gen(function* () {
      const { layer, plan } = yield* leftOver(['One', 'Two'])
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* pass(1.75), [])
        assert.strictEqual(plan.readings, 1)
        assert.deepStrictEqual(yield* pass(0.5, 1), ['One'])
        assert.deepStrictEqual(yield* pass(0.25, 2), ['One', 'Two'])
        const { threads } = Option.getOrThrow(yield* Stream.runHead((yield* Threads).workspace))
        const chat = yield* (yield* Threads).peek(
          threads.find(({ title }) => title.startsWith('One'))?.id ?? assert.fail(),
        )
        const [why, asked] = (chat?.items ?? []).map(({ content }) => ('text' in content ? content.text : ''))
        assert.match(why ?? '', /^Started because 30% of the week was left\. It resets .*09:00\.$/)
        assert.strictEqual(asked, 'look')
        const { readings } = plan
        assert.lengthOf(yield* pass(1), 2)
        assert.strictEqual(plan.readings, readings, 'nothing can start any more')
      }).pipe(Effect.provide(layer), Effect.scoped)
      plan.resetsAt += 10 * HOUR
      yield* Effect.gen(function* () {
        assert.lengthOf(yield* pass(24, 2), 2)
      }).pipe(Effect.provide(layer), Effect.scoped)
      plan.resetsAt = RESET + 7 * 24 * HOUR
      yield* TestClock.setTime(plan.resetsAt - 23 * HOUR)
      yield* Effect.gen(function* () {
        assert.lengthOf(yield* pass(1, 4), 4)
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('leave the week alone when less than that is left, a chat works, or nobody knows of a week', () =>
    Effect.gen(function* () {
      const { dir, layer, plan } = yield* leftOver(['One'])
      yield* TestClock.setTime(RESET - 23 * HOUR)
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        plan.percent = 71
        assert.deepStrictEqual(yield* pass(0.5), [])
        plan.percent = 40
        const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
        yield* threads.configureThread(id, AccountId.make('codex'), UNSET)
        yield* threads.sendTurn(id, 'wait')
        assert.lengthOf(yield* pass(0.5), 1)
        yield* threads.interrupt(id)
        assert.include(yield* pass(0.5, 2), 'One')
      }).pipe(Effect.provide(layer), Effect.scoped)

      const other = yield* leftOver(['One'])
      const never = layerOn(other.dir, Threads.layer, (dir) => pretendingIn({ percent: 0, resetsAt: null })(dir))
      yield* TestClock.setTime(RESET - 23 * HOUR)
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* pass(1), [])
      }).pipe(Effect.provide(never), Effect.scoped)
      // It is off for an older build, which could not read what it doesn't know.
      const db = new DatabaseSync(join(other.dir, 'data.db'))
      assert.deepStrictEqual(JSON.parse(String(db.prepare('SELECT "when" FROM schedules').get()?.when)), {
        ...{ _tag: 'Once', at: '1970-01-01T00:00' },
      })
      db.close()
    }).pipe(Effect.scoped),
  )

  it.effect('leave the week alone while the model that they would run with is used up', () =>
    Effect.gen(function* () {
      const { dir, layer, plan } = yield* leftOver(['One'])
      yield* TestClock.setTime(RESET - 23 * HOUR)
      plan.model = 'GPT-6-Sol'
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        assert.deepStrictEqual(yield* pass(0.5), [])
        const { id } = yield* threads.createThread((yield* threads.addProject(dir)).id)
        yield* threads.configureThread(id, AccountId.make('codex'), { ...UNSET, model: 'sol-5' })
        assert.include(yield* pass(0.5, 2), 'One')
      }).pipe(Effect.provide(layer), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('tell of a single one that was missed by too long, but not of one that comes again', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-28T08:00'))
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const account = AccountId.make('codex')
        const look = { id: null, projectId, message: 'look', account, permission: 'ask', on: true } as const
        const { save } = yield* Schedules
        yield* save({ ...look, name: 'Once', when: { _tag: 'Once', at: '2026-12-31T18:00' } })
        yield* save({ ...look, name: 'Fridays', when: { _tag: 'Weekly', days: [5], time: '18:00' } })
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* TestClock.setTime(at('2027-01-04T08:00'))
      yield* Effect.gen(function* () {
        const threads = yield* Threads
        yield* TestClock.adjust('1 minute')
        const all = yield* Stream.runHead(
          threads.workspace.pipe(Stream.filter((all) => all.threads.some(({ unread }) => unread !== null))),
        )
        const chats = Option.getOrThrow(all).threads
        assert.deepStrictEqual(
          chats.map(({ state, title }) => [title.split(' ')[0], state._tag]),
          [['Once', 'Idle']],
        )
        const [chat] = chats
        const items = chat && (yield* threads.peek(chat.id))?.items
        assert.lengthOf(items ?? [], 1)
        assert.match(JSON.stringify(items), /was not started[^"]*31[^"]*look/)
        const [schedules] = yield* Stream.runCollect(Stream.take((yield* Schedules).all, 1))
        assert.deepStrictEqual(
          schedules?.map(({ on }) => on),
          [false, true],
        )
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)

      yield* Effect.gen(function* () {
        yield* TestClock.adjust('1 minute')
        assert.lengthOf((yield* titles) ?? [], 1)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('keep the one chat, with its message, when the app quits while it starts', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const starting = yield* Deferred.make<void>()
      const slow = Layer.effect(
        Threads,
        Effect.map(Threads, (threads) =>
          Threads.of({
            ...threads,
            renameThread: (id, title) =>
              Deferred.succeed(starting, undefined).pipe(
                Effect.andThen(Effect.promise(() => new Promise((done) => setTimeout(done, 50)))),
                Effect.andThen(threads.renameThread(id, title)),
              ),
          }),
        ),
      ).pipe(Layer.provideMerge(Threads.layer))
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const app = yield* Scope.make()
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const when = { _tag: 'Once', at: '2026-12-23T08:10' } as const
        const account = AccountId.make('codex')
        const look = {
          id: null,
          projectId,
          name: 'Look',
          message: 'look',
          account,
          permission: 'ask',
          on: true,
        } as const
        yield* (yield* Schedules).save({ ...look, when })
        yield* TestClock.adjust('11 minutes')
        yield* Deferred.await(starting)
      }).pipe(Effect.provide(yield* Layer.buildWithScope(layerOn(dir, slow), app)))
      yield* Scope.close(app, Exit.void)

      yield* Effect.gen(function* () {
        const threads = yield* Threads
        yield* TestClock.adjust('1 minute')
        const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
        assert.deepStrictEqual(
          workspace?.threads.map(({ title }) => title.split(' ')[0]),
          ['Look'],
        )
        const [chat] = workspace?.threads ?? []
        if (!chat) return assert.fail('no chat')
        const first = yield* Stream.runHead(threads.watch(chat.id))
        assert.match(JSON.stringify(first), /"text":"look"/)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('don’t start another run while the last one waits for its plan', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-22T09:00'))
      yield* Effect.gen(function* () {
        const [schedules, threads] = [yield* Schedules, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const daily = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:30' } as const
        const account = AccountId.make('codex')
        const look = { id: null, projectId, account, permission: 'ask', on: true, when: daily } as const
        yield* schedules.save({ ...look, name: 'Look', message: 'limit 2026-12-25T06:00' })
        yield* TestClock.adjust('31 minutes')
        const [chat] = Option.getOrThrow(
          yield* Stream.runHead(
            threads.workspace.pipe(
              Stream.map((all) => all.threads),
              Stream.filter(([first]) => first?.state._tag === 'Failed'),
            ),
          ),
        )
        if (!chat) return assert.fail('no chat')
        yield* threads.continueAfterLimit(chat.id, 'limit')
        yield* TestClock.adjust('2 days')
        yield* rest
        assert.lengthOf((yield* titles) ?? [], 1)
        const [waiting] = (yield* threads.findThread(chat.id)).queue
        yield* threads.unqueueMessage(chat.id, waiting?.id ?? assert.fail())
        yield* TestClock.adjust('1 day')
        yield* untilCount(2)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('wait after a sleep until the Mac is there to stay', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const when = { _tag: 'Once', at: '2026-12-23T08:30' } as const
        const account = AccountId.make('codex')
        const look = { projectId, name: 'Look', message: 'look', account, permission: 'ask', on: true } as const
        yield* (yield* Schedules).save({ id: null, ...look, when })
        for (let wake = 0; wake < 3; wake++) {
          yield* mac.sleep(3_600_000)
          yield* TestClock.adjust('25 seconds')
        }
        const [saved] = yield* Stream.runCollect(Stream.take((yield* Schedules).all, 1))
        assert.isTrue(saved?.[0]?.on)
        yield* TestClock.adjust('1 minute')
        yield* untilCount(1)
      }).pipe(Effect.provide(layerOn(dir).pipe(Layer.provide(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('still start with their new text when they are corrected just after their time', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T07:00'))
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        const [schedules, threads] = [yield* Schedules, yield* Threads]
        // By the clock of the Mac, as in the app.
        const save = (schedule: NewSchedule) => Effect.provide(schedules.save(schedule), mac.layer)
        const { id: projectId } = yield* threads.addProject(dir)
        const account = AccountId.make('codex')
        const look = { projectId, message: 'look', account, permission: 'ask', on: true } as const
        const daily = (time: string, days: readonly [0 | 3, ...ReadonlyArray<0 | 3>] = [0, 3]) =>
          ({ ...look, when: { _tag: 'Weekly', days, time } }) as const
        const once = { ...look, name: 'Once', when: { _tag: 'Once', at: '2026-12-23T08:03' } } as const
        for (const name of ['Text', 'Moved', 'Paused'])
          yield* save({ ...daily('08:03'), id: ScheduleId.make(name), name })
        yield* save({ ...once, id: ScheduleId.make('Once') })
        yield* mac.sleep(4_200_000)
        yield* TestClock.adjust('25 seconds')
        // It is 08:10, and nothing starts yet. A Wednesday.
        const [text, moved, paused, single] = ['Text', 'Moved', 'Paused', 'Once'].map((id) => ScheduleId.make(id))
        if (!text || !moved || !paused || !single) return assert.fail('no ids')
        yield* save({ ...daily('08:03', [3, 0]), id: text, name: 'Text', message: 'look closely' })
        yield* save({ ...once, id: single, message: 'look once' })
        yield* save({ ...daily('08:04'), id: moved, name: 'Moved' })
        yield* save({ ...daily('08:03'), id: paused, name: 'Paused', on: false })
        yield* save({ ...daily('08:03'), id: paused, name: 'Paused' })
        yield* TestClock.adjust('1 minute')
        yield* untilCount(2)
        yield* save({ ...daily('08:03'), id: text, name: 'Text', message: 'again' })
        assert.match((yield* Effect.flip(save({ ...once, id: single }))).message, /passed/)
        yield* TestClock.adjust('10 minutes')
        const { threads: chats } = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
        const said = yield* Effect.forEach(chats, ({ id }) => threads.peek(id))
        assert.deepStrictEqual(
          said
            .flatMap((chat) => chat?.items ?? [])
            .flatMap(({ content }) => (content._tag === 'UserMessage' ? [content.text] : []))
            .toSorted(),
          ['look closely', 'look once'],
        )
      }).pipe(Effect.provide(layerOn(dir).pipe(Layer.provide(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go by what they are when their turn comes, also when the one before takes a while', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const [starting, go] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()]
      const by: Array<unknown> = []
      const slow = Layer.effect(
        Threads,
        Effect.map(Threads, (threads) =>
          Threads.of({
            ...threads,
            sendTurn: (...message) => {
              by.push([message[3], message[6]])
              return threads.sendTurn(...message)
            },
            renameThread: (id, title) =>
              Deferred.succeed(starting, undefined).pipe(
                Effect.andThen(Deferred.await(go)),
                Effect.andThen(threads.renameThread(id, title)),
              ),
          }),
        ),
      ).pipe(Layer.provideMerge(Threads.layer))
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const schedules = yield* Schedules
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const when = { _tag: 'Weekly', days: [3], time: '08:10' } as const
        const account = AccountId.make('codex')
        const look = { projectId, message: 'look', account, permission: 'ask', on: true, when } as const
        for (const name of ['First', 'Deleted', 'Paused', 'Last'])
          yield* schedules.save({
            ...look,
            id: ScheduleId.make(name),
            name,
            ...(name === 'Last' && { finishes: true }),
          })
        yield* TestClock.adjust('11 minutes')
        yield* Deferred.await(starting)
        yield* schedules.remove(ScheduleId.make('Deleted'))
        yield* schedules.save({ ...look, id: ScheduleId.make('Paused'), name: 'Paused', on: false })
        yield* Deferred.succeed(go, undefined)
        yield* untilTitles((all) => all.some((title) => title.startsWith('Last')))
        assert.deepStrictEqual((yield* titles)?.map((title) => title.split(' ')[0]).toSorted(), ['First', 'Last'])
        // Not as messages that the user sends.
        assert.deepStrictEqual(by, [
          ['later', undefined],
          ['later', { worksApart: true }],
        ])
        const [all] = yield* Stream.runCollect(Stream.take(schedules.all, 1))
        assert.deepStrictEqual(
          all?.map(({ name, on }) => [name, on]),
          [
            ['First', true],
            ['Paused', false],
            ['Last', true],
          ],
        )
      }).pipe(Effect.provide(layerOn(dir, slow)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('don’t count the wait after a sleep as being late', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T20:00'))
      const mac = yield* sleepingMac
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const when = { _tag: 'Once', at: '2026-12-23T21:00' } as const
        const account = AccountId.make('codex')
        const look = { projectId, name: 'Look', message: 'look', account, permission: 'ask', on: true } as const
        yield* (yield* Schedules).save({ id: null, ...look, when })
        // Until half a minute before it is 12 hours late.
        yield* mac.sleep(13 * 3_600_000 - 30_000)
        yield* TestClock.adjust('2 minutes')
        yield* untilCount(1)
      }).pipe(Effect.provide(layerOn(dir).pipe(Layer.provide(mac.layer))), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('go by the time zone the Mac is in, but once a day', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const { TZ } = process.env
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (TZ === undefined) delete process.env.TZ
          else process.env.TZ = TZ
        }),
      )
      process.env.TZ = 'Europe/London'
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const when = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '23:30' } as const
        const account = AccountId.make('codex')
        const look = { projectId, name: 'Look', message: 'look', account, permission: 'ask', on: true } as const
        yield* (yield* Schedules).save({ id: null, ...look, when })
        yield* TestClock.adjust('16 hours')
        yield* untilCount(1)
        process.env.TZ = 'America/New_York'
        yield* TestClock.adjust('1 minute')
        // What the page shows as the next run.
        const [[saved] = []] = yield* Stream.runCollect(Stream.take((yield* Schedules).all, 1))
        assert.strictEqual(saved && nextRun(when, saved.since), at('2026-12-24T23:30'))
        // Half past eleven again, on the same day.
        yield* TestClock.setTime(at('2026-12-24T12:00'))
        assert.lengthOf((yield* titles) ?? [], 1)
        yield* TestClock.setTime(at('2026-12-24T23:29'))
        assert.lengthOf((yield* titles) ?? [], 1)
        yield* TestClock.adjust('2 minutes')
        yield* untilCount(2)
        assert.match((yield* titles)?.[0] ?? '', /24/)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('look up the time zone of the Mac while the app runs', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const { TZ } = process.env
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.mocked(refreshTimeZone).mockReset()
          if (TZ === undefined) delete process.env.TZ
          else process.env.TZ = TZ
        }),
      )
      process.env.TZ = 'Europe/London'
      yield* TestClock.setTime(at('2026-12-23T08:00Z'))
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const { all, save } = yield* Schedules
        const when = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '23:30' } as const
        const account = AccountId.make('codex')
        yield* save({ id: null, projectId, name: 'Look', message: 'look', account, permission: 'ask', on: true, when })
        // The Mac travels, which Node only sees when it is asked to look.
        vi.mocked(refreshTimeZone).mockImplementation(() => {
          process.env.TZ = 'America/New_York'
        })
        yield* TestClock.adjust('21 hours')
        yield* untilCount(1)
        const [[saved] = []] = yield* Stream.runCollect(Stream.take(all, 1))
        assert.strictEqual(saved?.since, at('2026-12-24T04:30Z'))
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('don’t make up for what they missed while they were switched off', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const { all, save } = yield* Schedules
        const when = { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '09:30' } as const
        const [id, account] = [ScheduleId.make('Look'), AccountId.make('codex')]
        const look = { id, projectId, name: 'Look', message: 'look', account, permission: 'ask', when } as const
        yield* save({ ...look, on: true })
        yield* save({ ...look, on: false })
        yield* TestClock.adjust('2 hours')
        yield* save({ ...look, on: true })
        yield* TestClock.adjust('1 minute')
        assert.deepStrictEqual(yield* titles, [])
        const [[saved] = []] = yield* Stream.runCollect(Stream.take(all, 1))
        assert.strictEqual(saved?.since, at('2026-12-23T10:00'))
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }),
  )

  it.effect('come once a day also when the app was closed on the journey, unless they get another time', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const { TZ } = process.env
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (TZ === undefined) delete process.env.TZ
          else process.env.TZ = TZ
        }),
      )
      process.env.TZ = 'Europe/London'
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      const daily = (time: string) => ({ _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time }) as const
      const [stays, moves] = [ScheduleId.make('Stays'), ScheduleId.make('Moves')]
      const look = yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const account = AccountId.make('codex')
        const look = { projectId, message: 'look', account, permission: 'ask', on: true } as const
        for (const id of [stays, moves]) yield* (yield* Schedules).save({ ...look, id, name: id, when: daily('23:30') })
        yield* TestClock.adjust('16 hours')
        yield* untilCount(2)
        return look
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
      process.env.TZ = 'America/New_York'
      yield* Effect.gen(function* () {
        const { save } = yield* Schedules
        yield* save({ ...look, id: stays, name: 'Stays', message: 'look closely', when: daily('23:30') })
        yield* save({ ...look, id: moves, name: 'Moves', when: daily('23:45') })
        yield* TestClock.setTime(at('2026-12-23T23:50'))
        yield* untilCount(3)
        yield* TestClock.adjust('1 minute')
        assert.deepStrictEqual((yield* titles)?.map((title) => title.split(' ')[0]).toSorted(), [
          'Moves',
          'Moves',
          'Stays',
        ])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('run a single one again that is switched on again while its time is still to come', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      const { TZ } = process.env
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (TZ === undefined) delete process.env.TZ
          else process.env.TZ = TZ
        }),
      )
      process.env.TZ = 'Europe/London'
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const { id: projectId } = yield* (yield* Threads).addProject(dir)
        const { all, save } = yield* Schedules
        const when = { _tag: 'Once', at: '2026-12-23T08:03' } as const
        const [id, account] = [ScheduleId.make('Look'), AccountId.make('codex')]
        const look = {
          id,
          projectId,
          name: 'Look',
          message: 'look',
          account,
          permission: 'ask',
          when,
          on: true,
        } as const
        yield* save(look)
        yield* TestClock.adjust('5 minutes')
        yield* untilCount(1)
        process.env.TZ = 'America/New_York'
        yield* save(look)
        yield* TestClock.adjust('1 minute')
        // What the page shows as the next run.
        const [[saved] = []] = yield* Stream.runCollect(Stream.take(all, 1))
        assert.strictEqual(saved && nextRun(when, saved.since), at('2026-12-23T08:03'))
        yield* TestClock.adjust('5 hours')
        yield* untilCount(2)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('leave alone what the user’s next new chat starts with', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [schedules, threads] = [yield* Schedules, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        yield* threads.createThread(projectId)
        const id = ScheduleId.make('s')
        const when = { _tag: 'Once', at: '2026-12-23T10:00' } as const
        const account = AccountId.make('codex')
        const schedule = {
          id,
          projectId,
          name: 'Look',
          message: 'look',
          account,
          permission: 'edit',
          on: true,
          when,
        } as const
        yield* schedules.save(schedule)
        const { permission: given } = yield* threads.findThread(yield* schedules.run(id))
        assert.strictEqual(given, 'edit')
        const next = yield* threads.createThread(projectId)
        assert.deepStrictEqual([next.account, next.permission], ['claude', 'ask'])
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )

  it.effect('say in the chat why it could not start, unless the user is there to be told', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'schedules-')))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* TestClock.setTime(at('2026-12-23T08:00'))
      yield* Effect.gen(function* () {
        const [schedules, threads] = [yield* Schedules, yield* Threads]
        const { id: projectId } = yield* threads.addProject(dir)
        const id = ScheduleId.make('s')
        const when = { _tag: 'Once', at: '2026-12-23T10:00' } as const
        const account = AccountId.make('removed')
        yield* schedules.save({
          id,
          projectId,
          name: 'Look',
          message: 'look',
          account,
          permission: 'ask',
          on: true,
          when,
        })
        assert.match((yield* Effect.flip(schedules.run(id))).message, /was removed/)
        assert.deepStrictEqual(yield* titles, [])
        yield* TestClock.adjust('3 hours')
        yield* threads.workspace.pipe(
          Stream.takeUntil((all) => all.threads.some(({ unread }) => unread !== null)),
          Stream.runDrain,
        )
        const [workspace] = yield* Stream.runCollect(Stream.take(threads.workspace, 1))
        const [chat] = workspace?.threads ?? []
        if (!chat) return assert.fail('no chat')
        assert.match(chat.title, /^Look · /)
        assert.isNumber(chat.unread)
        assert.isFalse(isActive(chat.state))
        const [notice] = (yield* threads.peek(chat.id))?.items ?? []
        assert.match(JSON.stringify(notice?.content), /could not start\. This account was removed/)
      }).pipe(Effect.provide(layerOn(dir)), Effect.scoped)
    }).pipe(Effect.scoped),
  )
})
