import { Schema } from 'effect'
import type {
  Check,
  Comment,
  MergeMethod,
  PullRequest,
  PullRequestInbox,
  PullRequestSummary,
  ReviewThread,
} from '../../shared/pullRequest.ts'
import type { BranchPullRequest } from '../../shared/rpc/overview.ts'
import type { Span } from '../../shared/rpc/report.ts'
import { ticketIn } from '../../shared/ticket.ts'
import type { Tip } from './branch.ts'

const CONTEXTS = `totalCount pageInfo { hasNextPage endCursor } nodes {
  __typename
  ... on CheckRun {
    databaseId name status conclusion startedAt completedAt detailsUrl
    checkSuite { app { slug } workflowRun { databaseId event workflow { name } } }
  }
  ... on StatusContext { context state targetUrl createdAt }
}`

const COMMENT = 'id author { __typename login } authorAssociation viewerDidAuthor body'
const EARLIER = 'pageInfo { hasPreviousPage startCursor }'
const REVIEWS = `${EARLIER} nodes { ${COMMENT} state submittedAt }`
const THREADS = `${EARLIER} nodes {
  id isResolved isOutdated path line originalLine startLine originalStartLine diffSide startDiffSide viewerCanReply viewerCanResolve
  opening: comments(first: 1) { nodes { ${COMMENT} createdAt diffHunk } }
  comments(last: 30) { totalCount nodes { ${COMMENT} createdAt } }
}`

const PULL_REQUEST = `fragment All on PullRequest {
  id number url title body state isDraft author { login }
  baseRefName headRefName headRefOid headRepository { nameWithOwner } additions deletions changedFiles
  mergeable mergeStateStatus isInMergeQueue viewerDidAuthor viewerCanUpdate viewerCanEnableAutoMerge autoMergeRequest { mergeMethod }
  reviewDecision
  reviewRequests(first: 20) { nodes { requestedReviewer {
    ... on User { login } ... on Bot { login } ... on Mannequin { login } ... on Team { name }
  } } }
  latestOpinionatedReviews(first: 20) { nodes { author { __typename login } viewerDidAuthor state } }
  reviews(last: 100) { ${REVIEWS} }
  labels(first: 20) { nodes { name } }
  comments(last: 50) { totalCount nodes { ${COMMENT} createdAt isMinimized } }
  reviewThreads(last: 100) { ${THREADS} }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } } } }
}`

/** Without an order GitHub gives the oldest. */
export const MERGED = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 5, states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }) { nodes {
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { ${CONTEXTS} } } } } }
    } }
  }
}`

const REPO = `defaultBranchRef { name } pullRequestTemplates { body } viewerPermission
  mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed viewerDefaultMergeMethod`

export const BY_NUMBER = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { ${REPO} pullRequest(number: $number) { ...All } }
}
${PULL_REQUEST}`

/** Another fork can have a branch of the same name, so this asks for a few. */
export const BY_BRANCH = `query($owner: String!, $name: String!, $branch: String!, $base: String!) {
  repository(owner: $owner, name: $name) { ${REPO} base: ref(qualifiedName: $base) { name }
    pullRequests(headRefName: $branch, first: 5, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...All } }
  }
}
${PULL_REQUEST}`

export const MORE_CHECKS = `query($id: ID!, $after: String!) {
  node(id: $id) { ... on PullRequest {
    commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { ${CONTEXTS} } } } } }
  } }
}`

export const MORE_THREADS = `query($id: ID!, $before: String!) {
  node(id: $id) { ... on PullRequest { reviewThreads(last: 100, before: $before) { ${THREADS} } } }
}`
export const MORE_REVIEWS = `query($id: ID!, $before: String!) {
  node(id: $id) { ... on PullRequest { reviews(last: 100, before: $before) { ${REVIEWS} } } }
}`

const SUMMARY = `nodes { ... on PullRequest {
  number title isDraft author { login } reviewDecision
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
} }`

const WORK = 'issueCount nodes { ... on PullRequest { number title url headRefName } }'

