import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Approval, Item, Place, ProjectId, ThreadId } from '../domain.ts'
import { GitHubError, PullRequest, PullRequestSummary } from '../pullRequest.ts'
import { Rejected } from '../rejected.ts'
import { DiffTotals } from './git.ts'

/** What a chat does or waits for, or how it ended, without its transcript. */
export const Activity = Schema.Struct({
  threadId: ThreadId,
  /** The current step or the last thing said, on one line. Empty when there is nothing to tell. */
  line: Schema.String,
  /** Whether that says what went wrong. */
  failed: Schema.Boolean,
  /** When its turn began, in milliseconds. Null while it is idle. */
  startedAt: Schema.NullOr(Schema.Number),
  /** When anything last happened in it, in milliseconds. */
  at: Schema.NullOr(Schema.Number),
  approvals: Schema.Array(Approval),
  /** The messages with what it asks while it goes on. */
  asking: Schema.Array(Item),
})
export type Activity = typeof Activity.Type

/** The pull request of a branch of a project. */
export const BranchPullRequest = Schema.Struct({
  projectId: ProjectId,
  branch: Schema.String,
  ...PullRequestSummary.fields,
  state: PullRequest.fields.state,
  /** `checking`: GitHub only works it out once somebody asks. */
  conflicts: Schema.Literals(['yes', 'no', 'checking']),
})
export type BranchPullRequest = typeof BranchPullRequest.Type
export const Standing = Schema.Literals(['merged', 'red', 'amber', 'green', 'none'])
export type Standing = typeof Standing.Type
/** How a pull request is, as the icon of its chat shows it: what stands in its way first, then what goes on. */
export const standingOf = ({ checks, conflicts, review, state }: BranchPullRequest): Standing => {
  if (state === 'merged') return 'merged'
  if (state === 'closed') return 'none'
  if (checks === 'failing' || review === 'changesRequested' || conflicts === 'yes') return 'red'
  if (checks === 'running') return 'amber'
  return checks === 'passed' && review !== 'required' && state !== 'draft' ? 'green' : 'none'
}

export const BranchPullRequests = Schema.Struct({
  found: Schema.Array(BranchPullRequest),
  /** Why GitHub didn't answer for some of the repos. */
  problems: Schema.Array(Schema.String),
})
export type BranchPullRequests = typeof BranchPullRequests.Type

/** What the page with all chats shows of each. */
export const OverviewRpc = RpcGroup.make(
  /** First those of all chats that aren't archived, then those that changed. */
  Rpc.make('WatchActivity', { success: Schema.Array(Activity), stream: true }),
  /** All that a folder has and its base hasn't. Null outside a repo. */
  Rpc.make('ReadDiffTotals', { payload: { place: Place }, success: Schema.NullOr(DiffTotals), error: Rejected }),
  /** Asks GitHub once per repo. With very many branches, only for those of the first places. */
  Rpc.make('ReadBranchPullRequests', {
    payload: { places: Schema.Array(Place) },
    success: BranchPullRequests,
    error: Schema.Union([Rejected, GitHubError]),
  }),
)
