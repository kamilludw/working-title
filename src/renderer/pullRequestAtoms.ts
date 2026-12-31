import { AsyncResult, Atom } from 'effect/reactivity'
import type { Place, ProjectId } from '../shared/domain.ts'
import type { ReviewThread } from '../shared/pullRequest.ts'
import { branchIn } from '../shared/rpc/worktrees.ts'
import type { PullRequestAddress } from '../shared/ticket.ts'
import { Backend } from './backend.ts'
import { folderAtom } from './files/state.ts'
import { keep, keptKeys } from './storage.ts'
import { placeAtom, saved } from './ui.ts'
import { headAtom } from './worktrees.ts'

const answerAtom = (place: Place, number: number | null) =>
  Backend.runtime
    .atom((get) => {
      // A chat can move to another folder, and so to another branch.
      get(folderAtom(place))
      return Backend.use((client) => client('ReadPullRequest', { place, number }))
    })
    .pipe(Atom.keepAlive)

/** What GitHub has for the branch of a place. Asked once; whoever shows it decides when to ask again. */
export const pullRequestAtom = Atom.family((place: Place) => answerAtom(place, null))
/** Any pull request of the place's repo, by number. */
export const numberedPullRequestAtom = Atom.family((of: { readonly place: Place; readonly number: number }) =>
  answerAtom(of.place, of.number),
)
/** Only how it is, which costs GitHub less. By branch too: after a switch nothing of the one before may show. */
const briefAtom = Atom.family(({ place }: { readonly place: Place; readonly branch: string }) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadBranchPullRequests', { places: [place] }))),
)
const NOT_ASKED: ReturnType<typeof briefAtom> = Atom.make(AsyncResult.initial())
/** Which atom has that of the open chat. Whoever shows it decides when to ask again. */
export const openedBriefAtom = Atom.make((get) => {
  const place = get(placeAtom)
  const branch = place && branchIn(get(headAtom(get(folderAtom(place)))))
  return place === null || branch === null ? NOT_ASKED : briefAtom({ place, branch })
})
/** What the panel shows instead of the pull request of the branch. */
export const chosenPullRequestAtom = Atom.family((_: Place) => Atom.make<number | null>(null).pipe(Atom.keepAlive))
export const pullRequestInboxAtom = Atom.family((place: Place) =>
  Backend.query('ListPullRequests', { place }).pipe(Atom.keepAlive),
)
/** Asked anew each time that it is typed or pasted. */
const foundFamily = Atom.family((of: PullRequestAddress) =>
  Backend.query('FindPullRequest', of).pipe(Atom.setIdleTTL(0)),
)
const NOT_LOOKED_UP: ReturnType<typeof foundFamily> = Atom.make(AsyncResult.initial())
export const foundPullRequestAtom = (of: PullRequestAddress | null) => (of === null ? NOT_LOOKED_UP : foundFamily(of))

/** What the user changed in the form for a new pull request. The rest follows the branch. */
export interface Edits {
  readonly title?: string
  readonly body?: string
  readonly base?: string
}
export const NO_EDITS: Edits = {}
export const editsAtom = Atom.family(
  ({ branch, place: { projectId, threadId } }: { readonly place: Place; readonly branch: string }) =>
    saved(`pr-${projectId}/${threadId}/${branch}`, NO_EDITS),
)
/** Whether one is being made. The repo's checks before a push can take minutes, and the panel may close meanwhile. */
export const creatingAtom = Atom.family((_: Place) => Atom.make(false).pipe(Atom.keepAlive))
/**
 * A text that is kept by what it is about, in whichever chat that is shown. A key beside it says in which chat it was
 * written last, as its worktree stays for it.
 */
const writtenInChat = <A>(key: string, textOf: (draft: A) => string) => {
  const draft = saved<A | null>(key, null)
  return Atom.writable(
    (get) => get(draft),
    (context, value: A | null) => {
      context.set(draft, value)
      const id = value !== null && textOf(value).trim() !== '' ? context.get(placeAtom)?.threadId : null
      const mark = id && `written-${id}/${key}`
      const others = keptKeys().filter((it) => it.startsWith('written-') && it.endsWith(`/${key}`) && it !== mark)
      for (const other of others) keep(other, null)
      if (mark) keep(mark, 'true')
    },
  )
}
/** An answer to a review thread, by its id, that isn't sent yet. Null while the user isn't writing one. */
export const replyAtom = Atom.family((id: string) => writtenInChat<string>(`reply-${id}`, (text) => text))
/** Those of some review threads that the user is answering, also with an empty box: they may be writing it anew. */
export const answeringAtom = (threads: ReadonlyArray<ReviewThread>) =>
  Atom.make((get) => threads.filter(({ id }) => get(replyAtom(id)) !== null))
/** Whether it is being sent, by the same id: the panel may close meanwhile. */
export const replyingAtom = Atom.family((_: string) => Atom.make(false).pipe(Atom.keepAlive))
/** What the user thinks of the commit that they saw when they began to write. */
interface ReviewDraft {
  readonly body: string
  readonly headSha: string
}
/** A review that isn't sent yet, by the address of its pull request. Null while the user isn't writing one. */
export const reviewAtom = Atom.family((url: string) => writtenInChat<ReviewDraft>(`review-${url}`, ({ body }) => body))
/** Whether it is being sent, by the same address: the panel may close meanwhile. */
export const sendingAtom = Atom.family((_: string) => Atom.make(false).pipe(Atom.keepAlive))
/** Whether new pull requests start as a draft, as the user had it last. */
export const startAsDraftAtom = Atom.family((projectId: ProjectId) => saved(`pr-draft-${projectId}`, true))