export const INBOX = `query($toReview: String!, $mine: String!, $assigned: String!) {
  toReview: search(type: ISSUE, first: 50, query: $toReview) { issueCount ${SUMMARY} }
  mine: search(type: ISSUE, first: 50, query: $mine) { issueCount ${SUMMARY} }
  assigned: search(type: ISSUE, first: 50, query: $assigned) { issueCount ${SUMMARY} }
}`

export const WORKED_ON = `query($opened: String!, $merged: String!, $reviewed: String!) {
  viewer { login }
  opened: search(type: ISSUE, first: 50, query: $opened) { ${WORK} }
  merged: search(type: ISSUE, first: 50, query: $merged) { ${WORK} }
  reviewed: search(type: ISSUE, first: 100, query: $reviewed) { issueCount nodes { ... on PullRequest {
    number title url headRefName reviews(last: 100) { nodes { author { login } submittedAt } }
  } } }
}`

/** The pull requests of many branches at once, and those with a number. */
export const byBranches = (branches: ReadonlyArray<string>, numbers: ReadonlyArray<number>) => {
  const declared = [...branches.map((_, at) => `$b${at}: String!`), ...numbers.map((_, at) => `$n${at}: Int!`)]
  const asked = [
    ...branches.map(
      (_, at) =>
        `b${at}: pullRequests(headRefName: $b${at}, first: 5, orderBy: { field: CREATED_AT, direction: DESC }) { nodes { ...Brief } }`,
    ),
    ...numbers.map((_, at) => `n${at}: pullRequest(number: $n${at}) { ...Brief }`),
  ]
  return {
    query: `query($owner: String!, $name: String!, ${declared.join(', ')}) {
  repository(owner: $owner, name: $name) { ${asked.join('\n')} }
}
fragment Brief on PullRequest {
  number title state isDraft author { login } reviewDecision headRefName headRefOid headRepository { nameWithOwner } mergeable
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`,
    variables: Object.fromEntries([
      ...branches.map((branch, at) => [`b${at}`, branch]),
      ...numbers.map((number, at) => [`n${at}`, number]),
    ]) as Readonly<Record<string, unknown>>,
  }
}

