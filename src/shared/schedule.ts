import { Schema } from 'effect'
import { AccountId, askedAt, isActive, mayGoOn, ProjectId, type Thread, ThreadId } from './domain.ts'
import { isAhead, isTimed, LATE } from './limits.ts'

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
  /** Runs after this moment, in milliseconds as `Date.now()`: its last run, one left out, or when it was last changed. */
  since: Schema.Number,
  last: Schema.NullOr(LastRun),
})
export type Schedule = typeof Schedule.Type

/** The first moment after `since` that a schedule is due, or null when there is none. */
export const nextRun = (when: When, since: number): number | null => {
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

/** Whether a run still works, waits for the user, or for its plan. */
export const isTakenUp = ({ archived, queue, state, timer }: Thread, now: number) =>
  !archived &&
  (isActive(state) ||
    mayGoOn(state) ||
    askedAt(state) !== null ||
    // Nobody asks whether the sign-in works any more after that, nor once the chat was in the archive.
    isTimed({ queue: queue.filter(({ at = now, missed, signIn }) => !signIn || (!missed && now - at <= LATE)) }) ||
    isAhead(timer, now) ||
    (state._tag === 'Failed' && state.obstacle?._tag === 'Limit' && (state.obstacle.resetsAt ?? 0) > now))
