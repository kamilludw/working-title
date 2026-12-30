import { existsSync } from 'node:fs'
import { chmod, readdir, rename, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { Effect } from 'effect'
import { SqlClient } from 'effect/sql'

const KEPT = 3

/** The build has it beside the backend, under the same name. */
const WORKER = new URL(import.meta.url.endsWith('.ts') ? 'backupWorker.ts' : 'backupWorker.js', import.meta.url)

export interface Copying {
  readonly from: string
  readonly to: string
}
/** In a thread of its own, as it takes seconds for each GB. */
const copyAside = (copying: Copying) =>
  Effect.callback<void>((resume) => {
    const worker = new Worker(WORKER, { workerData: copying })
    worker.once('error', (error) => resume(Effect.die(error)))
    // Anything but 0 is a copy that isn’t whole.
    worker.once('exit', (code) => resume(code === 0 ? Effect.void : Effect.die(new Error('The copy stopped early.'))))
    // It only stops once the copy is made, and what else has to end when the app quits must not wait for that.
    return Effect.sync(() => void worker.terminate())
  })

/** Leaves the newest of those whose suffix is of the same `kind`. */
const copyTo = Effect.fnUntraced(function* <E, R>(
  filename: string,
  suffix: string,
  kind: RegExp,
  make: (to: string) => Effect.Effect<unknown, E, R>,
) {
  const copy = `${filename}.${suffix}`
  // Under another name until it is complete.
  const part = `${copy}.part`
  const removePart = Effect.promise(() => rm(part, { force: true }))
  yield* removePart
  yield* make(part).pipe(Effect.onError(() => removePart))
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
 * way back from that. `known` are the changes of this version; the database can also have some of another build. Named
 * after the last change it has, so `data.db.7` is from before change 8.
 */
export const backUpBefore = Effect.fn('backUpBefore')(function* (filename: string, known: ReadonlyArray<number>) {
  const sql = yield* SqlClient.SqlClient
  const [table] = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations'`
  if (!table) return
  const rows = yield* sql<{ id: number }>`SELECT migration_id AS id FROM effect_sql_migrations`
  const done = new Set(rows.map(({ id }) => id))
  if (done.size === 0 || known.every((id) => done.has(id))) return
  yield* copyTo(filename, `${Math.max(...done)}`, /^\d+$/, (to) => sql`VACUUM INTO ${to}`)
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
    const isLeft = (file: string) => file.startsWith(`${basename(filename)}.day-`) && /\.part(-journal)?$/.test(file)
    for (const file of (await readdir(dirname(filename))).filter(isLeft))
      await rm(join(dirname(filename), file), { force: true })
  })
  yield* copyTo(filename, `day-${day}`, /^day-[\d-]+$/, (to) => copyAside({ from: filename, to }))
})
