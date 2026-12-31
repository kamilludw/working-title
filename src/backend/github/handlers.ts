import { Clock, Effect, Option, Result, Schema, Stream } from 'effect'
import type { Place, Project, ProjectId } from '../../shared/domain.ts'
import { seenFrom } from '../../shared/paths.ts'
import {
  GitHubError,
  type PullRequestAction,
  type PullRequestAnswer,
  type ReviewThread,
  runsLong,
} from '../../shared/pullRequest.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { BranchPullRequests } from '../../shared/rpc/overview.ts'
import type { Span } from '../../shared/rpc/report.ts'
import type { PullRequestAddress } from '../../shared/ticket.ts'
import type { Exec } from '../Exec.ts'
import { git, Hookless } from '../git/git.ts'
import { Threads } from '../Threads.ts'
import { isStrange, readCodeOf } from '../worktrees/repo.ts'
import {
  type Branch,
  branchNamed,
  hasOrHad,
  propose,
  push,
  type RemoteConfig,
  readBranch,
  readRemotes,
  remotesIn,
  tipOf,
  wentOnAfter,
} from './branch.ts'
import { endOfFailure } from './failedLog.ts'
import { gh, graphql, problemOf, type Repo, repoArg, sendOnce, tryGh } from './gh.ts'
import { readPullRequestDiff, threadFor } from './lineComments.ts'
import * as Q from './queries.ts'

const RepoAddress = Schema.fromJsonString(Schema.Struct({ url: Schema.String }))

/** In milliseconds. */
const NAME_IS_GOOD_FOR = 60 * 60_000
/** Enough for a thousand checks, or comments on code. */
const MAX_PAGES = 10
/** GitHub refuses questions that are too big. */
const MAX_BRANCHES = 100

/** As git's configuration has it, in small letters. */
const fullName = ({ name, owner }: Repo) => `${owner}/${name}`.toLowerCase()

/**
 * By its remotes. gh needs to ask GitHub which repo a folder belongs to, so what one part of the app has learnt is for
 * all. It can get another name there while its remotes stay.
 */
const repos = new Map<string, { readonly repo: Repo; readonly until: number }>()

/** By repo, for all as well. In milliseconds. */
const usuals = new Map<string, { readonly usual: Q.Usual; readonly until: number }>()
const USUAL_IS_GOOD_FOR = 60 * 60_000
/** Nobody misses it, so GitHub isn't bothered with every look. */
const AFTER_FAILURE = 10 * 60_000

export const makeGitHub = () => {
  const repoOf = Effect.fnUntraced(function* (cwd: string, config: RemoteConfig) {
    const remotes = [...config].filter(([key]) => key.startsWith('remote.'))
    if (remotes.length === 0)
      return yield* new GitHubError({ reason: 'noRepo', message: 'This folder has no GitHub remote.', link: null })
    const key = JSON.stringify(remotes)
    const known = repos.get(key)
    const now = yield* Clock.currentTimeMillis
    if (known && now < known.until) return known.repo
    const asked = gh(['repo', 'view', '--json=url'], { cwd }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RepoAddress)),
      Effect.catchTag('SchemaError', () => problemOf({ code: 1, stderr: 'gh didn’t say which repository this is.' })),
      Effect.map(({ url }): Repo => {
        const { host, pathname } = new URL(url)
        const [, owner = '', name = ''] = pathname.split('/')
        const repo = { host, owner, name }
        repos.set(key, { repo, until: now + NAME_IS_GOOD_FOR })
        return repo
      }),
    )
    return yield* known ? Effect.orElseSucceed(asked, () => known.repo) : asked
  })

  const allChecks = Effect.fnUntraced(function* (repo: Repo, { commits, id }: Q.RawPullRequest, cwd: string) {
    const first = Q.checksIn(commits)
    const checks = [...first.checks]
    let next = first.next
    for (let page = 1; next !== null && page < MAX_PAGES; page++) {
      const { node } = yield* graphql(Q.MoreChecks)(repo, Q.MORE_CHECKS, { id, after: next }, { cwd })
      const more = Q.checksIn(node.commits)
      checks.push(...more.checks)
      next = more.next
    }
    return checks
  })

  /** With those before it, but not for ever. */
  const withEarlier = Effect.fnUntraced(function* <A, R>(
    last: Q.Last<A>,
    ask: (before: string) => Effect.Effect<Q.Last<A>, GitHubError, R>,
  ) {
    let { nodes, pageInfo } = last
    for (let page = 1; pageInfo.hasPreviousPage && pageInfo.startCursor !== null && page < MAX_PAGES; page++) {
      const earlier = yield* ask(pageInfo.startCursor)
      nodes = [...earlier.nodes, ...nodes]
      pageInfo = earlier.pageInfo
    }
    return { nodes, pageInfo }
  })

  /** How long checks usually take here. Only asked once one of these runs for long. */
  const usualFor = Effect.fnUntraced(function* (repo: Repo, checks: ReadonlyArray<Q.RawCheck>, cwd: string) {
    const now = yield* Clock.currentTimeMillis
    // A commit status never says how long it took, and one can wait for days.
    const runs = checks.filter(({ __typename }) => __typename === 'CheckRun')
    if (!Q.toChecks(runs).some((check) => runsLong(check, now))) return undefined
    const { name, owner } = repo
    const key = `${repo.host}/${fullName(repo)}`
    const known = usuals.get(key)
    if (known && now < known.until) return known.usual
    const { goodFor, usual } = yield* graphql(Q.Merged)(repo, Q.MERGED, { owner, name }, { cwd }).pipe(
      Effect.map((merged) => ({ usual: Q.usualIn(merged), goodFor: USUAL_IS_GOOD_FOR })),
      Effect.orElseSucceed(() => ({ usual: new Map<string, number>(), goodFor: AFTER_FAILURE })),
    )
    usuals.set(key, { usual, until: now + goodFor })
    return usual
  })

  /** What the first answer about a pull request has no room for. */
  const readRest = Effect.fnUntraced(function* (repo: Repo, raw: Q.RawPullRequest, cwd: string) {
    const checks = yield* allChecks(repo, raw, cwd)
    if (raw.state !== 'OPEN') return { raw, checks, usual: undefined }
    const usual = yield* usualFor(repo, checks, cwd)
    const { id, reviews } = raw
    const reviewThreads = yield* withEarlier(raw.reviewThreads, (before) =>
      Effect.map(
        graphql(Q.MoreThreads)(repo, Q.MORE_THREADS, { id, before }, { cwd }),
        ({ node }) => node.reviewThreads,
      ),
    )
    const allReviews =
      reviews &&
      (yield* withEarlier(reviews, (before) =>
        Effect.map(graphql(Q.MoreReviews)(repo, Q.MORE_REVIEWS, { id, before }, { cwd }), ({ node }) => node.reviews),
      ))
    return { raw: { ...raw, reviewThreads, reviews: allReviews }, checks, usual }
  })

  /** Whether a pull request comes from the branch, and not from one with the same name in another fork. */
  const isFrom = (
    branch: Branch | null,
    { headRefName, headRepository, number }: Pick<Q.RawPullRequest, 'headRefName' | 'headRepository' | 'number'>,
  ) =>
    branch !== null &&
    (branch.pullRequest === number ||
      (headRefName === branch.name && headRepository?.nameWithOwner.toLowerCase() === branch.repo))

  /** Whether a branch went on after its pull request was over, by the last commits of the two: that never changes. */
  const answers = new Map<string, boolean>()
  const wentOn = Effect.fnUntraced(function* (
    repo: Repo,
    { headRefOid, number }: Pick<Q.RawPullRequest, 'headRefOid' | 'number'>,
    branch: Branch,
    cwd: string,
  ) {
    const known = yield* wentOnAfter(headRefOid, branch, cwd)
    if (known !== null) return known
    // Its last commit was made on GitHub, say by “Update branch”.
    const tip = yield* tipOf(branch, cwd)
    const key = `${headRefOid} ${tip.oid}`
    const before = answers.get(key)
    if (before !== undefined) return before
    const { name, owner } = repo
    return yield* graphql(Q.CommitsOf)(repo, Q.COMMITS, { owner, name, number }, { cwd }).pipe(
      Effect.map((commits) => !Q.hasCommit(commits, tip)),
      Effect.tap((answer) => Effect.sync(() => answers.set(key, answer))),
      Effect.orElseSucceed(() => false),
    )
  })

  const readAnswer = Effect.fnUntraced(function* (
    cwd: string,
    asked: number | null,
  ): Effect.fn.Return<PullRequestAnswer, Rejected | GitHubError, Exec> {
    const config = yield* readRemotes(cwd)
    const repo = yield* repoOf(cwd, config)
    const baseRepo = fullName(repo)
    /** What is checked out. While it is rebased its pull request can be read, but its files aren't here. */
    const here = yield* readBranch(cwd, config, baseRepo)
    const code = here === null ? yield* readCodeOf(cwd) : null
    const rebasing = /^refs\/heads\/(.+)/.exec(code ?? '')?.[1]
    const branch = rebasing === undefined ? here : branchNamed(rebasing, config, baseRepo)
    const { name, owner } = repo
    const number = asked ?? branch?.pullRequest ?? null
    if (number !== null) {
      const { repository } = yield* graphql(Q.ByNumber)(repo, Q.BY_NUMBER, { owner, name, number }, { cwd })
      if (!repository.pullRequest) return yield* new Rejected({ message: `There is no pull request #${number}.` })
      const { checks, raw, usual } = yield* readRest(repo, repository.pullRequest, cwd)
      const pullRequest = Q.toPullRequest(raw, checks, repository, isFrom(here, raw), usual)
      return { _tag: 'Found', pullRequest, branch: branch?.name ?? null }
    }
    if (branch === null) return { _tag: 'NoBranch', branch: null }

    const wanted = config.get(`branch.${branch.name}.gh-merge-base`)
    const asks = { owner, name, branch: branch.name, base: `refs/heads/${wanted ?? branch.name}` }
    const answer = yield* graphql(Q.ByBranch)(repo, Q.BY_BRANCH, asks, { cwd })
    const { repository } = answer
    const own = repository.pullRequests.nodes.filter((raw) => raw !== null && isFrom(branch, raw))
    // The branch can have had others before.
    const raw = own.find((one) => one?.state === 'OPEN') ?? own[0]
    const found = Effect.fnUntraced(function* (first: Q.RawPullRequest) {
      const { checks, raw, usual } = yield* readRest(repo, first, cwd)
      const pullRequest = Q.toPullRequest(raw, checks, repository, here !== null, usual)
      return { _tag: 'Found', pullRequest, branch: branch.name } as const
    })
    if (raw && (raw.state === 'OPEN' || !(yield* wentOn(repo, raw, branch, cwd)))) return yield* found(raw)
    const main = repository.defaultBranchRef?.name
    if (main === undefined || (main === branch.name && branch.repo === baseRepo))
      return { _tag: 'NoBranch', branch: branch.name }
    if (here === null) return { _tag: 'Rebasing', branch: branch.name }
    const proposal = yield* propose(
      branch,
      {
        base: wanted !== undefined && repository.base !== null ? wanted : main,
        baseRepo,
        config,
        template: repository.pullRequestTemplates?.[0]?.body ?? null,
      },
      cwd,
    )
    // Reset to the main branch, say. The old one tells more than an empty form.
    return raw && !proposal.hasCommits ? yield* found(raw) : { _tag: 'None', proposal }
  })

  const read = Effect.fnUntraced(function* (cwd: string, asked: number | null) {
    const answer = yield* readAnswer(cwd, asked)
    if (answer._tag !== 'None' && (answer._tag !== 'Found' || !answer.pullRequest.isHere)) return answer
    // These paths start at the top of the repo, where a project needn't be.
    const prefix = (yield* git(['rev-parse', '--show-prefix'], { cwd })).trim()
    if (answer._tag === 'None') {
      const { deleted, skipped } = answer.proposal.lostTests
      const lostTests = {
        deleted: deleted.map((path) => seenFrom(prefix, path)),
        skipped: skipped.map((at) => ({ ...at, path: seenFrom(prefix, at.path) })),
      }
      return { ...answer, proposal: { ...answer.proposal, lostTests } }
    }
    const seen = (threads: ReadonlyArray<ReviewThread>) =>
      threads.map((thread) => ({ ...thread, path: seenFrom(prefix, thread.path) }))
    const { headSha, resolved, state, threads } = answer.pullRequest
    const isOpen = state === 'open' || state === 'draft'
    const hasLatest = isOpen && answer.branch !== null ? yield* hasOrHad(headSha, answer.branch, cwd) : null
    const pullRequest = { ...answer.pullRequest, hasLatest, threads: seen(threads), resolved: seen(resolved) }
    return { ...answer, pullRequest }
  })

  /** What it takes to check a pull request out. */
  const source = Effect.fnUntraced(function* (cwd: string, number: number) {
    const config = yield* readRemotes(cwd)
    const repo = yield* repoOf(cwd, config)
    const { name, owner } = repo
    const { repository } = yield* graphql(Q.ByNumber)(repo, Q.BY_NUMBER, { owner, name, number }, { cwd })
    const raw = repository.pullRequest
    if (!raw) return yield* new Rejected({ message: `There is no pull request #${number}.` })
    const baseRepo = fullName(repo)
    const branch = yield* readBranch(cwd, config, baseRepo)
    const remotes = remotesIn(config)
    return {
      ...{ number, title: raw.title, url: raw.url, author: raw.author?.login ?? 'ghost' },
      base: raw.baseRefName,
      head: raw.headRefName,
      size: { files: raw.changedFiles, lines: raw.additions + raw.deletions },
      isFork: raw.headRepository?.nameWithOwner.toLowerCase() !== baseRepo,
      /** The branch that has it, when that is checked out in `cwd`. */
      here: isFrom(branch, raw) ? (branch?.name ?? null) : null,
      // A renamed repo still answers to the old name in the remote's address.
      remote: remotes.find((remote) => remote.repo === baseRepo)?.name ?? remotes[0]?.name ?? 'origin',
    }
  })

  /**
   * Which of these projects are of the repo in the address of a pull request, first the one that GitHub knows it by, and
   * its branch. Null when none is.
   */
  const find = Effect.fnUntraced(function* (
    projects: ReadonlyArray<Pick<Project, 'id' | 'path'>>,
    { number, repo, url }: PullRequestAddress,
  ) {
    const there = yield* Effect.filter(
      projects,
      ({ path }) =>
        readRemotes(path).pipe(
          Effect.map((config) => remotesIn(config).some((remote) => remote.repo === repo.toLowerCase())),
          // Its folder may be gone.
          Effect.orElseSucceed(() => false),
        ),
      { concurrency: 4 },
    )
    let failure: Rejected | GitHubError | null = null
    for (const project of there) {
      const asked = yield* Effect.result(source(project.path, number))
      if (Result.isFailure(asked)) {
        failure ??= asked.failure
        continue
      }
      const { head, isFork, url: found } = asked.success
      // A fork's folder has the remotes of both, and the same number is another one there.
      if (found.toLowerCase() !== url.toLowerCase()) continue
      const others = there.filter((other) => other !== project).map(({ id }) => id)
      return { projectIds: [project.id, ...others] as const, branch: isFork ? null : head }
    }
    if (failure !== null) return yield* failure
    return null
  })

  const create = Effect.fnUntraced(function* (
    cwd: string,
    wanted: {
      readonly branch: string
      readonly base: string
      readonly title: string
      readonly body: string
      readonly draft: boolean
    },
  ) {
    const title = wanted.title.trim()
    const base = wanted.base.trim()
    if (title === '') return yield* new Rejected({ message: 'A pull request needs a title.' })
    if (base === '') return yield* new Rejected({ message: 'Choose the branch it goes to.' })
    const config = yield* readRemotes(cwd)
    const repo = yield* repoOf(cwd, config)
    const branch = yield* readBranch(cwd, config, fullName(repo))
    if (branch?.name !== wanted.branch)
      return yield* new Rejected({ message: `${wanted.branch} is no longer checked out here. Nothing was created.` })
    const isFork = branch.repo !== fullName(repo)
    if (branch.name === base && !isFork)
      return yield* new Rejected({ message: 'A branch can’t have a pull request to itself.' })
    yield* push(branch, cwd).pipe(Effect.provideService(Hookless, yield* isStrange(cwd)))
    const head = isFork && branch.repo !== null ? `${branch.repo.split('/')[0]}:${branch.name}` : branch.name
    const options = [`--title=${title}`, `--base=${base}`, `--head=${head}`, '--body-file=-']
    yield* gh(['pr', 'create', repoArg(repo), ...options, ...(wanted.draft ? ['--draft'] : [])], {
      cwd,
      input: wanted.body,
      timeout: 60_000,
    })
  })

  const change = Effect.fnUntraced(function* (cwd: string, number: number, action: PullRequestAction) {
    const repo = yield* repoOf(cwd, yield* readRemotes(cwd))
    const pr = (command: string, ...options: ReadonlyArray<string>) =>
      gh(['pr', command, `${number}`, repoArg(repo), ...options], { cwd, timeout: 60_000 })
    const { name, owner } = repo
    const newest = Effect.map(
      graphql(Q.Newest)(repo, Q.NEWEST, { owner, name, number }, { cwd }),
      ({ repository }) => repository.pullRequest,
    )
    const commentsAfter = (seen: { readonly reviewThread: string; readonly lastComment: string | null }) =>
      Effect.map(graphql(Q.NewestComments)(repo, Q.NEWEST_COMMENTS, { thread: seen.reviewThread }, { cwd }), (newest) =>
        Q.commentsAfter(seen.lastComment, newest),
      )
    switch (action._tag) {
      case 'SetDraft':
        return yield* pr('ready', ...(action.draft ? ['--undo'] : []))
      case 'Merge': {
        // A new base leaves the newest commit as it is, so gh can't tell.
        const { baseRefName } = yield* newest
        if (baseRefName !== action.base)
          return yield* new Rejected({ message: `It goes into ${baseRefName} now. Nothing was merged.` })
        const auto = action.auto ? ['--auto'] : []
        return yield* pr('merge', `--${action.method}`, `--match-head-commit=${action.headSha}`, ...auto)
      }
      case 'CancelAutoMerge':
        return yield* pr('merge', '--disable-auto')
      case 'Reply': {
        const { body, reviewThread: thread } = action
        if (body.trim() === '') return yield* new Rejected({ message: 'A reply can’t be empty.' })
        return yield* sendOnce(
          graphql(Q.Replied)(repo, Q.REPLY, { thread, body }, { cwd }),
          Effect.map(commentsAfter(action), (newer) =>
            newer.some((it) => it.viewerDidAuthor && Q.isSame(it.body, body)),
          ),
        )
      }
      case 'Resolve': {
        if ((yield* commentsAfter(action)).some(({ viewerDidAuthor }) => !viewerDidAuthor))
          return yield* new Rejected({ message: 'There is a newer comment. Nothing was resolved.' })
        return yield* graphql(Q.Resolved)(repo, Q.RESOLVE, { thread: action.reviewThread }, { cwd })
      }
      case 'Review': {
        const { body, comments, headSha: commit, verdict } = action
        if (verdict !== 'approve' && body.trim() === '' && comments.length === 0)
          return yield* new Rejected({ message: 'Say what you think first.' })
        // Before the question for the newest commit, or it could be the diff of a newer one than that.
        const diff = comments.length === 0 ? '' : yield* pr('diff', '--color=never')
        const { headRefOid, id, reviews: before } = yield* newest
        // GitHub takes a review of an older commit too.
        if (headRefOid !== commit)
          return yield* new Rejected({ message: 'There are newer commits than you saw. Nothing was sent.' })
        const shown = readPullRequestDiff(diff)
        const threads = yield* Effect.forEach(comments, (comment) => {
          const thread = threadFor(shown, comment)
          if (thread) return Effect.succeed(thread)
          const where = `${comment.path}:${comment.line}`
          const why = `${where} isn’t in the pull request’s diff as you saw it. Nothing was sent. If it still counts, write it anew.`
          return Effect.fail(new Rejected({ message: why }))
        })
        const review = { id, commit, event: Q.EVENT[verdict], body, threads }
        return yield* sendOnce(
          graphql(Q.Reviewed)(repo, Q.REVIEW_COMMIT, review, { cwd }),
          Effect.map(newest, ({ reviews }) => Q.hasNewReview(before, reviews, action)),
        )
      }
      case 'AskAgain': {
        const path = `repos/${repo.owner}/${repo.name}/pulls/${number}/requested_reviewers`
        const input = JSON.stringify({ reviewers: [action.reviewer] })
        return yield* gh(['api', `--hostname=${repo.host}`, '--method=POST', path, '--input', '-'], { cwd, input })
      }
      case 'RunAgain': {
        const refused: Array<GitHubError> = []
        for (const run of new Set(action.runs))
          yield* gh(['run', 'rerun', `${run}`, '--failed', repoArg(repo)], { cwd }).pipe(
            // The rest can still go. With no way to GitHub, none can.
            Effect.catchIf(
              ({ reason }) => reason === 'other',
              (error) => Effect.sync(() => refused.push(error)),
            ),
          )
        const isRunning = ({ message }: GitHubError) => /already running/i.test(message)
        const problem = refused.find((error) => !isRunning(error))
        if (problem) return yield* problem
        if (refused.length > 0)
          return yield* new Rejected({
            message: 'A workflow is still running, so its failed jobs can’t run again yet.',
          })
        return
      }
    }
  })

  const failedLog = Effect.fnUntraced(function* (cwd: string, jobId: number) {
    const repo = yield* repoOf(cwd, yield* readRemotes(cwd))
    const timeout = 60_000
    const failed = yield* tryGh(['run', 'view', `--job=${jobId}`, '--log-failed', repoArg(repo)], { cwd, timeout })
    if (failed.code === 0 && failed.stdout.trim() !== '') return endOfFailure(failed.stdout)
    // That needs the whole run to be over, but this job is.
    const whole = ['api', `--hostname=${repo.host}`, `repos/${repo.owner}/${repo.name}/actions/jobs/${jobId}/logs`]
    const log = yield* tryGh([...whole, '--allow-escape-sequences'], { cwd, timeout })
    // An older gh has no such option, and doesn't need it.
    if (log.code !== 0 && log.stderr.includes('unknown flag')) return endOfFailure(yield* gh(whole, { cwd, timeout }))
    return log.code === 0 ? endOfFailure(log.stdout) : yield* problemOf(log)
  })

  const inbox = Effect.fnUntraced(function* (cwd: string) {
    const repo = yield* repoOf(cwd, yield* readRemotes(cwd))
    const all = `repo:${repo.owner}/${repo.name} is:pr is:open sort:updated-desc`
    const lists = {
      toReview: `${all} review-requested:@me`,
      mine: `${all} author:@me`,
      assigned: `${all} assignee:@me`,
    }
    return Q.toInbox(yield* graphql(Q.Inbox)(repo, Q.INBOX, lists, { cwd }))
  })

  /** What the user did here between two moments. */
  const workedOn = Effect.fnUntraced(function* (cwd: string, span: Span) {
    const repo = yield* repoOf(cwd, yield* readRemotes(cwd))
    const all = `repo:${repo.owner}/${repo.name} is:pr`
    const from = new Date(span.from).toISOString()
    // Both ends count for GitHub.
    const during = `${from}..${new Date(span.to - 1).toISOString()}`
    const lists = {
      opened: `${all} author:@me created:${during}`,
      merged: `${all} author:@me merged:${during}`,
      reviewed: `${all} reviewed-by:@me -author:@me updated:>=${from}`,
    }
    return Q.toWorkedOn(yield* graphql(Q.WorkedOn)(repo, Q.WORKED_ON, lists, { cwd }), span)
  })

  /** The pull requests of many branches, with one question per repo. `cwd` is the folder of the project. */
  const ofBranches = Effect.fnUntraced(function* (
    wanted: ReadonlyArray<{ readonly projectId: ProjectId; readonly cwd: string; readonly branch: string }>,
  ): Effect.fn.Return<BranchPullRequests, GitHubError, Exec> {
    const failures: Array<GitHubError> = []
    const orFailure = <A, R>(effect: Effect.Effect<A, Rejected | GitHubError, R>, otherwise: A) =>
      Effect.catch(effect, (error) => {
        const failure =
          error._tag === 'GitHubError'
            ? error
            : new GitHubError({ reason: 'other', message: error.message, link: null })
        // Many projects have nothing to do with GitHub.
        if (failure.reason !== 'noRepo') failures.push(failure)
        return Effect.succeed(otherwise)
      })

    const projects = Map.groupBy(wanted, ({ cwd }) => cwd)
    const located = yield* Effect.forEach(
      projects,
      ([cwd, all]) =>
        orFailure(
          Effect.gen(function* () {
            const config = yield* readRemotes(cwd)
            const repo = yield* repoOf(cwd, config)
            const names = new Map(all.map(({ branch, projectId }) => [branch, projectId]))
            return [...names].map(([name, projectId]) => ({
              ...{ projectId, cwd, repo },
              branch: branchNamed(name, config, fullName(repo)),
            }))
          }),
          [],
        ),
      { concurrency: 4 },
    )
    const repos = Map.groupBy(located.flat(), ({ repo }) => `${repo.host}/${fullName(repo)}`)
    const found = yield* Effect.forEach(
      repos.values(),
      (all) =>
        orFailure(
          Effect.gen(function* () {
            const asked = all.slice(0, MAX_BRANCHES)
            const [first] = asked
            if (!first) return []
            const { cwd, repo } = first
            const names = new Set(asked.flatMap(({ branch }) => (branch.pullRequest === null ? [branch.name] : [])))
            const numbers = new Set(asked.flatMap(({ branch }) => branch.pullRequest ?? []))
            const { query, variables } = Q.byBranches([...names], [...numbers])
            const { name, owner } = repo
            const briefs = Q.briefsIn(yield* graphql(Q.ByBranches)(repo, query, { owner, name, ...variables }, { cwd }))
            return yield* Effect.forEach(
              asked,
              Effect.fnUntraced(function* ({ branch, cwd, projectId }) {
                const own = briefs.filter((raw) => isFrom(branch, raw))
                const raw = own.find(({ state }) => state === 'OPEN') ?? own[0]
                if (!raw || (raw.state !== 'OPEN' && (yield* wentOn(repo, raw, branch, cwd)))) return []
                return [{ projectId, branch: branch.name, ...Q.toBrief(raw) }]
              }),
              { concurrency: 4 },
            )
          }),
          [],
        ),
      { concurrency: 4 },
    )
    const all = found.flat(2)
    const [failure] = failures
    if (failure && all.length === 0) return yield* failure
    return { found: all, problems: [...new Set(failures.map(({ message }) => message))] }
  })

  return { read, source, find, create, change, failedLog, inbox, workedOn, ofBranches }
}

export type GitHub = ReturnType<typeof makeGitHub>

/** Answers the requests of `GitHubRpc`. */
export const gitHubHandlers = Effect.gen(function* () {
  const { folderOf, workspace } = yield* Threads
  const gitHub = makeGitHub()
  return {
    ReadPullRequest: ({ number, place }: { readonly place: Place; readonly number: number | null }) =>
      Effect.flatMap(folderOf(place), (cwd) => gitHub.read(cwd, number)),
    CreatePullRequest: ({ place, ...wanted }: { readonly place: Place } & Parameters<GitHub['create']>[1]) =>
      Effect.flatMap(folderOf(place), (cwd) => Effect.asVoid(gitHub.create(cwd, wanted))),
    ChangePullRequest: (of: { readonly place: Place; readonly number: number; readonly action: PullRequestAction }) =>
      Effect.flatMap(folderOf(of.place), (cwd) => Effect.asVoid(gitHub.change(cwd, of.number, of.action))),
    ReadFailedLog: ({ jobId, place }: { readonly place: Place; readonly jobId: number }) =>
      Effect.flatMap(folderOf(place), (cwd) => gitHub.failedLog(cwd, jobId)),
    FindPullRequest: (of: PullRequestAddress) =>
      Effect.flatMap(Stream.runHead(workspace), (now) =>
        gitHub.find(Option.match(now, { onNone: () => [], onSome: ({ projects }) => projects }), of),
      ),
    ListPullRequests: ({ place }: { readonly place: Place }) =>
      Effect.flatMap(folderOf(place), (cwd) => gitHub.inbox(cwd)),
  }
})
