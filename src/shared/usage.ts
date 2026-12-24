import type { TokenUse } from './domain.ts'

export const NOTHING: TokenUse = { input: 0, cached: 0, output: 0, cost: null }

/** What was used between two running totals. */
export const usedSince = (before: TokenUse, now: TokenUse): TokenUse => {
  // Agents start again at zero sometimes, such as after `/clear`.
  if (now.input < before.input || now.cached < before.cached || now.output < before.output) return now
  return {
    input: now.input - before.input,
    cached: now.cached - before.cached,
    output: now.output - before.output,
    cost: now.cost === null ? null : Math.max(0, now.cost - (before.cost ?? 0)),
  }
}

export const totalOf = (uses: ReadonlyArray<TokenUse>): TokenUse =>
  uses.reduce(
    (sum, { cached, cost, input, output }) => ({
      input: sum.input + input,
      cached: sum.cached + cached,
      output: sum.output + output,
      cost: cost === null ? sum.cost : (sum.cost ?? 0) + cost,
    }),
    NOTHING,
  )

/** A day of the user's own calendar, as `2026-12-24`. */
export const dayOf = (at: Date) =>
  [at.getFullYear(), at.getMonth() + 1, at.getDate()].map((part) => String(part).padStart(2, '0')).join('-')

/** The last `count` days, today last. */
export const lastDays = (now: Date, count: number): ReadonlyArray<Date> =>
  Array.from({ length: count }, (_, at) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - count + 1 + at))
