import { Effect } from 'effect'
import { askedFor, askToReviewAgain, askToReviewChanges, lastReviewIn } from './asks.ts'
import {
  type Item,
  type ItemId,
  NEW_REVIEW,
  NEW_THREAD,
  ownerOf,
  type ProjectId,
  type Provider,
  UNSET,
  type Workspace,
  withoutExtras,
} from './domain.ts'
import type { Finding } from './findings.ts'
import type { DiffSize, ReviewStart, SinceReview } from './rpc/git.ts'
import { seenRuns } from './seenRuns.ts'

/** The other of the two agents, as it was used last. Null without one. A local model is no match for either. */
export const otherAgent = ({ accounts, threads }: Workspace, provider: Provider | undefined) => {
  const others = accounts.flatMap((account) =>
    account.provider === 'local' || account.provider === provider ? [] : [{ ...account, provider: account.provider }],
  )
  const latest = threads.find(({ account }) => others.some(({ id }) => id === account))
  const account = others.find(({ id }) => id === latest?.account) ?? others[0]
  return account ? { account, settings: withoutExtras(latest?.settings ?? UNSET) } : null
}

/** Whether an agent sees a project's code anyway: the user has a chat with it, other than a review that an agent asked for. */
export const isUsedIn = (
  { accounts, threads }: Pick<Workspace, 'accounts' | 'threads'>,
  projectId: ProjectId,
  provider: Provider,
) =>
  threads.some(
    (thread) =>
      thread.projectId === projectId &&
      thread.reviewOf == null &&
      [thread.providerThreadOf, ...Object.keys(thread.away)].some(
        (id) => id !== null && accounts.some((it) => it.provider === provider && it.id === ownerOf(id as typeof it.id)),
      ),
  )

/** The changes of a chat, for the other agent to look at. */
export interface Reviewable {
  readonly title: string
  readonly items: ReadonlyArray<Item>
  /** Where its agent works, and since when: as `Thread.cameAfter`. */
  readonly folder: string
  readonly cameAfter: ItemId | null
  /** What a whole branch is compared with. Null for what isn't committed. */
  readonly base: string | null
  readonly size: DiffSize
}

// The request always begins the same, so an agent could only give every review one name.
const nameOf = (title: string) => ([NEW_THREAD, NEW_REVIEW].includes(title) ? null : title)
/** Null for a chat without a name: then the review gets one as any other chat does. */
export const reviewTitle = (title: string) => {
  const name = nameOf(title)
  return name === null ? null : `Review: ${name.replace(/^Review: /, '')}`
}

export const reviewRequest = ({ base, cameAfter, folder, items, size, title }: Reviewable) =>
  askToReviewChanges(base, size, nameOf(title), askedFor(items), seenRuns(items, folder, cameAfter))

/**
 * What the agent that looked before, in a chat with these items, is asked now: only about what is new since, where `see`
 * can tell. Null when there is nothing to look at.
 */
export const nextReviewRequest = <E>(
  of: Reviewable,
  review: ReadonlyArray<Item>,
  see: (since: ReviewStart) => Effect.Effect<SinceReview, E>,
  dismissedIn: (items: ReadonlyArray<Item>) => ReadonlyArray<Finding> = () => [],
) =>
  Effect.gen(function* () {
    const last = lastReviewIn(review)
    const since = last && (yield* see(last.start))
    if (since?._tag === 'Same') return null
    if (last && since?._tag === 'New')
      return askToReviewAgain(
        since,
        askedFor(of.items, since.at ?? last.at),
        dismissedIn(last.later),
        seenRuns(of.items, of.folder, of.cameAfter),
      )
    return of.size.files === 0 ? null : reviewRequest(of)
  })

/** The tool with which an agent has the other one look, as a chat has it. */
export const REVIEW_TOOL = 'review_changes'
/** Its line says more than the call, unless that failed. */
export const isReviewCall = ({ content, status }: Item) =>
  content._tag === 'Tool' && content.name === `hearthside · ${REVIEW_TOOL}` && status !== 'failed'
