import { randomUUID } from 'node:crypto'
import {
  Cause,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Schedule as Repeat,
  Schema,
  Semaphore,
  type Stream,
  SubscriptionRef,
} from 'effect'
import { SqlClient } from 'effect/sql'
import { type ThreadId, UNSET } from '../shared/domain.ts'
import { LATE } from '../shared/limits.ts'
import { Rejected } from '../shared/rejected.ts'
import { nameFrom } from '../shared/rpc.ts'
import { nextRun, Schedule, ScheduleId, When } from '../shared/schedule.ts'
import { dayOf } from '../shared/usage.ts'
import { makeSteady, missedText } from './steady.ts'
import { Threads } from './Threads.ts'
import { refreshTimeZone } from './timeZone.ts'

const Row = Schema.Struct({
  ...Schedule.fields,
  /** The day it last ran for: on a journey west, its time comes twice on one day. */
  ranFor: Schema.NullOr(Schema.String),
  when: Schema.fromJsonString(When),
  on: Schema.BooleanFromBit,
  finishes: Schema.BooleanFromBit,
})
const decode = Schema.decodeUnknownEffect(Schema.Array(Row))
const encode = Schema.encodeEffect(Row)

const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })

const isSame = (a: When, b: When) =>
  a._tag === 'Weekly'
    ? b._tag === 'Weekly' && a.time === b.time && a.days.toSorted().join() === b.days.toSorted().join()
    : b._tag === 'Once' && a.at === b.at

export type NewSchedule = Omit<Schedule, 'id' | 'since' | 'finishes'> & {
  readonly id: ScheduleId | null
  readonly finishes?: boolean
}

/** Starts chats at set times, for as long as the app runs. One missed while it didn't run starts once, soon after. */
export class Schedules extends Context.Service<
  Schedules,
  {
    readonly all: Stream.Stream<ReadonlyArray<Schedule>>
    readonly save: (schedule: NewSchedule) => Effect.Effect<void, Rejected>
    readonly remove: (id: ScheduleId) => Effect.Effect<void>
    readonly run: (id: ScheduleId) => Effect.Effect<ThreadId, Rejected>
  }
