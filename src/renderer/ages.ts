const HOUR = 60
const DAY = 24 * HOUR
const STEPS = [
  [365 * DAY, 'y'],
  [30 * DAY, 'mo'],
  [DAY, 'd'],
  [HOUR, 'h'],
  [1, 'min'],
] as const
/** How long ago, in as little room as possible: `3 d`. */
export const age = (at: number, now = Date.now()) => {
  const minutes = Math.floor((now - at) / 60_000)
  const [size, unit] = STEPS.find(([size]) => minutes >= size) ?? []
  return size === undefined ? 'now' : `${Math.floor(minutes / size)} ${unit}`
}
/** A formatter that is kept would keep its time zone too. */
export const dateOf = (at: number) => new Date(at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })
