import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'

/** A pull request as GitHub's GraphQL API has it. */
export const rawPullRequest = (changes: Record<string, unknown> = {}) => ({
  id: 'PR_1',
  number: 12,
  url: 'https://github.com/acme/shop/pull/12',
  title: 'Add a basket',
  body: 'Adds a **basket**.',
  state: 'OPEN',
  isDraft: false,
  author: { login: 'ana' },
  baseRefName: 'main',
  headRefName: 'basket',
  headRefOid: 'a'.repeat(40),
  headRepository: { nameWithOwner: 'acme/shop' },
  additions: 3,
  deletions: 1,
  changedFiles: 1,
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  isInMergeQueue: false,
  viewerDidAuthor: false,
  viewerCanUpdate: true,
  viewerCanEnableAutoMerge: false,
  autoMergeRequest: null,
  reviewDecision: null,
  reviewRequests: { nodes: [] },
  latestOpinionatedReviews: { nodes: [] },
  reviews: { nodes: [] },
  labels: { nodes: [] },
  comments: { totalCount: 0, nodes: [] },
  reviewThreads: { nodes: [] },
  commits: checksOf([]),
  ...changes,
})
/** What GitHub says of one of its commits. As `history`, a pull request has them; else GitHub can't tell. */
export const commitOf = (oid: string, message: string, authoredDate: string) => ({ oid, message, authoredDate })

export const checksOf = (contexts: ReadonlyArray<unknown>, endCursor: string | null = null) => ({
  nodes: [
    {
      commit: {
        statusCheckRollup:
          contexts.length === 0
            ? null
            : { contexts: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes: contexts } },
      },
    },
  ],
})

export const checkRun = (name: string, conclusion: string | null, changes: Record<string, unknown> = {}) => ({
  __typename: 'CheckRun',
  databaseId: 90_000_000_000 + name.length,
  name,
  status: conclusion === null ? 'IN_PROGRESS' : 'COMPLETED',
  conclusion,
  startedAt: '2026-12-23T15:00:00Z',
  completedAt: conclusion === null ? null : '2026-12-23T15:01:12Z',
  detailsUrl: 'https://github.com/acme/shop/actions/runs/50000000000/job/1',
  checkSuite: {
    app: { slug: 'github-actions' },
    workflowRun: { databaseId: 50_000_000_000, event: 'pull_request', workflow: { name: 'CI' } },
  },
  ...changes,
})

export const PASSED = checksOf([checkRun('unit', 'SUCCESS')])
export const reviewThread = (changes: Record<string, unknown> = {}) => ({
  id: 'PRRT_1',
  isResolved: false,
  isOutdated: false,
  diffSide: 'RIGHT',
  path: 'src/basket.ts',
  line: 3,
  originalLine: 3,
  startLine: null,
  originalStartLine: null,
  startDiffSide: null,
  viewerCanReply: true,
  viewerCanResolve: true,
  comments: {
    nodes: [
      {
        id: 'PRRC_1',
        author: { login: 'ben' },
        body: 'This loses the last item.',
        createdAt: '2026-12-23T14:00:00Z',
        diffHunk: '@@ -1,2 +1,3 @@\n const items = []\n-return items\n+return items.slice(0, -1)',
      },
    ],
  },
  ...changes,
})

type Nodes = { readonly nodes: ReadonlyArray<unknown> }
/** The page of its threads and reviews that GitHub gives, by default the last ones. `before` is where another began. */
export const pageOf = (pullRequest: { readonly reviews: Nodes; readonly reviewThreads: Nodes }, before?: string) => {
  const last = (count: number, { nodes }: Nodes, end = nodes.length) => {
    const start = Math.max(0, end - count)
    const pageInfo = { hasPreviousPage: start > 0, startCursor: `${start}` }
    return { totalCount: nodes.length, pageInfo, nodes: nodes.slice(start, end) }
  }
  const end = before === undefined ? undefined : Number(before)
  const threads = last(100, pullRequest.reviewThreads, end)
  const nodes = (threads.nodes as ReadonlyArray<{ readonly comments: Nodes } | null>).map(
    (thread) =>
      thread && {
        ...thread,
        opening: { nodes: thread.comments.nodes.slice(0, 1) },
        comments: last(30, thread.comments),
      },
  )
  const reviews = last(100, pullRequest.reviews, end)
  const withComments = (reviews.nodes as ReadonlyArray<object | null>).map(
    (review) => review && { viewerDidAuthor: false, comments: { nodes: [] }, ...review },
  )
  return { ...pullRequest, reviews: { ...reviews, nodes: withComments }, reviewThreads: { ...threads, nodes } }
}

