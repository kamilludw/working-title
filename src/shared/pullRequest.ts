import { Schema } from 'effect'
import type { Repository } from './rpc/git.ts'

/** Why GitHub has no answer. */
export class GitHubError extends Schema.TaggedError<GitHubError>()('GitHubError', {
  reason: Schema.Literals(['noGh', 'signedOut', 'noRepo', 'sso', 'offline', 'limited', 'other']),
  message: Schema.String,
  /** Where the user can allow it, for `sso`. */
  link: Schema.NullOr(Schema.String),
}) {}

export const MergeMethod = Schema.Literals(['squash', 'merge', 'rebase'])
export type MergeMethod = typeof MergeMethod.Type

/** All times are in milliseconds, as `Date.now()`. */
const Time = Schema.Number

export const Check = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  state: Schema.Literals(['failing', 'running', 'passed', 'skipped']),
  startedAt: Schema.NullOr(Time),
  completedAt: Schema.NullOr(Time),
  url: Schema.NullOr(Schema.String),
  /** Whether it failed because of what it checked: it wasn't cancelled, and doesn't wait for somebody. */
  isFixable: Schema.Boolean,
  /** Null when something else than GitHub Actions ran it: then there is no log, and no running it again. */
  action: Schema.NullOr(Schema.Struct({ jobId: Schema.Int, runId: Schema.Int })),
  /** How long it usually takes, in milliseconds. Only once it runs for long, and where that is known. */
  usual: Schema.optionalKey(Schema.Number),
})
export type Check = typeof Check.Type
const FIVE_MINUTES = 5 * 60_000
/** Whether it runs for so long that it is worth knowing how long it usually takes. */
export const runsLong = ({ startedAt, state }: Check, now: number) =>
  state === 'running' && startedAt !== null && now - startedAt > FIVE_MINUTES
/** Whether it runs for so long that it may hang. */
export const runsTooLong = (check: Check, now: number): check is Check & { startedAt: number; usual: number } => {
  const { startedAt, usual } = check
  if (!runsLong(check, now) || startedAt === null || usual === undefined) return false
  return now - startedAt > Math.max(2 * usual, usual + FIVE_MINUTES)
}

export const Comment = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  body: Schema.String,
  at: Time,
  /** `team`: people who can change the repo, or are in its organisation. `bot`: a GitHub App, not a person's account. */
  from: Schema.Literals(['user', 'team', 'bot', 'other']),
})
export type Comment = typeof Comment.Type

const Verdict = Schema.Literals(['approved', 'changesRequested', 'commented'])

/** A discussion of a piece of code. */
export const ReviewThread = Schema.Struct({
  id: Schema.String,
  path: Schema.String,
  /** The last line. Null when it is about the whole file. */
  line: Schema.NullOr(Schema.Int),
  /** Null when it is about one line, or starts on the other side of the diff. */
  startLine: Schema.NullOr(Schema.Int),
  /** Whether it is about a line that the pull request removes. */
  removed: Schema.Boolean,
  /** Whether the code has changed since. */
  outdated: Schema.Boolean,
  /** The end of the diff it is about, one line of it per line. */
  code: Schema.String,
  /** The first, and then the newest. */
  comments: Schema.Array(Comment),
  /** How many between those two only GitHub has. */
  leftOut: Schema.Int,
  canReply: Schema.Boolean,
  canResolve: Schema.Boolean,
})
export type ReviewThread = typeof ReviewThread.Type
/** The bots that began one of these discussions, by name. */
export const botsIn = (threads: ReadonlyArray<ReviewThread>) =>
  [...new Set(threads.flatMap(({ comments: [first] }) => (first?.from === 'bot' ? [first.author] : [])))].sort()
/** `12` or `10-12`. Null for a whole file. */
export const linesOf = ({ line, startLine }: Pick<ReviewThread, 'line' | 'startLine'>) =>
  line === null ? null : startLine === null ? `${line}` : `${startLine}-${line}`

