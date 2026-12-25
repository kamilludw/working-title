import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { Atom } from 'effect/reactivity'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { BranchAction } from '../shared/rpc/branches.ts'
import type { DiffOf, GitAction, Repository, Stopped } from '../shared/rpc/git.ts'
import { Backend } from './backend.ts'
import { isBranchAction, runBranchAction, undoAtom } from './branches.ts'
import { countComments, type Spot } from './changedFiles.ts'
import { OPERATIONS } from './conflicts.ts'
import { folderAtom, type PlaceIn, placeInAtom } from './files/state.ts'
import type { ReviewComment } from './review.ts'
import type { Step } from './steps.ts'
import { placeOf, saved } from './ui.ts'
import { whileVisible } from './visible.ts'

export type ChangesScope = 'uncommitted' | 'turn' | 'branch' | 'history'
export const scopeAtom = saved<ChangesScope>('changes-scope', 'uncommitted')

/** By folder too: a chat can move to another one, and what is in the last must not be taken for what is there. */
const changesIn = Atom.family(
  ({
    place,
    scope,
  }: {
    readonly place: Place
    readonly folder: string
    readonly scope: 'uncommitted' | 'turn' | 'branch'
  }) =>
    Backend.runtime.atom(
      whileVisible(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchChanges', { place, scope }))))),
    ),
)
/** What a place changed in the folder that it works in now. */
export const useChangesAtom = (place: Place, scope: ChangesScope) =>
  changesIn({
    place,
    folder: useAtomValue(folderAtom(place)),
    // For the branch, and to know when there are new commits.
    scope: scope === 'history' ? 'uncommitted' : scope,
  })

/** A key that is the same for the same diff, also after the list was read again. */
export const diffKey = (
  { projectId, threadId }: Place,
  folder: string,
  { comparison, from, path, submodule }: DiffOf,
) => JSON.stringify([projectId, threadId, folder, comparison, path, from, submodule])
export const diffAtom = Atom.family((key: string) => {
  const [projectId, threadId, _folder, comparison, path, from, submodule] = JSON.parse(key)
  const diff: DiffOf = { comparison, path, from, submodule }
  return Backend.runtime.atom(
    whileVisible(
      Stream.unwrap(
        Backend.use((client) => Effect.succeed(client('WatchDiff', { place: placeOf(projectId, threadId), diff }))),
      ),
    ),
  )
})

const NOTHING_OPEN: ReadonlySet<string> = new Set()
/** The files whose diff is shown. */
export const openFilesAtom = Atom.family((_: Place) => Atom.make(NOTHING_OPEN).pipe(Atom.keepAlive))
/** Where the lists were left. */
export const spotsAtom = Atom.family((_: Place) =>
  Atom.make<Readonly<Partial<Record<ChangesScope, Spot | null>>>>({}).pipe(Atom.keepAlive),
)

/** The `openKey` of a file that the list goes to as soon as it is there. */
export const askedFileAtom = Atom.family((_: Place) => Atom.make<string | null>(null).pipe(Atom.keepAlive))

/** The file whose diff the cursor goes to once it is drawn, by its `openKey`, and from which side. */
export const enteringAtom = Atom.family((_: Place) =>
  Atom.make<{ readonly key: string; readonly step: Step } | null>(null).pipe(Atom.keepAlive),
)

/** The message of the next commit. */
export const messageAtom = Atom.family(({ projectId, threadId }: Place) => saved(`commit-${projectId}/${threadId}`, ''))
/** The commit that the next one replaces, as it was when the user chose that: an agent may commit meanwhile. */
export const amendAtom = Atom.family((_: PlaceIn) =>
  Atom.make<Pick<Repository, 'commit' | 'message'> | null>(null).pipe(Atom.keepAlive),
)

/** Not longer than anybody reads. */
const MAX_SAID = 20_000
export type SlowAction = Extract<
  GitAction,
  {
    _tag: 'Commit' | 'Push' | 'Pull' | 'Fetch' | 'Stash' | 'Unstash' | 'DropStash' | 'Update' | 'Continue' | 'Abort'
  }
>
const didOf = (action: SlowAction, finished: Stopped['kind'] | null) => {
  if (action._tag === 'Update') return `Updated from ${action.base}`
  return finished === null || finished === 'apply' ? 'Amended' : `Finished the ${OPERATIONS[finished]}`
}
/** Runs what can take minutes, also while the panel is closed. Its value is what is running and what that printed. */
export const slowActionAtom = Atom.family((place: Place) =>
  Backend.runtime
    .fn((action: SlowAction | BranchAction, get: Atom.FnContext) => {
      const here = get.registry.get(placeInAtom(place))
      const forget = Effect.sync(() => {
        if (action._tag !== 'Commit' && action._tag !== 'Stash') return
        get.set(messageAtom(place), '')
        get.set(amendAtom(here), null)
      })
      const texts = isBranchAction(action)
        ? runBranchAction(place, action, get)
        : Stream.unwrap(Backend.use((client) => Effect.succeed(client('RunGit', { place, action })))).pipe(
            Stream.map((event) => {
              if (event._tag === 'Said') return event.text
              get.set(undoAtom(here), { text: didOf(action, event.finished), way: event.way })
              return ''
            }),
            Stream.concat(Stream.drain(Stream.fromEffect(forget))),
          )
      return texts.pipe(
        Stream.scan(
          () => '',
          (said, text) => (said + text).slice(-MAX_SAID),
        ),
        Stream.map((said) => ({ action: action._tag, said })),
      )
    })
    .pipe(Atom.keepAlive),
)

export const NO_COMMENTS: ReadonlyArray<ReviewComment> = []
/** The comments that the agent hasn't got yet. */
export const reviewAtom = Atom.family((threadId: ThreadId) => saved(`review-${threadId}`, NO_COMMENTS))
/** As text, so that it stays the same while one of them is typed. */
export const commentCountsAtom = Atom.family((threadId: ThreadId | null) =>
  Atom.make((get) => JSON.stringify(countComments(threadId === null ? NO_COMMENTS : get(reviewAtom(threadId))))),
)