export interface GitHubState {
  /** What gh says instead of doing anything. */
  readonly fail?: { readonly code: number; readonly stderr: string } | null
  /** A file: gh does nothing until it is there. */
  readonly waitsFor?: string | null
  /** The same, but only when it is asked for all of a pull request. */
  readonly viewWaitsFor?: string | null
  /** What gh says after a mutation that GitHub did. */
  readonly late?: string | null
  /** Whether GitHub never got that mutation. */
  readonly ignores?: boolean
  readonly url: string
  readonly template?: string | null
  readonly permission?: string
  readonly pullRequests: ReadonlyArray<ReturnType<typeof rawPullRequest>>
  /** For `gh pr diff`. */
  readonly diff?: string
  /** Those that a branch can start from. */
  readonly branches?: ReadonlyArray<string>
  /** What `gh run rerun` says of these runs, by their number. */
  readonly noRerun?: Readonly<Record<string, string>>
  /** What `gh pr merge` says instead of merging. */
  readonly noMerge?: string | null
  readonly moreChecks?: ReturnType<typeof checksOf>
  /** The checks of those that were merged last, the newest first. */
  readonly merged?: ReadonlyArray<ReturnType<typeof checksOf>>
  readonly login?: string
  readonly workedOn?: Record<'opened' | 'merged' | 'reviewed', ReadonlyArray<unknown>>
  /** How many more of those there are than GitHub gives at once. */
  readonly moreWorkedOn?: Partial<Record<'opened' | 'merged' | 'reviewed', number>>
  readonly inbox?: Record<'toReview' | 'mine' | 'assigned', ReadonlyArray<unknown>>
  /** How many more of those there are than GitHub gives at once. */
  readonly moreInInbox?: Partial<Record<'toReview' | 'mine' | 'assigned', number>>
  /** For `gh run view --log-failed`. Null while the run goes on. */
  readonly failedLog?: string | null
  readonly jobLog?: string
}

