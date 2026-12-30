import { Schema } from 'effect'
import { type Thread, ThreadId } from './domain.ts'

/** A message that goes to a chat by itself at a set moment, whatever happens in the chat until then. */
export const FollowUp = Schema.Struct({
  threadId: ThreadId,
  text: Schema.String,
  /** In milliseconds, as `Date.now()`. */
  at: Schema.Number,
})
export type FollowUp = typeof FollowUp.Type

/** Whether the agent of a chat can go on to the end while nobody is there. Only Claude can judge what it runs. */
export const goesAlone = ({ permission, planning, provider }: Pick<Thread, 'permission' | 'planning' | 'provider'>) =>
  provider === 'claude' && permission !== 'ask' && !planning

/** Before the text of an agent's own, for the agent. */
export const SET_BY_AGENT = 'You set this follow-up yourself; the user agreed to it.\n\n'
