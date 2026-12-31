import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Effect } from 'effect'

/** A repo beside a test's own, to which a chat can go: what is in the folder for temporary files doesn't count. */
export const otherRepo = (folder: string) =>
  Effect.gen(function* () {
    const [other, temporary] = [join(dirname(folder), 'api'), join(dirname(folder), 'tmp')]
    for (const path of [other, temporary]) mkdirSync(path)
    execFileSync('git', ['init', '-qb', 'main'], { cwd: other })
    const { TMPDIR } = process.env
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        process.env.TMPDIR = temporary
      }),
      () =>
        Effect.sync(() => {
          process.env.TMPDIR = TMPDIR
        }),
    )
    return other
  })
