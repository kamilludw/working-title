import { Effect, Semaphore } from 'effect'
import type { Place } from '../../shared/domain.ts'
import type { Rejected } from '../../shared/rejected.ts'
import type { Commit, DiffOf } from '../../shared/rpc/git.ts'
import type { Discarded, Part } from '../../shared/rpc/parts.ts'
import { Exec } from '../Exec.ts'
import { Threads } from '../Threads.ts'
import { isStrange } from '../worktrees/repo.ts'
import { countLater, findCommit, inspectBranch, listBranches, listUnpushed, readReplaced } from './branches.ts'
import { requireRoot } from './changes.ts'
import { Hookless } from './git.ts'
import { applyParts, putBack } from './parts.ts'
import { turnOf } from './turns.ts'

/** What answers `BranchRpc` and `PartsRpc`. */
export const branchHandlers = Effect.gen(function* () {
  const threads = yield* Threads
  const exec = yield* Exec
  const find = (place: Place) => Effect.flatMap(threads.folderOf(place), requireRoot)
  const look = <A>(place: Place, work: (root: string) => Effect.Effect<A, Rejected, Exec>) =>
    Effect.flatMap(find(place), work).pipe(Effect.provideService(Exec, exec))
  const change = <A>(place: Place, work: (root: string) => Effect.Effect<A, Rejected, Exec>) =>
    look(place, (root) =>
      isStrange(root).pipe(
        Effect.flatMap((hookless) => Effect.provideService(work(root), Hookless, hookless)),
        Semaphore.withPermit(turnOf(root)),
      ),
    )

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