/** Runs inside the fake `gh`: a small GitHub that remembers what was done to it. */
const main = (
  dir: string,
  fs: typeof import('node:fs'),
  page: typeof pageOf,
  run: typeof import('node:child_process').execFileSync,
) => {
  const args = process.argv.slice(2)
  const file = `${dir}/state.json`
  const state = JSON.parse(fs.readFileSync(file, 'utf8'))
  const reads = args.includes('--input') || args.includes('--body-file=-')
  const input = reads ? fs.readFileSync(0, 'utf8') : ''
  fs.appendFileSync(`${dir}/calls.jsonl`, `${JSON.stringify({ args, input })}\n`)
  const refuse = (stderr: string, code = 1) => {
    process.stderr.write(`${stderr}\n`)
    process.exitCode = code
  }
  const say = (value: unknown) =>
    state.late && input.includes('mutation')
      ? refuse(state.late)
      : process.stdout.write(typeof value === 'string' ? value : JSON.stringify(value))
  const save = () => fs.writeFileSync(file, JSON.stringify(state))
  const flag = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3)
  const waitsFor = state.waitsFor ?? (input.includes('reviewThreads') ? state.viewWaitsFor : null)
  while (waitsFor && !fs.existsSync(waitsFor)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
  if (state.fail) return refuse(state.fail.stderr, state.fail.code)
  if (state.ignores && input.includes('mutation')) return refuse(state.late)
  const command = args.slice(0, 2).join(' ')
  const pullRequest = state.pullRequests.find(({ number }: { number: number }) => `${number}` === args[2])
  if (command === 'repo view') return say({ url: state.url })
  if (command === 'pr create') {
    const [head = '', owner] = (flag('head') ?? '').split(':').reverse()
    const repo = new URL(state.url).pathname.slice(1)
    state.pullRequests.push({
      ...state.blank,
      number: 13,
      title: flag('title'),
      body: input,
      baseRefName: flag('base'),
      headRefName: head,
      headRepository: { nameWithOwner: owner ? `${owner}/${repo.split('/')[1]}` : repo },
      isDraft: args.includes('--draft'),
    })
    save()
    return say(`${state.url}/pull/13\n`)
  }
  if (command === 'pr diff') return say(state.diff ?? '')
  if (command === 'pr ready') pullRequest.isDraft = args.includes('--undo')
  else if (command === 'pr merge') {
    if (state.noMerge) return refuse(state.noMerge)
    if (args.includes('--disable-auto')) pullRequest.autoMergeRequest = null
    else if (args.includes('--auto')) pullRequest.autoMergeRequest = { mergeMethod: 'SQUASH' }
    else pullRequest.state = 'MERGED'
  } else if (command === 'run rerun') {
    const why = state.noRerun?.[args[2] ?? '']
    if (why) return refuse(`run ${args[2]} cannot be rerun; ${why}`)
    for (const { commits } of state.pullRequests)
      for (const check of commits.nodes[0].commit.statusCheckRollup?.contexts.nodes ?? [])
        if (check.conclusion === 'FAILURE') Object.assign(check, { status: 'QUEUED', conclusion: null })
  } else if (command === 'run view')
    return state.failedLog === null
      ? refuse('run 1 is still in progress; logs will be available when it is complete')
      : say(state.failedLog)
  else if (args.includes('--method=POST')) {
    const number = args
      .find((arg) => arg.endsWith('/requested_reviewers'))
      ?.split('/')
      .at(-2)
    for (const login of JSON.parse(input).reviewers)
      state.pullRequests
        .find((one: { number: number }) => `${one.number}` === number)
        .reviewRequests.nodes.push({ requestedReviewer: { login } })
  } else if (command !== 'api graphql') return say(state.jobLog)
  else {
    // From the app as one text, from an agent as fields.
    const fields = Object.fromEntries(
      args.flatMap((arg, at) =>
        args[at - 1] === '-f' ? [[arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]] : [],
      ),
    )
    const { query, variables } = reads ? JSON.parse(input) : { query: fields.query, variables: { thread: fields.id } }
    const repository = {
      defaultBranchRef: { name: 'main' },
      pullRequestTemplates: state.template ? [{ body: state.template }] : [],
      viewerPermission: state.permission ?? 'WRITE',
      mergeCommitAllowed: true,
      squashMergeAllowed: true,
      rebaseMergeAllowed: false,
      viewerDefaultMergeMethod: 'SQUASH',
    }
    const threads = state.pullRequests.flatMap((one: { reviewThreads: { nodes: unknown } }) => one.reviewThreads.nodes)
    const thread = threads.find((one: { id: string } | null) => one?.id === variables.thread)
    if (query.includes('addPullRequestReviewThreadReply')) {
      thread.comments.nodes.push({
        id: `reply-${thread.comments.nodes.length}`,
        author: { login: 'ana' },
        viewerDidAuthor: true,
        body: variables.body,
        createdAt: '2026-12-23T16:00:00Z',
        diffHunk: '',
      })
      const { nodes } = state.pullRequests.find((one: { reviewThreads: { nodes: ReadonlyArray<unknown> } }) =>
        one.reviewThreads.nodes.includes(thread),
      ).reviews
      nodes.push({
        id: `answer-${nodes.length}`,
        author: { __typename: 'User', login: 'ana' },
        viewerDidAuthor: true,
        body: '',
        state: 'COMMENTED',
        submittedAt: '2026-12-23T16:00:00Z',
        comments: { nodes: [{ replyTo: { id: 'x' } }] },
      })
      save()
      return say({ data: { addPullRequestReviewThreadReply: { comment: { id: 'x' } } } })
    }
    if (query.includes('resolveReviewThread')) {
      thread.isResolved = true
      save()
      return say({ data: { resolveReviewThread: { thread: { id: variables.thread } } } })
    }
    if (query.includes('opened: search')) {
      const lists: ReadonlyArray<[string, ReadonlyArray<unknown>]> = Object.entries(
        state.workedOn ?? { opened: [], merged: [], reviewed: [] },
      )
      const answers = lists.map(([name, nodes]) => [
        name,
        { issueCount: nodes.length + (state.moreWorkedOn?.[name] ?? 0), nodes },
      ])
      return say({ data: { viewer: { login: state.login ?? 'ana' }, ...Object.fromEntries(answers) } })
    }
    if (query.includes('addPullRequestReview(')) {
      const one = state.pullRequests.find(({ id }: { id: string }) => id === variables.id)
      const author = { __typename: 'User', login: 'me' }
      const now = { APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED' }[
        variables.event as string
      ]
      const review = {
        id: `mine-${one.reviews.nodes.length}`,
        author,
        viewerDidAuthor: true,
        body: variables.body,
        state: now,
        comments: { nodes: variables.threads.slice(0, 1).map(() => ({ replyTo: null })) },
      }
      one.reviews.nodes.push({ ...review, submittedAt: '2026-12-23T16:00:00Z' })
      if (now !== 'COMMENTED') {
        one.latestOpinionatedReviews.nodes.push(review)
        one.reviewDecision = now
      }
      save()
      return say({ data: { addPullRequestReview: { pullRequestReview: { id: 'mine' } } } })
    }
    if (query.includes('toReview: search')) {
      const lists = Object.entries(state.inbox as NonNullable<GitHubState['inbox']>).map(([name, nodes]) => [
        name,
        {
          issueCount: nodes.length + (state.moreInInbox?.[name] ?? 0),
          nodes: nodes.map((node) => ({ reviewDecision: null, ...(node as object) })),
        },
      ])
      return say({ data: Object.fromEntries(lists) })
    }
    if (query.includes('fragment Brief')) {
      const brief = (one: { commits: ReturnType<typeof checksOf> }) => {
        const checks = (one.commits.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []) as ReadonlyArray<{
          conclusion: string | null
        }>
        const is = (conclusion: string | null) => checks.some((check) => check.conclusion === conclusion)
        const rollup = { state: is('FAILURE') ? 'FAILURE' : is(null) ? 'PENDING' : 'SUCCESS' }
        return { ...one, commits: { nodes: [{ commit: { statusCheckRollup: checks.length === 0 ? null : rollup } }] } }
      }
      const answers = Object.entries(variables).flatMap(([alias, wanted]): ReadonlyArray<[string, unknown]> => {
        if (/^b\d+$/.test(alias)) {
          const own = state.pullRequests.filter((one: { headRefName: string }) => one.headRefName === wanted)
          return [[alias, { nodes: own.map(brief) }]]
        }
        const one = state.pullRequests.find(({ number }: { number: number }) => number === wanted)
        return /^n\d+$/.test(alias) ? [[alias, one ? brief(one) : null]] : []
      })
      return say({ data: { repository: Object.fromEntries(answers) } })
    }
    if (query.includes('on PullRequestReviewThread')) {
      const answer = { data: { node: { comments: { nodes: thread.comments.nodes.slice(-30) } } } }
      const filter = args[args.indexOf('--jq') + 1]
      return say(
        args.includes('--jq') && filter
          ? run('jq', [filter], { input: JSON.stringify(answer), encoding: 'utf8' })
          : answer,
      )
    }
    if (query.includes('authoredDate')) {
      const one = state.pullRequests.find(({ number }: { number: number }) => number === variables.number)
      const pullRequest = one.history
        ? { commits: { nodes: one.history.map((commit: unknown) => ({ commit })) } }
        : null
      return say({ data: { repository: { pullRequest } } })
    }
    if (query.includes('$before'))
      return say({
        data: {
          node: page(
            state.pullRequests.find(({ id }: { id: string }) => id === variables.id),
            variables.before,
          ),
        },
      })
    if (query.includes('node(id:')) return say({ data: { node: { commits: state.moreChecks } } })
    if (query.includes('states: MERGED')) {
      const nodes = (state.merged ?? []).map((commits: unknown) => ({ commits }))
      return say({ data: { repository: { pullRequests: { nodes } } } })
    }
    const found = state.pullRequests.filter((one: { headRefName: string }) => one.headRefName === variables.branch)
    const asked = state.pullRequests.find((one: { number: number }) => one.number === variables.number)
    const branch = variables.base?.replace('refs/heads/', '')
    const base = state.branches?.includes(branch) ? { name: branch } : null
    const answer = query.includes('pullRequests(')
      ? { base, pullRequests: { nodes: found.map((one: Parameters<typeof page>[0]) => page(one)) } }
      : { pullRequest: asked ? page(asked) : null }
    return say({ data: { repository: { ...repository, ...answer } } })
  }
  save()
}