export const PullRequest = Schema.Struct({
  number: Schema.Int,
  url: Schema.String,
  title: Schema.String,
  body: Schema.String,
  state: Schema.Literals(['draft', 'open', 'merged', 'closed']),
  author: Schema.String,
  /** Whether the user opened it. GitHub doesn't let them approve it then. */
  isMine: Schema.Boolean,
  base: Schema.String,
  head: Schema.String,
  headSha: Schema.String,
  /** Whether its branch is the one in the place it was asked for. */
  isHere: Schema.Boolean,
  /** Whether that branch has `headSha`, or had it before it was amended or rebased there. Null when there is no telling. */
  hasLatest: Schema.NullOr(Schema.Boolean),
  /** `unstable` can be merged, but not all checks have passed. */
  mergeability: Schema.Literals(['ready', 'unstable', 'checking', 'conflicts', 'behind', 'blocked', 'queued']),
  /** Those the user may merge it with, the repo's usual one first. */
  methods: Schema.Array(MergeMethod),
  autoMerge: Schema.Literals(['unavailable', 'possible', 'on']),
  /** Whether the user may change it. */
  canUpdate: Schema.Boolean,
  review: Schema.NullOr(Schema.Literals(['approved', 'changesRequested', 'required'])),
  reviewers: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      state: Schema.Literals(['requested', ...Verdict.literals]),
      /** Whether it is a person other than the user whose last word was no approval. */
      canAskAgain: Schema.Boolean,
    }),
  ),
  labels: Schema.Array(Schema.String),
  checks: Schema.Array(Check),
  /** The open ones. */
  threads: Schema.Array(ReviewThread),
  /** The others. The user may still be answering in one. */
  resolved: Schema.Array(ReviewThread),
  /** Oldest first. A review with a text is one too, with its verdict. */
  comments: Schema.Array(Schema.Struct({ ...Comment.fields, verdict: Schema.NullOr(Verdict) })),
  /** How many older comments GitHub has. */
  olderComments: Schema.Int,
  /** Whether `threads` has every open one, and `comments` every review. */
  isComplete: Schema.Boolean,
})
export type PullRequest = typeof PullRequest.Type

/** What the folder of an open pull request's branch has that GitHub hasn't. Null when that is nothing, as far as is known. */
export const notInIt = ({ groups, unpushed, upstream }: Pick<Repository, 'groups' | 'unpushed' | 'upstream'>) => {
  // Git refuses to push an amended or rebased branch, but its commits are missing there just the same.
  const commits = unpushed ?? upstream?.ahead
  // One that is staged and changed again is in both.
  const files = new Set(groups.flatMap(({ files }) => files.map(({ path }) => path))).size
  const parts = [
    ...(commits ? [`${commits.toLocaleString('en')} unpushed ${commits === 1 ? 'commit' : 'commits'}`] : []),
    ...(files > 0 ? [`${files.toLocaleString('en')} uncommitted ${files === 1 ? 'file' : 'files'}`] : []),
  ]
  return parts.length === 0 ? null : `Not in it: ${parts.join(', ')}`
}

/** By their paths. */
export const LostTests = Schema.Struct({
  deleted: Schema.Array(Schema.String),
  /** Each new line that skips one. */
  skipped: Schema.Array(Schema.Struct({ path: Schema.String, line: Schema.Int })),
})
export type LostTests = typeof LostTests.Type

/** What a new pull request could be. */
export const Proposal = Schema.Struct({
  branch: Schema.String,
  title: Schema.String,
  body: Schema.String,
  base: Schema.String,
  /** The branches it could go to. */
  bases: Schema.Array(Schema.String),
  /** Whether the branch has commits that `base` lacks. */
  hasCommits: Schema.Boolean,
  /** Files with changes that no commit has. */
  uncommitted: Schema.Int,
  /** Whether GitHub has the branch as it is here. */
  pushed: Schema.Boolean,
  /** What the branch takes away from the tests of `base`. */
  lostTests: LostTests,
})
export type Proposal = typeof Proposal.Type

