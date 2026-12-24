import { Effect, Semaphore, Stream } from 'effect'
import type { Place } from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { BranchAction } from '../../shared/rpc/branches.ts'
import type { Commit, DiffOf } from '../../shared/rpc/git.ts'
import type { Discarded, Part } from '../../shared/rpc/parts.ts'
import { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import {
  countLater,
  findCommit,
  inspectBranch,
  listBranches,
  listUnpushed,
  readReplaced,
  runBranchAction,
} from './branches.ts'
import { findRoot } from './changes.ts'
import { applyParts, putBack } from './parts.ts'
import { turnOf } from './turns.ts'

/** What answers `BranchRpc` and `PartsRpc`. */
export const branchHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const exec = yield* Exec
  const find = Effect.fnUntraced(function* (place: Place) {
    const at = yield* findRoot(yield* threads.folderOf(place))
    return at?.root ?? (yield* new Rejected({ message: 'This folder is not in a git repository.' }))
  })
  const look = <A>(place: Place, work: (root: string) => Effect.Effect<A, Rejected, Exec>) =>
    Effect.flatMap(find(place), work).pipe(Effect.provideService(Exec, exec))
  const change = <A>(place: Place, work: (root: string) => Effect.Effect<A, Rejected, Exec>) =>
    look(place, (root) => Semaphore.withPermit(turnOf(root), work(root)))

  return {
    ListBranches: ({ place }: { readonly place: Place }) => look(place, listBranches),
    InspectBranch: ({ name, place }: { readonly place: Place; readonly name: string }) =>
      look(place, (root) => inspectBranch(root, name)),
    FindCommit: ({ hash, place }: { readonly place: Place; readonly hash: string }) =>
      look(place, (root) => findCommit(root, hash)),
    CountLater: ({ commit, place, tip }: { readonly place: Place; readonly commit: Commit; readonly tip: Commit }) =>
      look(place, (root) => countLater(root, commit, tip)),
    ListUnpushed: ({ place, tip }: { readonly place: Place; readonly tip: Commit }) =>
      look(place, (root) => listUnpushed(root, tip)),
    ReadReplaced: ({ place }: { readonly place: Place }) => look(place, readReplaced),
    RunBranchAction: ({ action, place }: { readonly place: Place; readonly action: BranchAction }) =>
      Effect.gen(function* () {
        const root = yield* find(place)
        yield* Semaphore.takeScoped(turnOf(root), 1)
        return runBranchAction(root, action)
      }).pipe(Stream.unwrap, Stream.provideService(Exec, exec)),
    ApplyParts: ({
      place,
      ...of
    }: {
      readonly place: Place
      readonly diff: DiffOf
      readonly seen: string
      readonly how: 'stage' | 'unstage' | 'discard'
      readonly parts: ReadonlyArray<Part>
    }) => change(place, (root) => applyParts(root, of)),
    PutBack: ({ discarded, place }: { readonly place: Place; readonly discarded: Discarded }) =>
      change(place, (root) => putBack(root, discarded)),
  }
})
