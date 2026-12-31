import { randomUUID } from 'node:crypto'
import {
  Cause,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  PubSub,
  Schedule as Repeat,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { SqlClient } from 'effect/sql'
import { type AccountId, ItemId, ThreadId, UNSET, type UsageLimit } from '../shared/domain.ts'
import { counts, LATE, limitReached, weekOf } from '../shared/limits.ts'
import { momentOf } from '../shared/obstacleText.ts'
import { Rejected } from '../shared/rejected.ts'
import { nameFrom } from '../shared/rpc.ts'
import {
  Every,
  isTakenUp,
  LastRun,
  LEAST_LEFT,
  leftOverFrom,
  nextRun,
  Schedule,
  ScheduleId,
  STARTED_BECAUSE,
  When,
  waitsForPlan,
} from '../shared/schedule.ts'
import { dayOf } from '../shared/usage.ts'
import { works } from './Announcements.ts'
import { makeSteady, missedText } from './steady.ts'
import { Threads } from './Threads.ts'
import { refreshTimeZone } from './timeZone.ts'
import { modelName } from './weekUse.ts'

/** What a run came to. */
export const Said = Schema.Union([
  Schema.TaggedStruct('Report', { text: Schema.String }),
  /** `why`: what is the same for each failure of its kind. */
  Schema.TaggedStruct('Failed', { why: Schema.String }),
])
export type Said = typeof Said.Type

/** What the runs of a schedule left behind. */
const Past = Schema.Struct({
  /** The last one that the user was told of, and could be compared with. Null after a change to the schedule. */
  told: Schema.NullOr(Schema.Struct({ threadId: ThreadId, at: Schema.Number, said: Said })),
  /** Those that the user was told of, until they are put away. */
  shown: Schema.Array(ThreadId),
  /** The newest that said nothing new. */
  quiet: Schema.NullOr(ThreadId),
})
const NO_PAST: typeof Past.Type = { told: null, shown: [], quiet: null }

const Row = Schema.Struct({
  ...Schedule.fields,
  /** The day it last ran for: on a journey west, its time comes twice on one day. */
  ranFor: Schema.NullOr(Schema.String),
  when: Schema.fromJsonString(When),
  /** Beside `when`, which says midnight then, as an older build can't read what it doesn't know, and would not start. */
  every: Schema.NullOr(Every),
  on: Schema.BooleanFromBit,
  finishes: Schema.BooleanFromBit,
  tellsEach: Schema.BooleanFromBit,
  last: Schema.NullOr(Schema.fromJsonString(LastRun)),
  past: Schema.NullOr(Schema.fromJsonString(Past)),
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const encodeRow = Schema.encodeEffect(Row)
const MIDNIGHT = '00:00'
/** Stands for what is left over, as an older build can't read that. There it is a date that has passed, so it is off. */
const LEFT_OVER = '1970-01-01T00:00'

/** A schedule with what only the backend knows of it. */
export interface Planned extends Schedule {
  readonly ranFor: string | null
  readonly past: typeof Past.Type
}
const decode = (rows: unknown) =>
  Effect.map(decodeRows(rows), (all) =>
    all.map(
      ({ every, past, when, ...row }): Planned => ({
        ...row,
        past: past ?? NO_PAST,
        when:
          every !== null && when._tag === 'Weekly'
            ? { _tag: 'Hourly', days: when.days, every }
            : when._tag === 'Once' && when.at === LEFT_OVER
              ? { _tag: 'LeftOver' }
              : when,
      }),
    ),
  )
const encode = ({ when, ...row }: Planned) =>
  encodeRow({
    ...row,
    when:
      when._tag === 'Hourly'
        ? { _tag: 'Weekly', days: when.days, time: MIDNIGHT }
        : when._tag === 'LeftOver'
          ? { _tag: 'Once', at: LEFT_OVER }
          : when,
    every: when._tag === 'Hourly' ? when.every : null,
  })

const DAY = 24 * 3_600_000
/** How often a plan is looked at on the last day of its week. */
const QUARTER = 15 * 60_000
const day = (at: number) => new Date(at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })

const keyOf = (when: When) =>
  when._tag === 'Once'
    ? when.at
    : when._tag === 'LeftOver'
      ? LEFT_OVER
      : [...when.days.toSorted(), when._tag === 'Weekly' ? when.time : `every ${when.every}`].join()
const isSame = (a: When, b: When) => keyOf(a) === keyOf(b)

export type NewSchedule = Omit<Schedule, 'id' | 'since' | 'last' | 'finishes' | 'tellsEach'> & {
  readonly id: ScheduleId | null
  readonly finishes?: boolean
  readonly tellsEach?: boolean
}

/** Starts chats at set times, for as long as the app runs. One missed while it didn't run starts once, soon after. */
export class Schedules extends Context.Service<
  Schedules,
  {
    readonly all: Stream.Stream<ReadonlyArray<Schedule>>
    readonly save: (schedule: NewSchedule) => Effect.Effect<void, Rejected>
    readonly remove: (id: ScheduleId) => Effect.Effect<void>
    readonly run: (id: ScheduleId) => Effect.Effect<ThreadId, Rejected>
    /** The one whose last run is this chat, until it is known how that went. */
    readonly goingIn: (id: ThreadId) => Planned | null
    /** Nothing when that chat is no longer its last run. */
    readonly note: (
      id: ThreadId,
      what: (schedule: Planned) => Partial<Pick<Planned, 'last' | 'past'>>,
    ) => Effect.Effect<void>
    /** Those whose agent got nothing, and why. */
    readonly unstarted: Stream.Stream<{ readonly threadId: ThreadId; readonly why: string }>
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
      const write = (schedule: Planned) =>
        encode(schedule).pipe(
          Effect.flatMap(
            (row) =>
              sql`INSERT INTO schedules ${sql.insert(row)} ON CONFLICT (id) DO UPDATE SET ${sql.update(row, ['id'])}`,
          ),
          Effect.orDie,
          Effect.andThen(reload),
        )

      /** One is changed in one step, or a run that begins meanwhile would undo what the user did. */
      const changing = yield* Semaphore.make(1)
      const find = (id: ScheduleId) => SubscriptionRef.getUnsafe(all).find((other) => other.id === id)
      const lastIn = (id: ThreadId) => SubscriptionRef.getUnsafe(all).find(({ last }) => last?.threadId === id)
      const goingIn = (id: ThreadId) => {
        const schedule = lastIn(id)
        return schedule?.last?.how._tag === 'Going' ? schedule : null
      }
      const unstarted = yield* PubSub.unbounded<{ readonly threadId: ThreadId; readonly why: string }>()

      const noteStart = Effect.fnUntraced(function* (id: ScheduleId, threadId: ThreadId, byItself: boolean) {
        const schedule = find(id)
        if (!schedule) return
        const { last, past, tellsEach } = schedule
        const how = tellsEach
          ? ({ _tag: 'Told' } as const)
          : ({ _tag: 'Going', compares: byItself && past.told !== null } as const)
        // One that never got to its end, say as the app was closed.
        const shown = last?.how._tag === 'Going' ? [...past.shown, last.threadId] : past.shown
        yield* write({
          ...schedule,
          last: { threadId, at: yield* Clock.currentTimeMillis, how },
          past: { ...past, shown },
        })
      }, changing.withPermit)

      const send = (schedule: Schedule, id: ThreadId) =>
        threads.sendTurn(
          ...([id, schedule.message, [], 'later', undefined, undefined] as const),
          schedule.finishes ? { worksApart: true } : undefined,
        )

      /** Nobody watches a chat that starts by itself, so that one stays to say why it couldn't. */
      const start = Effect.fnUntraced(function* (
        schedule: Schedule,
        byItself: boolean,
        begin: (id: ThreadId) => Effect.Effect<void, Rejected> = (id) => send(schedule, id),
      ) {
        const { account, id } = yield* threads.createThread(schedule.projectId, { aside: 'schedule' })
        yield* noteStart(schedule.id, id, byItself)
        yield* Effect.gen(function* () {
          yield* threads.renameThread(id, `${schedule.name} · ${day(yield* Clock.currentTimeMillis)}`)
          // Otherwise it has copied the model of the newest chat, as every new one does.
          if (account !== schedule.account) yield* threads.configureThread(id, schedule.account, UNSET)
          yield* threads.setPermission(id, schedule.permission)
          yield* begin(id)
        }).pipe(
          Effect.onError((cause) => {
            const { message } = Option.getOrElse(Cause.findErrorOption(cause), () => ({ message: '' }))
            if (!byItself) return Effect.ignore(threads.deleteThread(id))
            const text = `This schedule could not start. ${message}`
            const how = goingIn(id)?.last?.how
            // Whoever compares it says whether that is news.
            const say =
              how?._tag === 'Going' && how.compares
                ? threads.putItem(id, {
                    id: ItemId.make(randomUUID()),
                    status: 'failed',
                    content: { _tag: 'Notice', text },
                  })
                : threads.tell(id, text, { waits: true })
            return Effect.andThen(Effect.ignore(say), PubSub.publish(unstarted, { threadId: id, why: message }))
          }),
        )
        return id
        // A quit in between would lose it. This way the chat is there, and says that it was cut off.
      }, Effect.uninterruptible)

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
        if (schedule.when._tag !== 'Once' && schedule.last) {
          const run = Option.getOrNull(yield* Effect.option(threads.findThread(schedule.last.threadId)))
          const isLeftOut =
            schedule.when._tag === 'Hourly'
              ? run && isTakenUp(run, now)
              : run?.account === schedule.account && waitsForPlan(run, now)
          if (isLeftOut) {
            yield* write({ ...schedule, since: now })
            return null
          }
        }
        const recent = nextRun(schedule.when, Math.max(schedule.since, now - LATE))
        const runs = recent !== null && recent <= now
        const ranFor = runs && schedule.when._tag !== 'Hourly' ? dayOf(new Date(recent)) : schedule.ranFor
        yield* write({ ...schedule, since: now, on: schedule.when._tag !== 'Once', ranFor })
        // Another one comes, so nobody needs to know.
        return recent === null || runs ? { schedule, due, recent } : null
      }, changing.withPermit)

      const runOne = Effect.fnUntraced(function* (id: ScheduleId, now: number) {
        // First, so that one that can't start doesn't try again every time.
        const taken = yield* take(id, now)
        if (taken === null) return
        const { due, recent, schedule } = taken
        const tell = (id: ThreadId) =>
          threads.tell(id, missedText('schedule was not started', due, schedule.message), { waits: true })
        yield* start(schedule, true, recent === null ? tell : undefined).pipe(
          Effect.catchCause((cause) => Effect.logError('a schedule could not start', cause)),
        )
      }, Effect.uninterruptible)

      /** Whether a run would find its model used up, though the account isn't. In doubt it would. */
      const isModelUsedUp = Effect.fnUntraced(
        function* ({ account, projectId }: Planned, limits: ReadonlyArray<UsageLimit>, now: number) {
          if (limitReached(limits, now) === null) return false
          const settings = yield* threads.settingsFor(projectId, account)
          const name = modelName(yield* threads.listModels(projectId, account), settings)
          return (
            limitReached(
              limits.filter((limit) => counts(limit, name)),
              now,
            ) !== null
          )
        },
        Effect.timeout('10 seconds'),
        Effect.orElseSucceed(() => true),
      )

      /** By account, when to look at its plan again, for which a process may have to start. */
      const nextLook = new Map<AccountId, number>()
      /** Starts one for what is left of an account's week. The next one has to wait until it is done, and see what is left. */
      const startLeftOver = Effect.fnUntraced(
        function* (account: AccountId, waiting: ReadonlyArray<Planned>) {
          const now = yield* Clock.currentTimeMillis
          // None of those that had their run lately can go before the week is over.
          if (now < (nextLook.get(account) ?? 0) || waiting.every(({ since }) => leftOverFrom(since, now + DAY) > now))
            return
          const { threads: chats } = Option.getOrThrow(yield* Stream.runHead(threads.workspace))
          if (chats.some((chat) => chat.account === account && works(chat))) return
          const limits = yield* threads.usage(account).pipe(
            Effect.timeout('10 seconds'),
            Effect.orElseSucceed(() => null),
          )
          const week = limits && weekOf(limits, null, now)
          const from = week?.resetsAt ? week.resetsAt - DAY : Number.MAX_VALUE
          nextLook.set(account, limits === null || from <= now ? now + QUARTER : Math.min(from, now + DAY))
          const left = 100 - (week?.percent ?? 100)
          if (!limits || !week?.resetsAt || from > now || left < LEAST_LEFT) return
          if (limitReached(limits, now)?.model === null) return
          const { resetsAt } = week
          const isDue = ({ since }: Planned) => leftOverFrom(since, resetsAt) <= now
          const next = yield* Effect.findFirst(waiting.filter(isDue), (schedule) =>
            Effect.map(isModelUsedUp(schedule, limits, now), (isUsedUp) => !isUsedUp),
          )
          const id = Option.getOrUndefined(next)?.id
          const taken =
            id &&
            (yield* Effect.gen(function* () {
              // Reading the plan took a while.
              const schedule = find(id)
              if (!schedule?.on || schedule.when._tag !== 'LeftOver' || schedule.account !== account) return null
              yield* write({ ...schedule, since: now })
              return schedule
            }).pipe(changing.withPermit))
          if (!taken) return
          const text = `${STARTED_BECAUSE}${Math.round(left)}% of the week was left. It resets ${momentOf(resetsAt)}.`
          const why = { id: ItemId.make(randomUUID()), status: 'completed', content: { _tag: 'Notice', text } } as const
          yield* start(taken, true, (id) => Effect.andThen(threads.putItem(id, why), send(taken, id)))
        },
        Effect.catchCause((cause) => Effect.logError('nothing could start for what is left over', cause)),
      )

      const isSteady = makeSteady()
      const runDue = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        refreshTimeZone()
        if (!isSteady(now)) return
        // Those of a deleted project are gone.
        yield* reload
        for (const { id } of SubscriptionRef.getUnsafe(all)) yield* runOne(id, now)
        const waiting = SubscriptionRef.getUnsafe(all).filter(({ on, when }) => on && when._tag === 'LeftOver')
        for (const [account, those] of Map.groupBy(waiting, ({ account }) => account))
          yield* startLeftOver(account, those)
      }).pipe(Effect.catchCause((cause) => Effect.logError('schedules could not run', cause)))
      // Often, because a timer for the exact moment would be late after the computer slept.
      yield* Effect.forkScoped(Effect.repeat(runDue, Repeat.spaced('20 seconds')))

      return Schedules.of({
        all: SubscriptionRef.changes(all),
        save: Effect.fn('Schedules.save')(function* ({ id, finishes = false, tellsEach = true, ...schedule }) {
          const name = yield* nameFrom(schedule.name)
          if (schedule.message.trim() === '') return yield* new Rejected({ message: 'Write a message first.' })
          yield* threads.folderOf({ projectId: schedule.projectId, threadId: null })
          const current = id ? find(id) : undefined
          const isSameTime = current !== undefined && isSame(current.when, schedule.when)
          // One that is due but waits, say as the Mac has just woken, can still be corrected.
          const isKept = isSameTime && current.on && schedule.on
          const isLeftOver = schedule.when._tag === 'LeftOver'
          // Once a week, also when it was off meanwhile.
          const since =
            isKept || (isLeftOver && isSameTime) ? current.since : isLeftOver ? 0 : yield* Clock.currentTimeMillis
          if (schedule.on && !isLeftOver && nextRun(schedule.when, since) === null)
            return yield* new Rejected({ message: 'That time has passed. Choose a later one.' })
          // Another time may be for later today, and one for a single date has no other day to run on.
          const ranFor = isSameTime && schedule.when._tag === 'Weekly' ? current.ranFor : null
          const wanted = { ...schedule, finishes, tellsEach, name }
          const { last, past } = current ?? { last: null, past: NO_PAST }
          const isSameCheck =
            isSameTime &&
            (['message', 'account', 'permission', 'finishes', 'tellsEach'] as const).every(
              (part) => current[part] === wanted[part],
            )
          yield* write({
            ...wanted,
            ...{ id: id ?? ScheduleId.make(randomUUID()), since, ranFor },
            // What it said before is no measure for what it is to do now.
            last: !isSameCheck && last?.how._tag === 'Going' ? { ...last, how: { _tag: 'Told' } } : last,
            past: isSameCheck ? past : { ...past, told: null },
          })
        }, changing.withPermit),
        remove: (id) =>
          sql`DELETE FROM schedules WHERE id = ${id}`.pipe(Effect.orDie, Effect.andThen(reload), changing.withPermit),
        run: Effect.fn('Schedules.run')(function* (id) {
          const schedule = find(id)
          if (!schedule) return yield* new Rejected({ message: 'This schedule no longer exists.' })
          return yield* start(schedule, false)
        }),
        goingIn,
        note: (id, what) =>
          Effect.suspend(() => {
            const schedule = lastIn(id)
            return schedule ? write({ ...schedule, ...what(schedule) }) : Effect.void
          }).pipe(changing.withPermit),
        unstarted: Stream.fromPubSub(unstarted),
      })
    }),
  )
}
