import { Schema } from 'effect'
import { ProjectId, ThreadId } from './domain.ts'

/** When the script runs. `Once` needs no more than the `next` of the lookout. */
export const Pace = Schema.Union([
  Schema.TaggedStruct('Once', {}),
  /** In minutes. `from`: the first time, from which all others are counted. */
  Schema.TaggedStruct('Every', { minutes: Schema.Number, from: Schema.Number }),
  /** At `09:30`, also when the clocks change. */
  Schema.TaggedStruct('Daily', { time: Schema.String }),
])
export type Pace = typeof Pace.Type

/** A script that an agent wrote and the user agreed to. The app runs it by itself, and tells which names come and go. */
export const Lookout = Schema.Struct({
  threadId: ThreadId,
  /** The folder of its project or the worktree there, once the chat has gone to another project. The yes was for that. */
  stays: Schema.NullOr(Schema.Struct({ projectId: ProjectId, worktree: Schema.NullOr(Schema.String) })),
  title: Schema.String,
  script: Schema.String,
  pace: Pace,
  /** Null once it no longer runs by itself. In milliseconds, as all moments here. */
  next: Schema.NullOr(Schema.Number),
  /** What was left when it could last look, and when that was. */
  rows: Schema.Array(Schema.Struct({ name: Schema.String, details: Schema.String })),
  seenAt: Schema.Number,
  /** Those that were there before, newest first, with when each was last seen. */
  gone: Schema.Array(Schema.Struct({ name: Schema.String, seenAt: Schema.Number })),
  /** Since when nothing has been left. */
  emptySince: Schema.NullOr(Schema.Number),
  /** Why it couldn’t look the last time. */
  trouble: Schema.NullOr(Schema.String),
})
export type Lookout = typeof Lookout.Type

/** `every 2 h`. Null for one that looks once. */
export const paceText = (pace: Pace) => {
  if (pace._tag === 'Once') return null
  if (pace._tag === 'Daily') return `every day at ${pace.time}`
  if (pace.minutes === 60) return 'every hour'
  const [hours, rest] = [Math.floor(pace.minutes / 60), pace.minutes % 60]
  return `every ${[hours > 0 && `${hours} h`, rest > 0 && `${rest} min`].filter(Boolean).join(' ')}`
}

export const leftText = ({ rows }: Pick<Lookout, 'rows'>) =>
  rows.length === 0 ? 'nothing left' : `${rows.length} left`
