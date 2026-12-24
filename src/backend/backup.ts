import { existsSync } from 'node:fs'
import { chmod, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const KEPT = 3

/** Leaves the newest of those whose suffix is of the same `kind`. */
const copyTo = Effect.fnUntraced(function* (filename: string, suffix: string, kind: RegExp) {
  const sql = yield* SqlClient.SqlClient
  const copy = `${filename}.${suffix}`
  // Under another name until it is complete.
  const part = `${copy}.part`
  const removePart = Effect.promise(() => rm(part, { force: true }))
  yield* removePart
  yield* sql`VACUUM INTO ${part}`.pipe(Effect.onError(() => removePart))
  yield* Effect.promise(async () => {
    await chmod(part, 0o600)
    await rename(part, copy)
    const suffixes = (await readdir(dirname(filename)))
      .filter((file) => file.startsWith(`${basename(filename)}.`))
      .map((file) => file.slice(basename(filename).length + 1))
      .filter((other) => kind.test(other))
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
    for (const old of suffixes.slice(KEPT)) await rm(`${filename}.${old}`, { force: true })
  })
})

/**
 * Copies the database to a file beside it before a newer version of the app changes how it is made up: there is no
 * way back from that. `changes` is how many this version knows. Named after the last change it has, so `data.db.7` is from before change 8.
 */
export const backUpBefore = Effect.fn('backUpBefore')(function* (filename: string, changes: number) {
  const sql = yield* SqlClient.SqlClient
  const [table] = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations'`
  if (!table) return
  const [row] = yield* sql<{ last: number | null; count: number }>`
    SELECT max(migration_id) AS last, count(*) AS count FROM effect_sql_migrations`
  const last = row?.last ?? null
  if (last === null || !row || row.count >= changes) return
  yield* copyTo(filename, `${last}`, /^\d+$/)
})

/** The day of the last daily copy among the names of files, null without one. */
export const newestDay = (names: ReadonlyArray<string>) =>
  names
    .flatMap((name) => /\.day-(\d{4}-\d\d-\d\d)$/.exec(name)?.[1] ?? [])
    .sort()
    .at(-1) ?? null

/** Copies the database once for each `day`: a damaged file is rare, but would be the end of every chat. */
export const backUpDaily = Effect.fn('backUpDaily')(function* (filename: string, day: string) {
  if (existsSync(`${filename}.day-${day}`)) return
  yield* Effect.promise(async () => {
    // Of a day on which the Mac lost power: nothing else would ever remove it.
    const isLeft = (file: string) => file.startsWith(`${basename(filename)}.day-`) && file.endsWith('.part')
    for (const file of (await readdir(dirname(filename))).filter(isLeft))
      await rm(join(dirname(filename), file), { force: true })
  })
  yield* copyTo(filename, `day-${day}`, /^day-[\d-]+$/)
})
