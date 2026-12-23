import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { Place } from '../domain.ts'
import { GitHubError, PullRequestAction, PullRequestAnswer, PullRequestInbox } from '../pullRequest.ts'
import { Rejected } from '../rejected.ts'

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
  Rpc.make('ListPullRequests', { payload: { place: Place }, success: PullRequestInbox, error }),
)
