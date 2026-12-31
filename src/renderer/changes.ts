import { useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { Place, ThreadId } from '../shared/domain.ts'
import { isBranchAction } from '../shared/rpc/branches.ts'
import type { Comparison, DiffOf, GitEvent, Repository, SlowGitAction } from '../shared/rpc/git.ts'
import { MAX_SAID, type SlowAction } from '../shared/rpc/slowGit.ts'
import { again, askNow } from './again.ts'
import { Backend } from './backend.ts'
import { blockedAtom, leftText, noteBranchEvent, undoAtom } from './branches.ts'
import { countComments, type Spot } from './changedFiles.ts'
import { OPERATIONS } from './conflicts.ts'
import { folderAtom, type PlaceIn, placeInAtom } from './files/state.ts'
import type { ReviewComment } from './review.ts'
import { seenAtom, withLooked } from './seenFiles.ts'
import type { Step } from './steps.ts'
import { placeOf, saved } from './ui.ts'
import { whileVisible } from './visible.ts'

const SCOPES = ['uncommitted', 'turn', 'branch', 'history'] as const
export type ChangesScope = (typeof SCOPES)[number]
/** Not `changes-scope`: 6217ac8, to which the README leads back, would show an empty window for one that it lacks. */
export const scopeAtom = saved<ChangesScope>('changes-list', 'uncommitted', (scope) => SCOPES.includes(scope))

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
      again(
        whileVisible(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchChanges', { place, scope }))))),
      ),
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
    again(
      whileVisible(
        Stream.unwrap(
          Backend.use((client) => Effect.succeed(client('WatchDiff', { place: placeOf(projectId, threadId), diff }))),
        ),
      ),
    ),
  )
})

/** The lines that only moved, by a key as `diffKey` makes it, but for all files of a comparison. */
export const movedAtom = Atom.family((key: string) => {
  const [projectId, threadId, _folder, comparison] = JSON.parse(key)
  return Backend.runtime.atom(
    again(
      whileVisible(
        Stream.unwrap(
          Backend.use((client) =>
            Effect.succeed(client('WatchMoved', { place: placeOf(projectId, threadId), comparison })),
          ),
        ),
      ),
    ),
  )
})
export const movedKey = ({ projectId, threadId }: Place, folder: string, comparison: Comparison) =>
  JSON.stringify([projectId, threadId, folder, comparison])

const NOTHING_OPEN: ReadonlySet<string> = new Set()
/** The files whose diff is shown. */
export const openFilesAtom = Atom.family((place: Place) => {
  const seen = seenAtom(place.threadId ?? place.projectId)
  const open: Atom.Writable<ReadonlySet<string>> = Atom.writable(
    () => NOTHING_OPEN,
    (context, now: ReadonlySet<string>) => {
      context.set(seen, withLooked(context.get(seen), context.get(open), now))
      context.setSelf(now)
    },
  ).pipe(Atom.keepAlive)
  return open
})
/** Where the lists were left. */
export const spotsAtom = Atom.family((_: Place) =>
  Atom.make<Readonly<Partial<Record<ChangesScope, Spot | null>>>>({}).pipe(Atom.keepAlive),
)

/** What is typed above the lists to find files. */
export const filtersAtom = Atom.family((_: Place) =>
  Atom.make<Readonly<Partial<Record<ChangesScope, string>>>>({}).pipe(Atom.keepAlive),
)

/** The `openKey` of a file that the list goes to as soon as it is there. */
export const askedFileAtom = Atom.family((_: Place) => Atom.make<string | null>(null).pipe(Atom.keepAlive))

/** The file whose diff the cursor goes to once it is drawn, by its `openKey`, and from which side. */
export const enteringAtom = Atom.family((_: Place) =>
  Atom.make<{ readonly key: string; readonly step: Step } | null>(null).pipe(Atom.keepAlive),
)

/** The message of the next commit. */
export const messageAtom = Atom.family(({ projectId, threadId }: Place) => saved(`commit-${projectId}/${threadId}`, ''))
/**
 * The commit that the next one replaces, as it was when the user chose that: an agent may commit meanwhile. Kept as long
 * as the message, or the old one would be there for a second commit.
 */
