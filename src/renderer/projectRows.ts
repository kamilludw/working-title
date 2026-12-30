import { AsyncResult } from 'effect/reactivity'

/** Whether a row of the project's page has anything to show. Null while that isn't known, or without such a row. */
export type Holds = boolean | null

/** What couldn't be read counts, as its row says why. */
export const holds = <A>(result: AsyncResult.AsyncResult<A, unknown>, test: (value: A) => boolean): Holds =>
  AsyncResult.isInitial(result) ? null : AsyncResult.isFailure(result) || test(result.value)

/** Those that hold something join the ones shown before. The same set when none does. */
export const withFilled = <Name extends string>(
  shown: ReadonlySet<Name>,
  rows: ReadonlyMap<Name, Holds>,
): ReadonlySet<Name> => {
  const filled = [...rows].flatMap(([name, holds]) => (holds && !shown.has(name) ? [name] : []))
  return filled.length === 0 ? shown : new Set([...shown, ...filled])
}

/** The names for the last line. */
export const nothingYet = <Name extends string>(shown: ReadonlySet<Name>, rows: ReadonlyMap<Name, Holds>) =>
  [...rows].flatMap(([name, holds]) => (holds === false && !shown.has(name) ? [name] : []))
