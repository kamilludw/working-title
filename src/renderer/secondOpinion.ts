import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext } from 'react'
import {
  type Item,
  type ItemId,
  isActive,
  type Place,
  PROVIDER_NAMES,
  type Thread,
  type ThreadId,
} from '../shared/domain.ts'
import { findingsIn } from '../shared/findings.ts'
import type { DiffSize } from '../shared/rpc/git.ts'
import { nextReviewRequest, otherAgent, type Reviewable, reviewRequest, reviewTitle } from '../shared/secondOpinion.ts'
import { transcriptAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { folderAtom } from './files/state.ts'
import { type Decisions, stateOf } from './reviewFindings.ts'
import { cardOf, decisionsAtom, reviewedAtom, reviewedChatAtom } from './tour.ts'
import { draftsAtom, openedAtom, revealAtom, unsentAtom } from './ui.ts'

/** The chat with the newest review of a chat, in the same folder. Null until something was asked there. */
const reviewOfAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get) => {
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] as ReadonlyArray<Thread> }))
    const chat = threads.find((thread) => thread.id === id)
    if (!chat) return null
    // The app archives one that it asked for itself.
    const isBeside = ({ archived, projectId, providerThreadOf, reviewOf, worktree }: Thread) =>
      (!archived || reviewOf != null) &&
      providerThreadOf !== null &&
      projectId === chat.projectId &&
      worktree?.path === chat.worktree?.path
    return threads.find((thread) => isBeside(thread) && get(reviewedChatAtom(thread.id)) === id) ?? null
  }),
)

/** The findings that the user dismissed, of those in these items. */
const dismissedIn = (items: ReadonlyArray<Item>, decisionsOf: (item: ItemId) => Decisions) =>
  items.flatMap(({ content, id }) => {
    const findings =
      content._tag === 'Findings'
        ? content.findings
        : content._tag === 'AgentMessage'
          ? (findingsIn(content.text)?.findings ?? [])
          : []
    return findings.filter((_, at) => stateOf(findings, decisionsOf(id), at) === 'dismissed')
  })

/**
 * Has the other agent look at the changes in a chat's folder, with the request in the message box: `anew` in a new chat
 * there, `again` in the one with its last review. `base` is what a whole branch is compared with, `size` how much is
 * shown: without any there is nothing to begin with, but what was committed since can still be looked at `again`.
 */
export const useSecondOpinion = (place: Place, base: string | null, size: DiffSize) => {
  const { threadId } = place
  const workspace = useAtomValue(workspaceAtom)
  const review = useAtomValue(reviewOfAtom(threadId))
  const registry = useContext(RegistryContext)
  const call = useCall()
  if (!AsyncResult.isSuccess(workspace)) return null
  const thread = workspace.value.threads.find(({ id }) => id === threadId)
  if (!thread) return null
  const other = otherAgent(workspace.value, thread.provider)
  const changes = (): Reviewable => {
    const transcript = registry.get(transcriptAtom(thread.id))
    const items = AsyncResult.isSuccess(transcript) ? transcript.value.items : []
    const { cameAfter, title } = thread
    return { title, items, folder: registry.get(folderAtom(place)), cameAfter, base, size }
  }
  const show = (id: ThreadId) => {
    registry.set(openedAtom, id)
    registry.set(revealAtom, undefined)
  }
  const askAnew = ({ account, settings }: NonNullable<typeof other>) =>
    call((client) =>
      Effect.gen(function* () {
        const { projectId, worktree } = thread
        const text = reviewRequest(changes())
        const title = reviewTitle(thread.title)
        const { id } = yield* client('CreateThread', { projectId, path: worktree?.path ?? null, aside: true })
        if (title !== null) yield* client('RenameThread', { threadId: id, title })
        yield* client('ConfigureThread', { threadId: id, accountId: account.id, settings })
        registry.set(reviewedAtom(id), thread.id)
        registry.set(draftsAtom, { id, message: { text, images: [] } })
        show(id)
      }),
    )
  const askAgain = ({ id, queue, state }: Thread) => {
    const of = changes()
    const isFree = () => registry.get(unsentAtom(id)) === null
    show(id)
    if (!isFree() || isActive(state) || queue.length > 0) return
    return call((client) =>
      Effect.gen(function* () {
        const first = Option.getOrUndefined(yield* Stream.runHead(client('WatchThread', { threadId: id })))
        const text = yield* nextReviewRequest(
          of,
          first?._tag === 'Snapshot' ? first.items : [],
          (since) => client('SeeSinceReview', { threadId: id, since }),
          (items) => dismissedIn(items, (item) => registry.get(decisionsAtom(cardOf(id, item)))),
        )
        if (text === null) return
        // The user may have begun to write there meanwhile.
        if (isFree()) registry.set(draftsAtom, { id, message: { text, images: [] } })
      }),
    )
  }
  return {
    anew: other && size.files > 0 ? { name: PROVIDER_NAMES[other.account.provider], ask: () => askAnew(other) } : null,
    again: review && { name: PROVIDER_NAMES[review.provider], ask: () => askAgain(review) },
  }
}
