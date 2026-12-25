import { Effect, Option, Schema } from 'effect'

/** Codex adds things almost weekly, so what doesn't fit is left out. */
export const each = <A>(schema: Schema.Decoder<A>, values: ReadonlyArray<unknown>) =>
  values.flatMap((value) => Option.toArray(Schema.decodeUnknownOption(schema)(value)))

/** The same, but the log says how many that were. */
export const eachOf = Effect.fnUntraced(function* <A>(
  what: string,
  schema: Schema.Decoder<A>,
  values: ReadonlyArray<unknown>,
) {
  const kept = each(schema, values)
  const lost = values.length - kept.length
  if (lost > 0) yield* Effect.logWarning(`left out ${lost} of the ${what} of Codex, which can’t be read`)
  return kept
})
