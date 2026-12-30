import type { Worked } from '../shared/domain.ts'
import { momentOf } from '../shared/obstacleText.ts'

export const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** Nobody waits that long without doing something else. */
const LONG = 10 * MINUTE

/** Like `11 h 25 min`. */
export const lengthOf = (milliseconds: number) => {
  const minutes = Math.floor(milliseconds / MINUTE)
  const [hours, rest] = [Math.floor(minutes / 60), minutes % 60]
  return [hours > 0 && `${hours} h`, (rest > 0 || hours === 0) && `${rest} min`].filter(Boolean).join(' ')
}

/** Like `09:38, after 11 h 25 min`. Null while the end is news of a moment ago. */
export const finishText = ({ from, to }: Worked & { readonly to: number }, now: number) => {
  if (to - from >= LONG) return `${momentOf(to)}, after ${lengthOf(to - from)}`
  return now - to >= HOUR ? momentOf(to) : null
}
