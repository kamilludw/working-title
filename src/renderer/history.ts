import { useAtomSet } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { Atom } from 'effect/reactivity'
import type { Place } from '../shared/domain.ts'
import type { Commit, Repository } from '../shared/rpc/git.ts'
import { again } from './again.ts'
import { Backend } from './backend.ts'
import { openKey } from './changedFiles.ts'
import { openFilesAtom, scopeAtom } from './changes.ts'
import { folderAtom } from './files/state.ts'
import { placeOf, saved, showPanelAtom } from './ui.ts'

/** What the Changes panel shows instead of a list. */
export interface ShownCommit {
  readonly commit: Commit
  readonly isStash: boolean
  /** What it was opened for. */
  readonly file?: FileInCommit | null
}
/** A file by its path from the folder of the place, and by what that was in a commit, from the top folder of the repo. */
export interface FileInCommit {
  readonly path: string
  readonly earlier: string
}
export const shownCommitAtom = Atom.family((_: Place) => Atom.make<ShownCommit | null>(null).pipe(Atom.keepAlive))
/** The file, from the folder of the place, whose history is shown. Null for that of the whole branch. */
export const historyOfAtom = Atom.family((_: Place) => Atom.make<string | null>(null).pipe(Atom.keepAlive))
/** Whether the editor says who changed each line. */
export const blamingAtom = saved('blame', false)
export const stashesOpenAtom = saved('stashes-open', false)

/** A new key, and so a new list, whenever there are new commits or other ones were pushed. */
export const commitsKey = ({ projectId, threadId }: Place, path: string | null, repository: Repository) =>
  JSON.stringify([projectId, threadId, path, repository.commit, repository.upstream, repository.base])
/** Commits, newest first. Set it to get the next page. */
export const commitsAtom = Atom.family((key: string) => {
  const [projectId, threadId, path, tip] = JSON.parse(key)
  const place = placeOf(projectId, threadId)
  return Backend.runtime.pull(
    again(
      Stream.paginate(0, (skip: number) =>
        Backend.use((client) => client('ListCommits', { place, path, tip, skip })).pipe(
          Effect.map(
            ({ commits, more }) => [commits, more ? Option.some(skip + commits.length) : Option.none()] as const,
          ),
        ),
      ),
    ),
  )
})

const commitOf = Atom.family((of: { readonly place: Place; readonly commit: Commit; readonly isStash: boolean }) =>
  Backend.query('ReadCommit', of).pipe(Atom.setIdleTTL('1 minute')),
)
export const commitAtom = (place: Place, { commit, isStash }: ShownCommit) => commitOf({ place, commit, isStash })
/** The chats that wrote a commit. */
export const writersAtom = Atom.family((of: { readonly place: Place; readonly commit: Commit }) =>
  Backend.query('FindWriters', of).pipe(Atom.setIdleTTL('1 minute')),
)

export const stashesAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    get(folderAtom(place))
    return again(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchStashes', { place })))))(get)
  }),
)

/** Shows a commit in the Changes panel, with the diff of a file. */
export const useShowCommit = (place: Place) => {
  const setShown = useAtomSet(shownCommitAtom(place))
  const setOpen = useAtomSet(openFilesAtom(place))
  const setScope = useAtomSet(scopeAtom)
  const showPanel = useAtomSet(showPanelAtom)
  return (commit: Commit, file: FileInCommit | null) => {
    if (file) setOpen((now) => new Set(now).add(openKey({ _tag: 'InCommit', commit, parent: null }, file.earlier)))
    setShown({ commit, isStash: false, file })
    setScope('history')
    showPanel('changes')
  }
}
