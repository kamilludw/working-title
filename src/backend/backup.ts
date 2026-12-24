import { chmod, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const KEPT = 3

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
  const copy = `${filename}.${last}`
  // Under another name until it is complete.
  yield* Effect.promise(() => rm(`${copy}.part`, { force: true }))
  yield* sql`VACUUM INTO ${`${copy}.part`}`
  yield* Effect.promise(async () => {
    await chmod(`${copy}.part`, 0o600)
    await rename(`${copy}.part`, copy)
    const name = basename(filename)
    const copies = (await readdir(dirname(filename)))
      .filter((file) => file.startsWith(`${name}.`) && /^\d+$/.test(file.slice(name.length + 1)))
      .sort((a, b) => Number(b.slice(name.length + 1)) - Number(a.slice(name.length + 1)))
    for (const old of copies.slice(KEPT)) await rm(join(dirname(filename), old), { force: true })
  })
})
