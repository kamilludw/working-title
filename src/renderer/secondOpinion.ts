import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext } from 'react'
import { askedFor, askToReviewAgain, askToReviewChanges, lastReviewIn } from '../shared/asks.ts'
import {
  type Item,
  type ItemId,
  isActive,
  NEW_REVIEW,
  NEW_THREAD,
  type Place,
  PROVIDER_NAMES,
  type Provider,
  type Thread,
  type ThreadId,
  UNSET,
  type Workspace,
  withoutExtras,
} from '../shared/domain.ts'
import { findingsIn } from '../shared/findings.ts'
import type { DiffSize } from '../shared/rpc/git.ts'
import { transcriptAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { type Decisions, stateOf } from './reviewFindings.ts'
import { cardOf, decisionsAtom, reviewedAtom } from './tour.ts'
import { draftsAtom, openedAtom, revealAtom, unsentAtom } from './ui.ts'

/** The other of the two agents, as it was used last. Null without one. A local model is no match for either. */
export const otherAgent = ({ accounts, threads }: Workspace, provider: Provider | undefined) => {
  const others = accounts.filter((account) => account.provider !== 'local' && account.provider !== provider)
  const latest = threads.find(({ account }) => others.some(({ id }) => id === account))
  const account = others.find(({ id }) => id === latest?.account) ?? others[0]
  return account ? { account, settings: withoutExtras(latest?.settings ?? UNSET) } : null
}

/** The chat with the newest review of a chat, in the same folder. Null until something was asked there. */
const reviewOfAtom = Atom.family((id: ThreadId | null) =>
  Atom.make((get) => {
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] as ReadonlyArray<Thread> }))
    const chat = threads.find((thread) => thread.id === id)
    if (!chat) return null
    const isBeside = ({ archived, projectId, providerThreadOf, worktree }: Thread) =>
      !archived && providerThreadOf !== null && projectId === chat.projectId && worktree?.path === chat.worktree?.path
    return threads.find((thread) => isBeside(thread) && get(reviewedAtom(thread.id)) === id) ?? null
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
export const useSecondOpinion = ({ threadId }: Place, base: string | null, size: DiffSize) => {
  const workspace = useAtomValue(workspaceAtom)
  const review = useAtomValue(reviewOfAtom(threadId))
  const registry = useContext(RegistryContext)
  const call = useCall()
  if (!AsyncResult.isSuccess(workspace)) return null
  const thread = workspace.value.threads.find(({ id }) => id === threadId)
  if (!thread) return null
  const other = otherAgent(workspace.value, thread.provider)
  // Its request always begins the same, so an agent could only give every review one name.
  const name = [NEW_THREAD, NEW_REVIEW].includes(thread.title) ? null : thread.title
  const itemsHere = () => {
    const transcript = registry.get(transcriptAtom(thread.id))
    return AsyncResult.isSuccess(transcript) ? transcript.value.items : []
  }
  const show = (id: ThreadId) => {
    registry.set(openedAtom, id)
    registry.set(revealAtom, undefined)
  }
  const askAnew = ({ account, settings }: NonNullable<typeof other>) =>
    call((client) =>
      Effect.gen(function* () {
        const { projectId, worktree } = thread
        const text = askToReviewChanges(base, size, name, askedFor(itemsHere()))
        const { id } = yield* client('CreateThread', { projectId, path: worktree?.path ?? null, aside: true })
        if (name !== null)
          yield* client('RenameThread', { threadId: id, title: `Review: ${name.replace(/^Review: /, '')}` })
        yield* client('ConfigureThread', { threadId: id, accountId: account.id, settings })
        registry.set(reviewedAtom(id), thread.id)
        registry.set(draftsAtom, { id, message: { text, images: [] } })
        show(id)
      }),
    )
  const askAgain = ({ id, queue, state }: Thread) => {
    const items = itemsHere()
    const isFree = () => registry.get(unsentAtom(id)) === null
    show(id)
    if (!isFree() || isActive(state) || queue.length > 0) return
    return call((client) =>
      Effect.gen(function* () {
        const first = Option.getOrUndefined(yield* Stream.runHead(client('WatchThread', { threadId: id })))
        const last = lastReviewIn(first?._tag === 'Snapshot' ? first.items : [])
        const since = last && (yield* client('SeeSinceReview', { threadId: id, since: last.start }))
        if (since?._tag === 'Same' || (since?._tag !== 'New' && size.files === 0)) return
        const text =
          last && since?._tag === 'New'
            ? askToReviewAgain(
                since,
                askedFor(items, since.at ?? last.at),
                dismissedIn(last.later, (item) => registry.get(decisionsAtom(cardOf(id, item)))),
              )
            : askToReviewChanges(base, size, name, askedFor(items))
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
