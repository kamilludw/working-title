import { Equal } from 'effect'
import type { Thread } from '../shared/domain.ts'

export type Chosen = Partial<Pick<Thread, 'provider' | 'account' | 'settings' | 'permission' | 'planning'>>

/**
 * What of the user's choices the workspace doesn't show yet, once they are saved. `before` is what it showed when they
 * were made: a value that is neither that nor the choice was changed by something else since.
 */
export const stillWaiting = (chosen: Chosen, before: Chosen, saved: Chosen): Chosen | null => {
  const keys = Object.keys(chosen) as Array<keyof Chosen>
  const waiting = keys.filter((key) => !Equal.equals(saved[key], chosen[key]) && Equal.equals(saved[key], before[key]))
  return waiting.length === 0 ? null : Object.fromEntries(waiting.map((key) => [key, chosen[key]]))
}
