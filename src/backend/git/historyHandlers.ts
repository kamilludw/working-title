import { Effect, Stream } from 'effect'
import type { SqlClient } from 'effect/sql'
import type { Place } from '../../shared/domain.ts'
import type { Commit } from '../../shared/rpc/git.ts'
import type { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { Watch } from '../Watch.ts'
import { makeBlameReader } from './blame.ts'
import { findRoot, requireRoot } from './changes.ts'
import { makeCommittedReader } from './committed.ts'
import { fileIn } from './diff.ts'
import { unhurried } from './handlers.ts'
import { findCommits, listCommits, listStashes, readCommit } from './history.ts'
import { findWriters } from './writers.ts'

/** What answers `HistoryRpc`. */
export const historyHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const watch = yield* Watch
  const services = yield* Effect.context<Exec | SqlClient.SqlClient>()
  const find = Effect.fnUntraced(function* (place: Place) {
    const folder = yield* threads.folderOf(place)
    return { folder, root: yield* requireRoot(folder) }
  })

  return {
    ListCommits: ({
      place,
      ...page
    }: {
      readonly place: Place
      readonly tip: Commit
      readonly path: string | null
      readonly skip: number
    }) =>
      Effect.gen(function* () {
        const { folder } = yield* find(place)
        if (page.path !== null) yield* fileIn(folder, page.path)
        return yield* listCommits(folder, page)
      }).pipe(Effect.provideContext(services)),
    ReadCommit: ({
      commit,
      isStash,
      place,
    }: {
      readonly place: Place
      readonly commit: Commit
      readonly isStash: boolean
    }) =>
      Effect.flatMap(find(place), ({ root }) => readCommit(root, commit, isStash)).pipe(
        Effect.provideContext(services),
      ),
    FindCommits: ({ hashes, place }: { readonly place: Place; readonly hashes: ReadonlyArray<string> }) =>
      Effect.flatMap(find(place), ({ root }) => findCommits(root, hashes)).pipe(Effect.provideContext(services)),
    FindWriters: ({ commit, place }: { readonly place: Place; readonly commit: Commit }) =>
      Effect.flatMap(find(place), ({ root }) => findWriters(place.projectId, root, commit)).pipe(
        Effect.provideContext(services),
      ),
    WatchStashes: ({ place }: { readonly place: Place }) =>
      Effect.map(find(place), ({ root }) => {
        const read = unhurried(listStashes(root))
        return watch.changes(root).pipe(
          Stream.mapEffect(() => read),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    WatchBlame: ({ path, place }: { readonly place: Place; readonly path: string }) =>
      Effect.gen(function* () {
        const folder = yield* threads.folderOf(place)
        const at = yield* findRoot(folder)
        const read = unhurried(makeBlameReader(folder, path))
        return watch.changes(at?.root ?? folder).pipe(
          Stream.mapEffect(() => read),
          Stream.filter((blame) => blame !== null),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
    WatchCommitted: ({ path, place }: { readonly place: Place; readonly path: string }) =>
      Effect.gen(function* () {
        const folder = yield* threads.folderOf(place)
        const at = yield* findRoot(folder)
        const read = unhurried(makeCommittedReader(folder, path))
        return watch.changes(at?.root ?? folder).pipe(
          Stream.mapEffect(() => read),
          Stream.changesWith((a, b) => a === b),
        )
      }).pipe(Stream.unwrap, Stream.provideContext(services)),
  }
})
