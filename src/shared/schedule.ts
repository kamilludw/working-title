import { Schema } from 'effect'
import { AccountId, askedAt, isActive, mayGoOn, ProjectId, type Thread, ThreadId, type UsageLimit } from './domain.ts'
import { besideSignIn, isAhead, isTimed, LATE, weekOf } from './limits.ts'
import { momentOf } from './obstacleText.ts'

export const ScheduleId = Schema.String.pipe(Schema.brand('ScheduleId'))
export type ScheduleId = typeof ScheduleId.Type

/** In hours. Each goes into a day without a rest. */
export const Every = Schema.Literals([1, 2, 3, 4, 6, 8, 12])
/** 0 is Sunday, as in `Date`. */
const Days = Schema.NonEmptyArray(Schema.Literals([0, 1, 2, 3, 4, 5, 6]))

/** All in the time zone the computer is in at that moment. */
export const When = Schema.Union([
  Schema.TaggedStruct('Weekly', {
    days: Days,
    /** `09:30` */
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  }),
  /** From midnight on. */
  Schema.TaggedStruct('Hourly', { days: Days, every: Every }),
  /** `2027-01-04T09:30` */
  Schema.TaggedStruct('Once', {
    at: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d$/)),
  }),
  /** On the last day of its account's week, if enough of that is left. */
  Schema.TaggedStruct('LeftOver', {}),
])
export type When = typeof When.Type

export const LastRun = Schema.Struct({
  threadId: ThreadId,
  at: Schema.Number,
  how: Schema.Union([
    /** Nobody knows yet. `compares`: with the last report that the user was told. */
    Schema.TaggedStruct('Going', { compares: Schema.Boolean }),
    Schema.TaggedStruct('Told', {}),
    /** Nothing new `since` then. */
    Schema.TaggedStruct('Same', { since: Schema.Number }),
    /** Still can’t look, since then. */
    Schema.TaggedStruct('Blind', { since: Schema.Number }),
  ]),
})
export type LastRun = typeof LastRun.Type

/** Starts a new chat with the same message every time. */
export const Schedule = Schema.Struct({
  id: ScheduleId,
  projectId: ProjectId,
  name: Schema.String,
  message: Schema.String,
  account: AccountId,
  /** Never full access: nobody is watching. */
  permission: Schema.Literals(['ask', 'edit']),
  /** Claude, with Edit files, then asks nothing on the way. False for one from before that, until the user saves it so. */
  finishes: Schema.Boolean,
  /** Rather than only of what is new. True for one from before that. */
  tellsEach: Schema.Boolean,
  when: When,
  on: Schema.Boolean,
  /**
   * Runs after this moment, in milliseconds as `Date.now()`: its last run, one left out, or when it was last changed. For
   * what is left over only its last run by itself, or 0.
   */
  since: Schema.Number,
  last: Schema.NullOr(LastRun),
})
export type Schedule = typeof Schedule.Type

const DAY = 24 * 3_600_000
/** In percent of the week. */
export const LEAST_LEFT = 30
/** How a chat begins that says why it started. */
export const STARTED_BECAUSE = 'Started because '
/** From when on the week that ends at `resetsAt` is left over for a schedule, or the next one if that had its run. */
export const leftOverFrom = (since: number, resetsAt: number) =>
  // By its last run rather than by the end of that week, which may move.
  since + 6 * DAY > resetsAt ? resetsAt + 6 * DAY : resetsAt - DAY

/** When one starts for what is left over, by what its account has used. That is null while nobody knows. */
export const leftOverText = (limits: ReadonlyArray<UsageLimit> | null, since: number, now: number) => {
  // Also a week that is over since that was read.
  if (limits && !weekOf(limits, null, 0)) return 'never: this account has no weekly limit'
  const resetsAt = limits && weekOf(limits, null, now)?.resetsAt
  return `if ${LEAST_LEFT}% is left${resetsAt ? `, from ${momentOf(leftOverFrom(since, resetsAt))}` : ''}`
}

/** The first moment after `since` that a schedule is due, or null when there is none, or only its plan says when. */
export const nextRun = (when: When, since: number): number | null => {
  if (when._tag === 'LeftOver') return null
  if (when._tag === 'Once') {
    const at = new Date(when.at).getTime()
    return at > since ? at : null
  }
  const [first = 0, minutes = 0] = when._tag === 'Weekly' ? when.time.split(':').map(Number) : []
  const every = when._tag === 'Hourly' ? when.every : 24
  const start = new Date(since)
  for (let day = 0; day <= 7; day++)
    for (let hours = first; hours < 24; hours += every) {
      // Through the calendar rather than by adding hours, which is wrong when the clocks change.
      const at = new Date(start.getFullYear(), start.getMonth(), start.getDate() + day, hours, minutes)
      if (at.getTime() > since && when.days.some((wanted) => wanted === at.getDay())) return at.getTime()
    }
  return null
}

/** After that, or once its moment passed in the archive, a message only goes when the user sends it. */
const goesItself = (queue: Thread['queue'], now: number) =>
  isTimed({ queue: queue.filter(({ at = now, missed }) => !missed && now - at <= LATE) })

/** Whether a run goes on by itself once its plan has room, so that another would do the same work beside it. */
export const waitsForPlan = ({ archived, queue }: Pick<Thread, 'archived' | 'queue'>, now: number) =>
  !archived && goesItself(besideSignIn(queue), now)

/** Whether a run still works, waits for the user, or for its plan. */
export const isTakenUp = ({ archived, queue, state, timer }: Thread, now: number) =>
  !archived &&
  (isActive(state) ||
    mayGoOn(state) ||
    askedAt(state) !== null ||
    goesItself(queue, now) ||
    isAhead(timer, now) ||
    (state._tag === 'Failed' && state.obstacle?._tag === 'Limit' && (state.obstacle.resetsAt ?? 0) > now))
