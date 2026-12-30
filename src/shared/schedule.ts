import { Schema } from 'effect'
import { AccountId, ProjectId } from './domain.ts'

export const ScheduleId = Schema.String.pipe(Schema.brand('ScheduleId'))
export type ScheduleId = typeof ScheduleId.Type

/** All in the time zone the computer is in at that moment. */
export const When = Schema.Union([
  Schema.TaggedStruct('Weekly', {
    /** 0 is Sunday, as in `Date`. */
    days: Schema.NonEmptyArray(Schema.Literals([0, 1, 2, 3, 4, 5, 6])),
    /** `09:30` */
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  }),
  /** `2027-01-04T09:30` */
  Schema.TaggedStruct('Once', {
    at: Schema.String.check(Schema.isPattern(/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d$/)),
  }),
])
export type When = typeof When.Type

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
  when: When,
  on: Schema.Boolean,
  /** Runs after this moment, in milliseconds as `Date.now()`: its last run, one left out, or when it was last changed. */
  since: Schema.Number,
})
export type Schedule = typeof Schedule.Type

/** The first moment after `since` that a schedule is due, or null when there is none. */
export const nextRun = (when: When, since: number): number | null => {
  if (when._tag === 'Once') {
    const at = new Date(when.at).getTime()
    return at > since ? at : null
  }
  const [hours = 0, minutes = 0] = when.time.split(':').map(Number)
  const start = new Date(since)
  for (let day = 0; day <= 7; day++) {
    // Through the calendar rather than by adding 24 hours, which is wrong when the clocks change.
    const at = new Date(start.getFullYear(), start.getMonth(), start.getDate() + day, hours, minutes)
    if (at.getTime() > since && when.days.some((wanted) => wanted === at.getDay())) return at.getTime()
  }
  return null
}