export class FakeGh {
  readonly dir: string
  constructor(dir: string, state: Partial<GitHubState> = {}) {
    this.dir = dir
    mkdirSync(dir, { recursive: true })
    const script = `#!${process.execPath}\n(${main})(${JSON.stringify(dir)}, require('node:fs'), ${pageOf}, require('node:child_process').execFileSync)\n`
    writeFileSync(join(dir, 'gh'), script)
    chmodSync(join(dir, 'gh'), 0o755)
    writeFileSync(join(dir, 'package.json'), '{"type":"commonjs"}')
    this.set({ url: 'https://github.com/acme/shop', pullRequests: [], ...state })
  }
  /** `PATH` with this `gh` first. */
  get path() {
    return `${this.dir}${delimiter}${process.env.PATH}`
  }
  get state(): GitHubState {
    return JSON.parse(readFileSync(join(this.dir, 'state.json'), 'utf8'))
  }
  set(changes: Partial<GitHubState>) {
    const file = join(this.dir, 'state.json')
    const now = existsSync(file) ? this.state : { blank: rawPullRequest() }
    writeFileSync(file, JSON.stringify({ ...now, ...changes }))
  }
  /** Everything it was started with. */
  calls(): ReadonlyArray<{ readonly args: ReadonlyArray<string>; readonly input: string }> {
    const file = join(this.dir, 'calls.jsonl')
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  }
  /** Those that changed something. */
  changes() {
    return this.calls().filter(({ args, input }) =>
      args.includes('graphql')
        ? [input, ...args].some((text) => text.includes('mutation'))
        : args.includes('--method=POST') ||
          (!['repo', 'api'].includes(args[0] ?? '') && !['view', 'diff'].includes(args[1] ?? '')),
    )
  }
}