export const PullRequestAnswer = Schema.Union([
  /** `branch`: the local one that the folder was on, also while that is rebased. Null when there was none. */
  Schema.TaggedStruct('Found', { pullRequest: PullRequest, branch: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('None', { proposal: Proposal }),
  /** The branch can't have one: it is the repo's main branch, or there is none (null). */
  Schema.TaggedStruct('NoBranch', { branch: Schema.NullOr(Schema.String) }),
  /** It has none, and can't get one before the rebase is over. */
  Schema.TaggedStruct('Rebasing', { branch: Schema.String }),
])
export type PullRequestAnswer = typeof PullRequestAnswer.Type
/** The local branch that the folder was on when GitHub was asked. */
export const branchThen = (answer: PullRequestAnswer) =>
  answer._tag === 'None' ? answer.proposal.branch : answer.branch

/** What the user says about lines of a changed file. */
export const LineComment = Schema.Struct({
  /** Relative to the top folder of the repo. */
  path: Schema.String,
  /** Whether it is about lines that the pull request removes: the rest is of the file as it was before, then. */
  removed: Schema.Boolean,
  /** The first line, counted from 1. */
  line: Schema.Int,
  quote: Schema.String,
  /** Git's name for the whole file that has them there. Null when that isn't known. */
  file: Schema.NullOr(Schema.String),
  text: Schema.String,
})
export type LineComment = typeof LineComment.Type

export const PullRequestAction = Schema.Union([
  Schema.TaggedStruct('SetDraft', { draft: Schema.Boolean }),
  /**
   * `base` and `headSha`: what the user saw. With newer commits it isn't merged, nor into another branch. `auto`: once
   * GitHub allows it.
   */
  Schema.TaggedStruct('Merge', {
    method: MergeMethod,
    base: Schema.String,
    headSha: Schema.String,
    auto: Schema.Boolean,
  }),
  Schema.TaggedStruct('CancelAutoMerge', {}),
  /** `lastComment`: the last one that the user saw there. */
  Schema.TaggedStruct('Reply', {
    reviewThread: Schema.String,
    lastComment: Schema.NullOr(Schema.String),
    body: Schema.String,
  }),
  /** Not when somebody else said something after `lastComment`. */
  Schema.TaggedStruct('Resolve', { reviewThread: Schema.String, lastComment: Schema.NullOr(Schema.String) }),
  /**
   * Of the commit `headSha`, which the user saw. With newer ones nothing is sent, nor when one of the `comments` could
   * end up at other lines. Only an approval can go without words.
   */
  Schema.TaggedStruct('Review', {
    verdict: Schema.Literals(['approve', 'requestChanges', 'comment']),
    body: Schema.String,
    headSha: Schema.String,
    comments: Schema.Array(LineComment),
  }),
  /** Requests another review of somebody who gave one. */
  Schema.TaggedStruct('AskAgain', { reviewer: Schema.String }),
  /** The failed jobs of these runs. */
  Schema.TaggedStruct('RunAgain', { runs: Schema.Array(Schema.Int) }),
])
export type PullRequestAction = typeof PullRequestAction.Type

export const PullRequestSummary = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  author: Schema.String,
  draft: Schema.Boolean,
  checks: Schema.NullOr(Schema.Literals(['failing', 'running', 'passed'])),
  review: PullRequest.fields.review,
})
export type PullRequestSummary = typeof PullRequestSummary.Type

/** The open pull requests of a repo that concern the user. Each is in one list only, the first that fits. */
export const PullRequestInbox = Schema.Struct({
  toReview: Schema.Array(PullRequestSummary),
  mine: Schema.Array(PullRequestSummary),
  assigned: Schema.Array(PullRequestSummary),
  /** Whether GitHub has more of them than it gives at once. */
  isCut: Schema.Boolean,
})
export type PullRequestInbox = typeof PullRequestInbox.Type
