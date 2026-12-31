import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place, ProjectId } from '../domain.ts'
import { GitHubError, PullRequestAction, PullRequestAnswer, PullRequestInbox } from '../pullRequest.ts'
import { Rejected } from '../rejected.ts'

const FoundPullRequest = Schema.Struct({
  /** Those of its repo. The first can check it out. */
  projectIds: Schema.NonEmptyArray(ProjectId),
  /** Null when it is in a fork, whose branches have names of their own. */
  branch: Schema.NullOr(Schema.String),
})
export type FoundPullRequest = typeof FoundPullRequest.Type

const error = Schema.Union([Rejected, GitHubError])

/** What `gh` knows. */
export const GitHubRpc = RpcGroup.make(
  /** `number` null asks for the one of the place's branch. */
  Rpc.make('ReadPullRequest', {
    payload: { place: Place, number: Schema.NullOr(Schema.Int) },
    success: PullRequestAnswer,
    error,
  }),
  /** Pushes `branch` first when needed. */
  Rpc.make('CreatePullRequest', {
    payload: {
      place: Place,
      branch: Schema.String,
      base: Schema.String,
      title: Schema.String,
      body: Schema.String,
      draft: Schema.Boolean,
    },
    error,
  }),
  Rpc.make('ChangePullRequest', { payload: { place: Place, number: Schema.Int, action: PullRequestAction }, error }),
  /** Where the log of a failed job says what went wrong. */
  Rpc.make('ReadFailedLog', { payload: { place: Place, jobId: Schema.Int }, success: Schema.String, error }),
  /** By its address. Null when no project is of its repo. */
  Rpc.make('FindPullRequest', {
    payload: { url: Schema.String, repo: Schema.String, number: Schema.Int },
    success: Schema.NullOr(FoundPullRequest),
    error,
  }),
  Rpc.make('ListPullRequests', { payload: { place: Place }, success: PullRequestInbox, error }),
)
