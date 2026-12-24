import { Effect } from 'effect'
import type { Place } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Commit } from '../../shared/rpc/git.ts'
import type { Version, VersionOf } from '../../shared/rpc/versions.ts'
import type { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { findBaseRef, findRoot } from './changes.ts'
import { makeCommittedReader } from './committed.ts'
import { git } from './git.ts'
import { wantedBase } from './handlers.ts'

/** What git has for a file of `folder`. `base` is what the user's branch is meant for, if anybody said. */
export const readVersion = Effect.fnUntraced(function* (folder: string, of: VersionOf, base: string | null) {
  const at = yield* findRoot(folder)
  if (at === null) return yield* new Rejected({ message: 'This folder is not in a git repository.' })
  if (of._tag === 'InCommit')
    return {
      name: of.commit.slice(0, 7),
      text: yield* makeCommittedReader(at.root, of.path, of.commit),
    } satisfies Version
  const found = yield* findBaseRef(folder, base)
  if (found === null) return yield* new Rejected({ message: 'There is no main branch to compare with.' })
  const { name, ref } = found
  const commit = yield* git(['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`], { cwd: folder })
  return { name, text: yield* makeCommittedReader(folder, of.path, Commit.make(commit.trim())) } satisfies Version
})

/** What answers `VersionsRpc`. */
export const versionHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const services = yield* Effect.context<Exec>()
  const baseOf = wantedBase(threads)
  return {
    ReadVersion: ({ of, place }: { readonly place: Place; readonly of: VersionOf }) =>
      Effect.all([threads.folderOf(place), baseOf(place)]).pipe(
        Effect.flatMap(([folder, base]) => readVersion(folder, of, base)),
        Effect.provideContext(services),
      ),
  }
})