export const amendAtom = Atom.family(({ folder, place: { projectId, threadId } }: PlaceIn) =>
  saved<Pick<Repository, 'commit' | 'message'> | null>(`amend-${projectId}/${threadId}/${folder}`, null),
)

const didOf = (action: SlowGitAction, { finished, way }: Extract<GitEvent, { _tag: 'Moved' }>) => {
  if (way._tag === 'Loose') return leftText(way.commit)
  if (action._tag === 'Abort' && way._tag === 'Tip') return leftText(way.to)
  if (action._tag === 'Update') return `Updated from ${action.base}`
  return finished === null || finished === 'apply' ? 'Amended' : `Finished the ${OPERATIONS[finished]}`
}
/** Goes on with what the backend does already, or has done. */
interface Join {
  readonly _tag: 'Join'
  readonly action: SlowAction
}
/** Whether the user stopped it, and it has yet to end: git first finishes the files it is writing. */
export const stoppingAtom = Atom.family((_: Place) => Atom.make(false).pipe(Atom.keepAlive))
/** Runs what can take minutes, also while the panel is closed. Its value is what is running and what that printed. */
export const slowActionAtom = Atom.family((place: Place) =>
  Backend.runtime
    .fn((asked: SlowAction | Join, get: Atom.FnContext) => {
      const action = asked._tag === 'Join' ? asked.action : asked
      // Where it began, also when the chat moves meanwhile.
      const here = get.registry.get(placeInAtom(place))
      get.set(stoppingAtom(place), false)
      if (isBranchAction(action)) get.set(blockedAtom(here), null)
      const forget = Effect.sync(() => {
        const used = action._tag === 'Commit' ? action.message : action._tag === 'Stash' ? action.name : null
        // After a reload there may be another one by now.
        if (used === null || get.registry.get(messageAtom(place)) !== used) return
        get.set(messageAtom(place), '')
        get.set(amendAtom(here), null)
      })
      return Stream.unwrap(
        Backend.use((client) =>
          Effect.succeed(
            asked._tag === 'Join' ? client('FollowRunning', { place }) : client('RunSlowly', { place, action: asked }),
          ),
        ),
      ).pipe(
        Stream.map((event) => {
          if (event._tag === 'Said') return event.text
          if (isBranchAction(action)) {
            if (event._tag !== 'Moved') noteBranchEvent({ place, here, action }, event, get)
          } else if (event._tag === 'Moved') get.set(undoAtom(here), { text: didOf(action, event), way: event.way })
          return ''
        }),
        Stream.concat(Stream.drain(Stream.fromEffect(forget))),
        Stream.scan(
          () => '',
          (said, text) => (said + text).slice(-MAX_SAID),
        ),
        Stream.map((said) => ({ action: action._tag, said })),
        Stream.ensuring(Effect.sync(askNow)),
      )
    })
    .pipe(Atom.keepAlive),
)
/** Once for each place: joins what was begun there before the window was loaded again. */
export const joiningAtom = Atom.family((place: Place) =>
  Backend.runtime
    .atom((get) =>
      Backend.use((client) => client('ReadRunning', { place })).pipe(
        Effect.map((action) => {
          const slow = slowActionAtom(place)
          if (action !== null && AsyncResult.isInitial(get.registry.get(slow))) get.set(slow, { _tag: 'Join', action })
        }),
      ),
    )
    .pipe(Atom.keepAlive),
)

export const NO_COMMENTS: ReadonlyArray<ReviewComment> = []
/** The comments that the agent hasn't got yet. */
export const reviewAtom = Atom.family((threadId: ThreadId) => saved(`review-${threadId}`, NO_COMMENTS))
const noneAtom = Atom.make(NO_COMMENTS)
/** The same where there may be no chat to comment to. */
export const commentsAtom = (threadId: ThreadId | null) => (threadId === null ? noneAtom : reviewAtom(threadId))
/** As text, so that it stays the same while one of them is typed. */
export const commentCountsAtom = Atom.family((threadId: ThreadId | null) =>
  Atom.make((get) => JSON.stringify(countComments(get(commentsAtom(threadId))))),
)
