/** Everything here looks at least every 20 seconds, so after a longer gap the Mac has slept. */
const GAP = 45_000
const AWAKE = 60_000

/**
 * Tells at each look whether the Mac is there to stay. It wakes for seconds in the night, which is too short for an
 * agent: what starts then is cut off, and its moment is spent. The start of the app counts as steady.
 */
export const makeSteady = () => {
  let last: number | null = null
  let since = Number.NEGATIVE_INFINITY
  return (now: number) => {
    // Backwards when the clock was set.
    if (last !== null && (now < last || now - last > GAP)) since = now
    last = now
    return now - since >= AWAKE
  }
}
