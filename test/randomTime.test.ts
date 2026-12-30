import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Clock, Context, Effect, Exit, Layer, Logger, Option, Queue, Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { Continuations } from '../src/backend/Continuations.ts'
import {
  Drivers,
  type ProviderDriver,
  type ProviderError,
  type ProviderEvent,
  type SessionConfig,
} from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { FollowUps } from '../src/backend/FollowUps.ts'
import { Preferences } from '../src/backend/Preferences.ts'
import { Schedules } from '../src/backend/Schedules.ts'
import { Store } from '../src/backend/Store.ts'
import { Threads } from '../src/backend/Threads.ts'
import { AccountId, isActive, type ThreadId } from '../src/shared/domain.ts'
import { continuesAt, GO_ON, LATE } from '../src/shared/limits.ts'
import { nextRun, type Schedule, ScheduleId, type When } from '../src/shared/schedule.ts'
import { dayOf } from '../src/shared/usage.ts'
import { pretending } from './agents.ts'
import { sleepingMac } from './sleeping.ts'

/** With what waits for its moment: a follow-up, or “Continue at …”, which is only tried once while the app runs. */
interface Chat {
  readonly id: ThreadId
  readonly name: string
  isLeaving: boolean
  followUp: { readonly at: number; readonly text: string } | null
  goesOn: { readonly at: number; readonly isTried: boolean } | null
}

const MINUTE = 60_000
const realPause = Effect.promise(() => new Promise((done) => setTimeout(done, 1)))
const timeOf = (at: Date) => at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })

const play = Effect.fnUntraced(
  function* (seed: number, steps: Array<string>) {
    let last = seed * 7919
    const roll = (below: number) => {
      last = (last * 48_271) % 2_147_483_647
      return last % below
    }
    const one = <A>(...all: readonly [A, ...ReadonlyArray<A>]): A => all[roll(all.length)] ?? all[0]
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'random-time-')))
    yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(dir, { recursive: true, force: true })))
    const folder = mkdirSync(join(dir, 'project'), { recursive: true }) ?? assert.fail()
    process.env.TZ = 'Europe/London'
    yield* TestClock.setTime(new Date('2026-12-23T08:00').getTime())
    const mac = yield* sleepingMac
    const now = Effect.provide(Clock.currentTimeMillis, mac.layer)

    /** What agents got. */
    const got: Array<string> = []
    const driver = {
      usage: () => Effect.succeed({ limits: [], allowed: true }),
      start: ({ title }: SessionConfig) =>
        Effect.map(Queue.make<ProviderEvent, ProviderError>(), (events) => ({
          providerThreadId: title,
          events: Stream.fromQueue(events),
          sendTurn: (text: string) => {
            const [, at] = /^limit (\d+)$/.exec(text) ?? []
            if (!at) got.push(text === GO_ON.text ? `${title} goes on` : text)
            const obstacle = { _tag: 'Limit', limit: null, resetsAt: Number(at) } as const
            const failure = at ? { reason: 'Limit', obstacle } : null
            return Queue.offerAll(events, [{ _tag: 'TurnStarted' }, { _tag: 'TurnEnded', failure }])
          },
          isNeeded: Effect.succeed(false),
        })),
    } as unknown as ProviderDriver
    const launch = Effect.gen(function* () {
      const scope = yield* Scope.make()
      const context = yield* Continuations.pipe(
        Layer.provideMerge(Layer.mergeAll(FollowUps.layer, Schedules.layer)),
        Layer.provideMerge(Threads.layer),
        Layer.provide(Preferences.layer),
        Layer.provide(Layer.succeed(Drivers, { codex: driver, claude: driver, local: driver })),
        Layer.provide(Layer.succeed(Exec, { run: () => Effect.succeed({ code: 128, stdout: '', stderr: '' }) })),
        Layer.provide(pretending(dir)),
        Layer.provide(Store.layer(join(dir, 'data.db'))),
        Layer.provide(mac.layer),
        Layer.fresh,
        Layer.buildWithScope(scope),
      )
      const [followUps, schedules] = [Context.get(context, FollowUps), Context.get(context, Schedules)]
      return { followUps, schedules, threads: Context.get(context, Threads), quit: Scope.close(scope, Exit.void) }
    })
    let app = yield* launch
    yield* Effect.addFinalizer(() => app.quit)
    const project = yield* app.threads.addProject(folder)
    const chats: Array<Chat> = []
    const plans: Array<Schedule & { readonly ranFor: string }> = []
    let isAway = false
    let count = 0
    const all = Effect.suspend(() => Effect.map(Stream.runHead(app.threads.workspace), Option.getOrThrow))
    const pass = Effect.fnUntraced(function* (ms: number) {
      for (let left = ms; left > 0; left -= 10_000) {
        yield* TestClock.adjust(Math.min(left, 10_000))
        do yield* realPause
        while ((yield* all).threads.some(({ state }) => isActive(state)))
      }
    })
    const seen = new Set<string>()
    /** What agents got since the last time and what chats were told, by its message or else the name of the chat. */
    const compare = Effect.fnUntraced(function* (wanted: ReadonlyArray<string>) {
      for (const { id, title } of (yield* all).threads)
        for (const { content, id: item } of (yield* app.threads.peek(id))?.items ?? []) {
          if (content._tag !== 'Notice' || !/^This (follow-up|sch|chat c)/.test(content.text) || seen.has(item))
            continue
          seen.add(item)
          got.push(`told ${/\b[fs]\d+_/.exec(content.text)?.[0] ?? title.split(' ')[0]}`)
        }
      assert.deepStrictEqual(got.splice(0).toSorted(), wanted.toSorted(), `${seed}: ${steps.join(', ')}`)
    })
    /** What has to happen by a moment once the Mac has been awake for long enough. */
    const dueBy = (time: number) => {
      const out: Array<string> = []
      for (const chat of chats) {
        const { followUp, goesOn, isLeaving, name } = chat
        if (!isLeaving && followUp && followUp.at <= time) {
          out.push(isAway || time - followUp.at > LATE ? `told ${followUp.text}` : followUp.text)
          chat.followUp = null
        }
        if (!isLeaving && goesOn && !goesOn.isTried && goesOn.at <= time && time - goesOn.at <= LATE) {
          out.push(isAway ? `told ${name}` : `${name} goes on`)
          chat.goesOn = isAway ? { ...goesOn, isTried: true } : null
        }
      }
      for (const [at, plan] of plans.entries())
        for (let { on, ranFor, since } = plan; ; plans[at] = { ...plan, on, ranFor, since }) {
          const due = on ? nextRun(plan.when, since) : null
          if (due !== null && dayOf(new Date(due)) <= ranFor) since = due
          else if (due === null || due > time) break
          else {
            const recent = nextRun(plan.when, Math.max(since, time - LATE))
            since = time
            on = plan.when._tag === 'Weekly'
            if (recent === null) out.push(`told ${plan.message}`)
            if (recent === null || recent > time) continue
            ranFor = dayOf(new Date(recent))
            out.push(isAway ? `told ${plan.name}` : plan.message)
          }
        }
      return out
    }
    /** Everything is due at a whole minute, and this ends well after one. */
    const settle = Effect.gen(function* () {
      yield* pass(150_000 + ((MINUTE + 50_000 - (((yield* now) + 150_000) % MINUTE)) % MINUTE))
      yield* compare(dueBy(yield* now))
    })
    /** Whether it would depend on the second if something is too late. */
    const isClose = (time: number) => {
      const edge = time - LATE - 10 * MINUTE
      const near = (at: number | null = null) => at !== null && at > edge && at < edge + 20 * MINUTE
      return (
        chats.some(({ followUp, goesOn }) => near(followUp?.at) || near(goesOn?.at)) ||
        plans.some(({ when }) => near(nextRun(when, edge)))
      )
    }
    const sleep = Effect.gen(function* () {
      process.env.TZ = one('Europe/London', 'America/New_York')
      let ms = one(10, 50, 50, 240, 240, 660, 900) * MINUTE
      while (isClose((yield* now) + ms)) ms += 20 * MINUTE
      yield* mac.sleep(ms)
    })
    const soon = Effect.map(now, (at) => Math.floor(at / MINUTE + one(4, 30, 30, 200, 900)) * MINUTE)
    const someTime = Effect.map(soon, (at): When => {
      const day = new Date(at)
      return roll(3) === 0
        ? { _tag: 'Once', at: `${dayOf(day)}T${timeOf(day)}` }
        : { _tag: 'Weekly', days: [0, 1, 2, 3, 4, 5, 6], time: one(timeOf(day), '09:30') }
    })
    const kind = {
      projectId: project.id,
      account: AccountId.make('codex'),
      permission: 'ask',
      on: true,
      finishes: false,
      tellsEach: true,
      last: null,
    } as const
    for (const name of ['s1', 's2']) {
      const plan = { ...kind, id: ScheduleId.make(name), name, message: `${name}_`, when: yield* someTime }
      plans.push({ ...plan, since: yield* now, ranFor: '' })
      yield* Effect.provide(app.schedules.save(plan), mac.layer)
    }
    for (let step = 0; step < 30; step++) {
      for (const chat of chats.filter(({ isLeaving }) => isLeaving && roll(3) > 0)) {
        const isBack = roll(2) === 0 && !isClose(yield* now)
        steps.push(`${isBack ? 'undo' : 'gone'} ${chat.name}`)
        yield* isBack ? app.threads.archive(chat.id, false) : app.threads.deleteThread(chat.id)
        chat.isLeaving = false
        if (!isBack) chats.splice(chats.indexOf(chat), 1)
      }
      while (chats.length < 3) {
        const { id } = yield* app.threads.createThread(project.id)
        chats.push({ id, name: `c${++count}`, isLeaving: false, followUp: null, goesOn: null })
        yield* app.threads.renameThread(id, `c${count}`)
      }
      const how = one('go on', 'sleep', 'sleep', 'restart')
      const what = one('follow', 'follow', 'limit', 'delete', 'folder', 'plan', 'edit', 'edit', 'pause')
      const chat = chats[roll(3)] ?? assert.fail()
      const at = roll(2)
      steps.push(`${how}, ${what} ${/follow|limit|delete/.test(what) ? chat.name : `s${at + 1}`}`)
      if (how !== 'go on') {
        if (how === 'restart') yield* app.quit
        yield* sleep
        if (how === 'restart') {
          app = yield* launch
          for (const chat of chats) if (chat.goesOn) chat.goesOn = { ...chat.goesOn, isTried: false }
          yield* settle
        } else {
          yield* pass(25_000)
          // Not yet: it may only have woken for seconds.
          yield* compare([])
        }
      }
      const due = yield* soon
      if (what === 'follow' && !chat.isLeaving && !chat.goesOn) {
        chat.followUp = { at: due, text: `f${++count}_` }
        yield* Effect.provide(app.followUps.save({ ...chat.followUp, threadId: chat.id }), mac.layer)
      } else if (what === 'limit' && !chat.isLeaving && !chat.goesOn && !chat.followUp && !isAway) {
        yield* app.threads.sendTurn(chat.id, `limit ${due}`)
        while ((yield* app.threads.findThread(chat.id)).state._tag !== 'Failed') yield* realPause
        yield* app.threads.continueAfterLimit(chat.id)
        chat.goesOn = { at: continuesAt(due), isTried: false }
      } else if (what === 'delete') {
        yield* app.threads.archive(chat.id, 'leaving')
        chat.isLeaving = true
      } else if (what === 'folder') {
        renameSync(isAway ? `${folder} away` : folder, isAway ? folder : `${folder} away`)
        isAway = !isAway
      } else if (!isAway) {
        const plan = plans[at] ?? assert.fail()
        const moment = yield* now
        const when = what === 'plan' ? yield* someTime : plan.when
        const isSame = JSON.stringify(when) === JSON.stringify(plan.when)
        const on = what === 'pause' ? !plan.on : what === 'plan' || plan.on
        const since = isSame && on && plan.on ? plan.since : moment
        const ranFor = isSame && when._tag === 'Weekly' ? plan.ranFor : ''
        // Its time may have passed while it was off.
        plans[at] = { ...plan, when, since, ranFor, on: on && nextRun(when, since) !== null, message: `s${++count}_` }
        yield* Effect.provide(app.schedules.save(plans[at]), mac.layer)
      }
      yield* settle
    }
  },
  Effect.scoped,
  Effect.provide(Logger.layer([])),
)

/** Others are tried with `SEEDS='5 6 7'`. */
it.effect.each((process.env.SEEDS ?? '2 3 4').split(' ').map(Number))('SEEDS %s', (seed) => play(seed, []), 60_000)
