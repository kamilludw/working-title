import type { Thread } from '../shared/domain.ts'
import { saved } from './saved.ts'

/** A chat that the user deleted at a moment. Older builds didn't keep that. */
type Leaving = Pick<Thread, 'id' | 'title' | 'archived'> & { readonly at?: number }
/** Chats that the user deleted, while they can still come back. Nothing else shows them. */
export const leavingAtom = saved<ReadonlyArray<Leaving>>('leaving', [])

/** So long the user can have a chat back, in milliseconds. */
const PATIENCE = 10_000
/** How much of that is left. Never more than all of it, also when the clock was set back. */
export const timeLeft = (at: number | undefined, now: number) =>
  Math.min(Math.max((at ?? 0) + PATIENCE - now, 0), PATIENCE)