export const COMMITS = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    commits(last: 100) { nodes { commit { oid authoredDate message } } }
  } }
}`
export const REPLY = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) { comment { id } }
}`
export const NEWEST_COMMENTS = `query($thread: ID!) {
  node(id: $thread) { ... on PullRequestReviewThread { comments(last: 30) { nodes { id body viewerDidAuthor } } } }
}`
export const RESOLVE = `mutation($thread: ID!) {
  resolveReviewThread(input: { threadId: $thread }) { thread { id } }
}`
export const NEWEST = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) {
    id baseRefName headRefOid
    reviews(last: 30) { nodes { id body state viewerDidAuthor comments(first: 1) { nodes { replyTo { id } } } } }
  } }
}`
export const REVIEW_COMMIT = `mutation($id: ID!, $commit: GitObjectID!, $event: PullRequestReviewEvent!, $body: String!, $threads: [DraftPullRequestReviewThread]) {
  addPullRequestReview(input: { pullRequestId: $id, commitOID: $commit, event: $event, body: $body, threads: $threads }) {
    pullRequestReview { id }
  }
}`
export const EVENT = { approve: 'APPROVE', requestChanges: 'REQUEST_CHANGES', comment: 'COMMENT' } as const
const STATE = { approve: 'APPROVED', requestChanges: 'CHANGES_REQUESTED', comment: 'COMMENTED' } as const
export const Replied = Schema.Struct({ addPullRequestReviewThreadReply: Schema.Struct({}) })
export const Resolved = Schema.Struct({ resolveReviewThread: Schema.Struct({}) })
export const Reviewed = Schema.Struct({ addPullRequestReview: Schema.Struct({}) })

const { Array: List, Boolean: Flag, Int, NullOr, String: Text, Struct } = Schema

/** GitHub leaves out what the user may not see. */
const nodes = <A>(node: Schema.Decoder<A>) => Struct({ nodes: List(NullOr(node)) })
/** The last of many. */
const lastOf = <A>(node: Schema.Decoder<A>) =>
  Struct({ ...nodes(node).fields, pageInfo: Struct({ hasPreviousPage: Flag, startCursor: NullOr(Text) }) })
export interface Last<A> {
  readonly nodes: ReadonlyArray<A | null>
  readonly pageInfo: { readonly hasPreviousPage: boolean; readonly startCursor: string | null }
}
/** Null for an account that was deleted. */
const Author = NullOr(Struct({ login: Text }))
/** Who wrote a comment. Whoever it isn't known of is a stranger. */
const Written = Struct({
  id: Text,
  body: Text,
  author: NullOr(Struct({ login: Text, __typename: Schema.optional(Text) })),
  authorAssociation: Schema.optional(Text),
  viewerDidAuthor: Schema.optional(Flag),
})

const CheckRun = Struct({
  __typename: Schema.Literal('CheckRun'),
  databaseId: Int,
  name: Text,
  status: Text,
  conclusion: NullOr(Text),
  startedAt: NullOr(Text),
  completedAt: NullOr(Text),
  detailsUrl: NullOr(Text),
  checkSuite: NullOr(
    Struct({
      app: NullOr(Struct({ slug: Text })),
      workflowRun: NullOr(Struct({ databaseId: Int, event: Text, workflow: Struct({ name: Text }) })),
    }),
  ),
})
const StatusContext = Struct({
  __typename: Schema.Literal('StatusContext'),
  context: Text,
  state: Text,
  targetUrl: NullOr(Text),
  createdAt: Text,
})
const RawCheck = Schema.Union([CheckRun, StatusContext])
export type RawCheck = typeof RawCheck.Type

const Commits = nodes(
  Struct({
    commit: Struct({
      statusCheckRollup: NullOr(
        Struct({
          contexts: Struct({
            pageInfo: Struct({ hasNextPage: Flag, endCursor: NullOr(Text) }),
            nodes: List(NullOr(RawCheck)),
          }),
        }),
      ),
    }),
  }),
)

const RawReviews = lastOf(Struct({ ...Written.fields, state: Text, submittedAt: NullOr(Text) }))
const RawThreads = lastOf(
  Struct({
    id: Text,
    isResolved: Flag,
    isOutdated: Flag,
    path: Text,
    line: NullOr(Int),
    originalLine: NullOr(Int),
    startLine: NullOr(Int),
    originalStartLine: NullOr(Int),
    diffSide: Text,
    startDiffSide: NullOr(Text),
    viewerCanReply: Flag,
    viewerCanResolve: Flag,
    opening: nodes(Struct({ ...Written.fields, createdAt: Text, diffHunk: Text })),
    comments: Struct({ totalCount: Int, nodes: List(NullOr(Struct({ ...Written.fields, createdAt: Text }))) }),
  }),
)

const RawPullRequest = Struct({
  id: Text,
  number: Int,
  url: Text,
  title: Text,
  body: Text,
  state: Schema.Literals(['OPEN', 'MERGED', 'CLOSED']),
  isDraft: Flag,
  author: Author,
  baseRefName: Text,
  headRefName: Text,
  headRefOid: Text,
  headRepository: NullOr(Struct({ nameWithOwner: Text })),
  additions: Int,
  deletions: Int,
  changedFiles: Int,
  mergeable: Text,
  mergeStateStatus: Text,
  isInMergeQueue: Flag,
  viewerDidAuthor: Flag,
  viewerCanUpdate: Flag,
  viewerCanEnableAutoMerge: Flag,
  autoMergeRequest: NullOr(Struct({})),
  reviewDecision: NullOr(Text),
  reviewRequests: NullOr(
    nodes(
      Struct({
        requestedReviewer: NullOr(Struct({ login: Schema.optional(Text), name: Schema.optional(Text) })),
      }),
    ),
  ),
  latestOpinionatedReviews: NullOr(
    nodes(Struct({ author: Written.fields.author, viewerDidAuthor: Written.fields.viewerDidAuthor, state: Text })),
  ),
  reviews: NullOr(RawReviews),
  labels: NullOr(nodes(Struct({ name: Text }))),
  comments: Struct({
    totalCount: Int,
    nodes: List(NullOr(Struct({ ...Written.fields, createdAt: Text, isMinimized: Flag }))),
  }),
  reviewThreads: RawThreads,
  commits: Commits,
})
export type RawPullRequest = typeof RawPullRequest.Type

const RawRepo = Struct({
  /** Null while the repo is empty. */
  defaultBranchRef: NullOr(Struct({ name: Text })),
  pullRequestTemplates: NullOr(List(Struct({ body: NullOr(Text) }))),
  viewerPermission: NullOr(Text),
  mergeCommitAllowed: Flag,
  squashMergeAllowed: Flag,
  rebaseMergeAllowed: Flag,
  viewerDefaultMergeMethod: Text,
})
export type RawRepo = typeof RawRepo.Type

export const ByNumber = Struct({ repository: Struct({ ...RawRepo.fields, pullRequest: NullOr(RawPullRequest) }) })
export const ByBranch = Struct({
  repository: Struct({
    ...RawRepo.fields,
    /** Null once it is gone there. */
    base: NullOr(Struct({ name: Text })),
    pullRequests: nodes(RawPullRequest),
  }),
})
const NewestReviews = NullOr(
  nodes(
    Struct({
      id: Text,
      body: Text,
      state: Text,
      viewerDidAuthor: Flag,
      comments: nodes(Struct({ replyTo: NullOr(Struct({ id: Text })) })),
    }),
  ),
)
export const Newest = Struct({
  repository: Struct({
    pullRequest: Struct({
      id: Text,
      baseRefName: Text,
      headRefOid: Text,
      reviews: NewestReviews,
    }),
  }),
})
export const CommitsOf = Struct({
  repository: Struct({
    pullRequest: Struct({
      commits: nodes(Struct({ commit: Struct({ oid: Text, authoredDate: Text, message: Text }) })),
    }),
  }),
})
export const NewestComments = Struct({
  node: Struct({ comments: nodes(Struct({ id: Text, body: Text, viewerDidAuthor: Schema.optional(Flag) })) }),
})
export const MoreThreads = Struct({ node: Struct({ reviewThreads: RawThreads }) })
export const MoreReviews = Struct({ node: Struct({ reviews: RawReviews }) })
export const MoreChecks = Struct({ node: Struct({ commits: Commits }) })

export const Merged = Struct({ repository: Struct({ pullRequests: nodes(Struct({ commits: Commits })) }) })

const RawSummary = Struct({
  number: Int,
  title: Text,
  isDraft: Flag,
  author: Author,
  reviewDecision: NullOr(Text),
  commits: nodes(Struct({ commit: Struct({ statusCheckRollup: NullOr(Struct({ state: Text })) }) })),
})
/** A search gives only so many of all that it counts. */
const counted = <A>(one: Schema.Decoder<A>) => Struct({ issueCount: Int, ...nodes(one).fields })
const hasMore = ({ issueCount, nodes }: { readonly issueCount: number; readonly nodes: ReadonlyArray<unknown> }) =>
  issueCount > nodes.length
export const Inbox = Struct({
  toReview: counted(RawSummary),
  mine: counted(RawSummary),
  assigned: counted(RawSummary),
})

const RawWork = Struct({ number: Int, title: Text, url: Text, headRefName: Text })
export const WorkedOn = Struct({
  viewer: Struct({ login: Text }),
  opened: counted(RawWork),
  merged: counted(RawWork),
  reviewed: counted(
    Struct({ ...RawWork.fields, reviews: nodes(Struct({ author: Author, submittedAt: NullOr(Text) })) }),
  ),
})

const RawBrief = Struct({
  ...RawSummary.fields,
  state: RawPullRequest.fields.state,
  headRefName: Text,
  headRefOid: Text,
  headRepository: RawPullRequest.fields.headRepository,
  mergeable: RawPullRequest.fields.mergeable,
})
export type RawBrief = typeof RawBrief.Type
export const ByBranches = Struct({
  repository: Schema.Record(Text, NullOr(Schema.Union([nodes(RawBrief), RawBrief]))),
})
export const briefsIn = ({ repository }: typeof ByBranches.Type): ReadonlyArray<RawBrief> =>
  Object.values(repository).flatMap((found) => (found === null ? [] : 'nodes' in found ? present(found) : [found]))

const present = <A>(list: { readonly nodes: ReadonlyArray<A | null> } | null) =>
  (list?.nodes ?? []).filter((node) => node !== null)
const plain = (text: string) => text.replaceAll('\r\n', '\n').trim()
/** Whether GitHub made one text of the other. */
export const isSame = (a: string, b: string) => plain(a) === plain(b)
/** Whether a pull request has a commit, or what GitHub made of it with “Update with rebase”. */
export const hasCommit = ({ repository }: typeof CommitsOf.Type, tip: Tip) =>
  present(repository.pullRequest.commits).some(
    ({ commit: { authoredDate, message, oid } }) =>
      oid === tip.oid || (Date.parse(authoredDate) === tip.authoredAt && isSame(message, tip.message)),
  )
/** What came after `lastComment`, or all when that is no longer among the newest. */
export const commentsAfter = (lastComment: string | null, { node }: typeof NewestComments.Type) => {
  const comments = present(node.comments)
  return comments.slice(comments.findIndex(({ id }) => id === lastComment) + 1)
}
/** Whether the user's review came between two answers. GitHub also makes one, without words, of every reply. */
export const hasNewReview = (
  before: typeof NewestReviews.Type,
  now: typeof NewestReviews.Type,
  sent: { readonly verdict: keyof typeof STATE; readonly body: string },
) => {
  const known = new Set(present(before).map(({ id }) => id))
  return present(now).some(
    ({ body, comments, id, state, viewerDidAuthor }) =>
      viewerDidAuthor &&
      !known.has(id) &&
      state === STATE[sent.verdict] &&
      isSame(body, sent.body) &&
      present(comments).every(({ replyTo }) => replyTo === null),
  )
}
const nameOf = (author: typeof Author.Type) => author?.login ?? 'ghost'
const TEAM = ['OWNER', 'MEMBER', 'COLLABORATOR']
/** By the kind of account: anybody can have a name like a bot's. */
const writerOf = ({ author, authorAssociation, viewerDidAuthor }: typeof Written.Type): Comment['from'] => {
  if (viewerDidAuthor) return 'user'
  if (author?.__typename === 'Bot') return 'bot'
  return author?.__typename === 'User' && TEAM.includes(authorAssociation ?? '') ? 'team' : 'other'
}
const commentOf = (raw: typeof Written.Type, at: string): Comment => ({
  id: raw.id,
  author: nameOf(raw.author),
  body: raw.body,
  at: Date.parse(at),
  from: writerOf(raw),
})
/** Links are opened in the user's browser. */
const webLink = (url: string | null) => (url !== null && /^https?:\/\//.test(url) ? url : null)

const PASSED = ['SUCCESS']
const SKIPPED = ['SKIPPED', 'NEUTRAL']
const BROKEN = ['ERROR', 'FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE']
const FAILED = [...BROKEN, 'CANCELLED', 'ACTION_REQUIRED']
const checkState = (outcome: string | null): Check['state'] => {
  if (outcome === null) return 'running'
  if (PASSED.includes(outcome)) return 'passed'
  if (SKIPPED.includes(outcome)) return 'skipped'
  return FAILED.includes(outcome) ? 'failing' : 'running'
}

/** What GitHub lists of the newest commit, and where it goes on. */
export const checksIn = (commits: typeof Commits.Type) => {
  const contexts = present(commits)[0]?.commit.statusCheckRollup?.contexts
  return {
    checks: present(contexts ?? null),
    next: contexts?.pageInfo.hasNextPage ? contexts.pageInfo.endCursor : null,
  }
}

const toCheck = (raw: RawCheck): Check => {
  if (raw.__typename === 'StatusContext')
    return {
      id: raw.context,
      name: raw.context,
      state: checkState(raw.state),
      startedAt: Date.parse(raw.createdAt),
      completedAt: null,
      url: webLink(raw.targetUrl),
      isFixable: BROKEN.includes(raw.state),
      action: null,
    }
  const run = raw.checkSuite?.workflowRun
  const isDone = raw.status === 'COMPLETED'
  return {
    id: `${raw.databaseId}`,
    name: run ? `${run.workflow.name} / ${raw.name}` : raw.name,
    state: isDone ? checkState(raw.conclusion) : 'running',
    startedAt: raw.startedAt === null ? null : Date.parse(raw.startedAt),
    completedAt: raw.completedAt === null || !isDone ? null : Date.parse(raw.completedAt),
    url: webLink(raw.detailsUrl),
    isFixable: isDone && BROKEN.includes(raw.conclusion ?? ''),
    action:
      run && raw.checkSuite?.app?.slug === 'github-actions' ? { jobId: raw.databaseId, runId: run.databaseId } : null,
  }
}

/** The newest of each, by event and name. GitHub also lists those that were run again since. */
const newestOf = (raw: ReadonlyArray<RawCheck>): ReadonlyMap<string, Check> => {
  const newest = new Map<string, Check>()
  // One that waits for its turn has no start yet.
  const start = ({ startedAt }: Check) => startedAt ?? Number.POSITIVE_INFINITY
  for (const one of raw) {
    const check = toCheck(one)
    // The same workflow can run for a push and for the pull request.
    const event = one.__typename === 'CheckRun' ? one.checkSuite?.workflowRun?.event : null
    const key = `${event}/${check.name}`
    const known = newest.get(key)
    if (!known || start(check) >= start(known)) newest.set(key, check)
  }
  return newest
}
/** How long checks usually take, by event and name, in milliseconds. */
export type Usual = ReadonlyMap<string, number>
export const toChecks = (raw: ReadonlyArray<RawCheck>, usual?: Usual): ReadonlyArray<Check> =>
  [...newestOf(raw)]
    .map(([key, check]): Check => {
      const time = check.state === 'running' ? usual?.get(key) : undefined
      return time === undefined ? check : { ...check, usual: time }
    })
    .sort((a, b) => a.name.localeCompare(b.name))

/** Fewer say too little. */
const FEWEST_RUNS = 3
/** The median of those that passed. A commit status doesn't say when it ended. */
export const usualIn = ({ repository }: typeof Merged.Type): Usual => {
  const passed = present(repository.pullRequests).flatMap(({ commits }) =>
    [...newestOf(checksIn(commits).checks)].flatMap(([key, { completedAt, startedAt, state }]) =>
      state !== 'passed' || startedAt === null || completedAt === null ? [] : [{ key, took: completedAt - startedAt }],
    ),
  )
  return new Map(
    [...Map.groupBy(passed, ({ key }) => key)].flatMap(([key, runs]): ReadonlyArray<readonly [string, number]> => {
      const times = runs.map(({ took }) => took).sort((a, b) => a - b)
      const [low, high] = [times[Math.ceil(times.length / 2) - 1], times[Math.floor(times.length / 2)]]
      return times.length < FEWEST_RUNS || low === undefined || high === undefined ? [] : [[key, (low + high) / 2]]
    }),
  )
}

const mergeabilityOf = (raw: RawPullRequest): PullRequest['mergeability'] => {
  if (raw.isInMergeQueue) return 'queued'
  if (raw.mergeable === 'CONFLICTING') return 'conflicts'
  if (raw.mergeable === 'UNKNOWN') return 'checking'
  switch (raw.mergeStateStatus) {
    case 'CLEAN':
    case 'HAS_HOOKS':
      return 'ready'
    case 'UNSTABLE':
      return 'unstable'
    case 'BEHIND':
      return 'behind'
    case 'DIRTY':
      return 'conflicts'
    case 'UNKNOWN':
      return 'checking'
    default:
      return 'blocked'
  }
}

const methodsOf = (repo: RawRepo): ReadonlyArray<MergeMethod> => {
  if (!['ADMIN', 'MAINTAIN', 'WRITE'].includes(repo.viewerPermission ?? '')) return []
  const allowed: ReadonlyArray<MergeMethod> = [
    ...(repo.squashMergeAllowed ? (['squash'] as const) : []),
    ...(repo.mergeCommitAllowed ? (['merge'] as const) : []),
    ...(repo.rebaseMergeAllowed ? (['rebase'] as const) : []),
  ]
  const isUsual = (method: MergeMethod) => method.toUpperCase() === repo.viewerDefaultMergeMethod
  return [...allowed.filter(isUsual), ...allowed.filter((method) => !isUsual(method))]
}

const REVIEW: Readonly<Record<string, PullRequest['review']>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changesRequested',
  REVIEW_REQUIRED: 'required',
}
const reviewOf = ({ reviewDecision }: Pick<RawPullRequest, 'reviewDecision'>) => REVIEW[reviewDecision ?? ''] ?? null
const VERDICT: Readonly<Record<string, 'approved' | 'changesRequested'>> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changesRequested',
}

const reviewersOf = (raw: RawPullRequest): PullRequest['reviewers'] => {
  type Reviewer = PullRequest['reviewers'][number]
  const reviewers = new Map<string, Reviewer>()
  const answered = (
    { author, viewerDidAuthor }: Pick<typeof Written.Type, 'author' | 'viewerDidAuthor'>,
    state: Reviewer['state'],
  ) => {
    const canAskAgain = state !== 'approved' && author?.__typename === 'User' && !viewerDidAuthor
    reviewers.set(nameOf(author), { name: nameOf(author), state, canAskAgain })
  }
  // The author's answers are reviews too.
  for (const review of present(raw.reviews))
    if (review.state === 'COMMENTED' && nameOf(review.author) !== nameOf(raw.author)) answered(review, 'commented')
  for (const review of present(raw.latestOpinionatedReviews)) answered(review, VERDICT[review.state] ?? 'commented')
  for (const { requestedReviewer } of present(raw.reviewRequests)) {
    const name = requestedReviewer?.login ?? requestedReviewer?.name ?? 'a team'
    if (requestedReviewer) reviewers.set(name, { name, state: 'requested', canAskAgain: false })
  }
  return [...reviewers.values()]
}

const stateOf = ({ isDraft, state }: Pick<RawPullRequest, 'isDraft' | 'state'>): PullRequest['state'] =>
  state === 'MERGED' ? 'merged' : state === 'CLOSED' ? 'closed' : isDraft ? 'draft' : 'open'

const CODE_LINES = 6

const toThread = (raw: NonNullable<RawPullRequest['reviewThreads']['nodes'][number]>): ReviewThread => {
  const newest = present(raw.comments)
  const [opening] = present(raw.opening)
  const comments = opening && newest.every(({ id }) => id !== opening.id) ? [opening, ...newest] : newest
  return {
    id: raw.id,
    path: raw.path,
    line: raw.line ?? raw.originalLine,
    startLine: raw.startDiffSide !== raw.diffSide ? null : raw.line === null ? raw.originalStartLine : raw.startLine,
    removed: raw.diffSide === 'LEFT',
    outdated: raw.isOutdated,
    code: (opening?.diffHunk ?? '')
      .split('\n')
      .filter((line) => !line.startsWith('@@'))
      .slice(-CODE_LINES)
      .join('\n'),
    comments: comments.map((comment) => commentOf(comment, comment.createdAt)),
    leftOut: raw.comments.totalCount - comments.length,
    canReply: raw.viewerCanReply,
    canResolve: raw.viewerCanResolve,
  }
}
const isWhole = ({ nodes, pageInfo }: Last<unknown>) => !pageInfo.hasPreviousPage && !nodes.includes(null)

export const toPullRequest = (
  raw: RawPullRequest,
  checks: ReadonlyArray<RawCheck>,
  repo: RawRepo,
  isHere: boolean,
  usual?: Usual,
): PullRequest => {
  const comments = present(raw.comments)
  const threads = present(raw.reviewThreads)
  return {
    number: raw.number,
    url: raw.url,
    title: raw.title,
    body: raw.body,
    state: stateOf(raw),
    author: nameOf(raw.author),
    isMine: raw.viewerDidAuthor,
    base: raw.baseRefName,
    head: raw.headRefName,
    headSha: raw.headRefOid,
    isHere,
    hasLatest: null,
    mergeability: mergeabilityOf(raw),
    methods: methodsOf(repo),
    autoMerge: raw.autoMergeRequest ? 'on' : raw.viewerCanEnableAutoMerge ? 'possible' : 'unavailable',
    canUpdate: raw.viewerCanUpdate,
    review: reviewOf(raw),
    reviewers: reviewersOf(raw),
    labels: present(raw.labels).map(({ name }) => name),
    checks: toChecks(checks, usual),
    threads: threads.filter(({ isResolved }) => !isResolved).map(toThread),
    resolved: threads.filter(({ isResolved }) => isResolved).map(toThread),
    comments: [
      ...comments
        .filter(({ isMinimized }) => !isMinimized)
        .map((comment) => ({ ...commentOf(comment, comment.createdAt), verdict: null })),
      ...present(raw.reviews).flatMap((review) =>
        // One without a date is the user's own and not sent yet.
        review.body.trim() === '' || review.submittedAt === null
          ? []
          : [{ ...commentOf(review, review.submittedAt), verdict: VERDICT[review.state] ?? ('commented' as const) }],
      ),
    ].sort((a, b) => a.at - b.at),
    olderComments: raw.comments.totalCount - comments.length,
    isComplete: isWhole(raw.reviewThreads) && (raw.reviews === null || isWhole(raw.reviews)),
  }
}

const toSummary = (raw: typeof RawSummary.Type): PullRequestSummary => {
  const { author, isDraft, number, title } = raw
  const state = present(raw.commits)[0]?.commit.statusCheckRollup?.state
  const checks = state === undefined ? null : checkState(state)
  return {
    ...{ number, title, author: nameOf(author), draft: isDraft },
    checks: checks === 'skipped' ? 'passed' : checks,
    review: reviewOf(raw),
  }
}
const CONFLICTS: Readonly<Record<string, BranchPullRequest['conflicts']>> = { CONFLICTING: 'yes', UNKNOWN: 'checking' }
export const toBrief = (raw: RawBrief) => ({
  ...toSummary(raw),
  state: stateOf(raw),
  // Of one that is merged or closed GitHub never works it out.
  conflicts: (raw.state === 'OPEN' && CONFLICTS[raw.mergeable]) || ('no' as const),
})

export const toInbox = (raw: typeof Inbox.Type): PullRequestInbox => {
  const listed = new Set<number>()
  const summaries = (list: (typeof Inbox.Type)['mine']): ReadonlyArray<PullRequestSummary> =>
    present(list).flatMap((one) => {
      if (listed.has(one.number)) return []
      listed.add(one.number)
      return [toSummary(one)]
    })
  return {
    toReview: summaries(raw.toReview),
    mine: summaries(raw.mine),
    assigned: summaries(raw.assigned),
    isCut: [raw.toReview, raw.mine, raw.assigned].some(hasMore),
  }
}

/**
 * What was done to each pull request between two moments, and whether there may be more. GitHub can't search for when a
 * review was, so all that changed since then compete for a place.
 */
export const toWorkedOn = (raw: typeof WorkedOn.Type, { from, to }: Span) => {
  const reviewed = present(raw.reviewed).filter(({ reviews }) =>
    present(reviews).some(({ author, submittedAt }) => {
      const at = Date.parse(submittedAt ?? '')
      return author?.login === raw.viewer.login && at >= from && at < to
    }),
  )
  const did = [
    ...present(raw.opened).map((one) => ({ ...one, what: 'opened' as const })),
    ...present(raw.merged).map((one) => ({ ...one, what: 'merged' as const })),
    ...reviewed.map((one) => ({ ...one, what: 'reviewed' as const })),
  ]
  const found = [...Map.groupBy(did, ({ number }) => number).values()].flatMap((all) => {
    const [first] = all
    if (!first) return []
    const { headRefName, number, title, url } = first
    return [{ number, title, url, ticket: ticketIn(headRefName) ?? ticketIn(title), what: all.map(({ what }) => what) }]
  })
  const isCut = [raw.opened, raw.merged, raw.reviewed].some(hasMore)
  return { found, isCut }
}
