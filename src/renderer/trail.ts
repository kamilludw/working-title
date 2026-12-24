import type { ProjectId, ThreadId } from '../shared/domain.ts'

/** What can fill the window: a chat, a project, or the overview when null. */
export type Stop = ThreadId | ProjectId | null
/** What was open before and after, the nearest last. */
export interface Trail {
  readonly back: ReadonlyArray<Stop>
  readonly now: Stop
  readonly forward: ReadonlyArray<Stop>
}

const LONGEST = 100

export const visit = (trail: Trail, stop: Stop): Trail =>
  stop === trail.now ? trail : { back: [...trail.back, trail.now].slice(-LONGEST), now: stop, forward: [] }

/** Leaves out what has been deleted since. Null when there is nothing in that direction. */
export const goAlong = (
  { back, forward, now }: Trail,
  direction: 'back' | 'forward',
  isThere: (stop: Stop) => boolean,
): Trail | null => {
  const ahead = direction === 'back' ? back : forward
  const at = ahead.findLastIndex((stop) => stop !== now && isThere(stop))
  const next = ahead[at]
  if (next === undefined) return null
  const rest = ahead.slice(0, at)
  const behind = [...(direction === 'back' ? forward : back), now]
  return direction === 'back' ? { back: rest, now: next, forward: behind } : { back: behind, now: next, forward: rest }
}
