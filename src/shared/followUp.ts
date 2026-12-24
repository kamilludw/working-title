import { Schema } from 'effect'
import { ThreadId } from './domain.ts'

/** A message that goes to a chat by itself at a set moment, whatever happens in the chat until then. */
export const FollowUp = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  /** In milliseconds, as `Date.now()`. */
  at: Schema.Number,
})
export type FollowUp = typeof FollowUp.Type