>()('hearthside/backend/Schedules') {
  static readonly layer = Layer.effect(
    Schedules,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const threads = yield* Threads
      const read = sql`SELECT * FROM schedules ORDER BY rowid`.pipe(Effect.flatMap(decode), Effect.orDie)
      const all = yield* SubscriptionRef.make(yield* read)
      const reload = Effect.flatMap(read, (rows) => SubscriptionRef.set(all, rows))
      const write = (schedule: typeof Row.Type) =>
        encode(schedule).pipe(
          Effect.flatMap(
            (row) =>
              sql`INSERT INTO schedules ${sql.insert(row)} ON CONFLICT (id) DO UPDATE SET ${sql.update(row, ['id'])}`,
          ),
          Effect.orDie,
          Effect.andThen(reload),
        )

      /** Nobody watches a chat that starts by itself, so that one stays to say why it couldn't. */
      const start = Effect.fnUntraced(function* (
        schedule: Schedule,
        byItself: boolean,
        begin: (id: ThreadId) => Effect.Effect<void, Rejected> = (id) =>
          threads.sendTurn(
            ...([id, schedule.message, [], 'later', undefined, undefined] as const),
            schedule.finishes ? { worksApart: true } : undefined,
          ),
      ) {
        const { account, id } = yield* threads.createThread(schedule.projectId, { aside: 'schedule' })
        yield* Effect.gen(function* () {
          yield* threads.renameThread(id, `${schedule.name} · ${day(yield* Clock.currentTimeMillis)}`)
          // Otherwise it has copied the model of the newest chat, as every new one does.
          if (account !== schedule.account) yield* threads.configureThread(id, schedule.account, UNSET)
          yield* threads.setPermission(id, schedule.permission)
          yield* begin(id)
        }).pipe(
          Effect.onError((cause) => {
            const { message } = Option.getOrElse(Cause.findErrorOption(cause), () => ({ message: '' }))
            return Effect.ignore(
              byItself ? threads.tell(id, `This schedule could not start. ${message}`) : threads.deleteThread(id),
            )
          }),
        )
        return id
        // A quit in between would lose it. This way the chat is there, and says that it was cut off.
      }, Effect.uninterruptible)

      /** One is changed in one step, or a run that begins meanwhile would undo what the user did. */
      const changing = yield* Semaphore.make(1)
      const find = (id: ScheduleId) => SubscriptionRef.getUnsafe(all).find((other) => other.id === id)

      /** Notes that the time of one has come, if it has. Then `recent` is its moment, or null when that is too long ago. */
      const take = Effect.fnUntraced(function* (id: ScheduleId, now: number) {
        // The one before it may have taken a while to start.
        const schedule = find(id)
        const due = schedule?.on ? nextRun(schedule.when, schedule.since) : null
        if (!schedule || due === null) return null
        // Left out ahead of its time, so that the page doesn't promise it.
        if (dayOf(new Date(due)) <= (schedule.ranFor ?? '')) {
          yield* write({ ...schedule, since: due })
          return null
        }
        if (due > now) return null
        const recent = nextRun(schedule.when, Math.max(schedule.since, now - LATE))
        const runs = recent !== null && recent <= now
        const ranFor = runs ? dayOf(new Date(recent)) : schedule.ranFor
        yield* write({ ...schedule, since: now, on: schedule.when._tag === 'Weekly', ranFor })
        // Another one comes, so nobody needs to know.
        return recent === null || runs ? { schedule, due, recent } : null
      }, changing.withPermit)

      const runOne = Effect.fnUntraced(function* (id: ScheduleId, now: number) {
        // First, so that one that can't start doesn't try again every time.
        const taken = yield* take(id, now)
        if (taken === null) return
        const { due, recent, schedule } = taken
        const tell = (id: ThreadId) => threads.tell(id, missedText('schedule was not started', due, schedule.message))
        yield* start(schedule, true, recent === null ? tell : undefined).pipe(
          Effect.catchCause((cause) => Effect.logError('a schedule could not start', cause)),
        )
      }, Effect.uninterruptible)

      const isSteady = makeSteady()
      const runDue = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        refreshTimeZone()
        if (!isSteady(now)) return
        // Those of a deleted project are gone.
        yield* reload
        for (const { id } of SubscriptionRef.getUnsafe(all)) yield* runOne(id, now)
      }).pipe(Effect.catchCause((cause) => Effect.logError('schedules could not run', cause)))
      // Often, because a timer for the exact moment would be late after the computer slept.
      yield* Effect.forkScoped(Effect.repeat(runDue, Repeat.spaced('20 seconds')))

      return Schedules.of({
        all: SubscriptionRef.changes(all),
        save: Effect.fn('Schedules.save')(function* ({ id, finishes = false, ...schedule }) {
          const name = yield* nameFrom(schedule.name)
          if (schedule.message.trim() === '') return yield* new Rejected({ message: 'Write a message first.' })
          yield* threads.folderOf({ projectId: schedule.projectId, threadId: null })
          const current = id ? find(id) : undefined
          const isSameTime = current !== undefined && isSame(current.when, schedule.when)
          // One that is due but waits, say as the Mac has just woken, can still be corrected.
          const isKept = isSameTime && current.on && schedule.on
          const since = isKept ? current.since : yield* Clock.currentTimeMillis
          if (schedule.on && nextRun(schedule.when, since) === null)
            return yield* new Rejected({ message: 'That time has passed. Choose a later one.' })
          // Another time may be for later today, and one for a single date has no other day to run on.
          const ranFor = isSameTime && schedule.when._tag === 'Weekly' ? current.ranFor : null
          yield* write({ ...schedule, finishes, name, id: id ?? ScheduleId.make(randomUUID()), since, ranFor })
        }, changing.withPermit),
        remove: (id) =>
          sql`DELETE FROM schedules WHERE id = ${id}`.pipe(Effect.orDie, Effect.andThen(reload), changing.withPermit),
        run: Effect.fn('Schedules.run')(function* (id) {
          const schedule = find(id)
          if (!schedule) return yield* new Rejected({ message: 'This schedule no longer exists.' })
          return yield* start(schedule, false)
        }),
      })
    }),
  )
}
