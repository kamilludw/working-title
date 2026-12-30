import { Effect, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { type ProjectId, SCRATCH, TokenUse } from '../shared/domain.ts'
import { plainSubject } from '../shared/report.ts'
import { Commit } from '../shared/rpc/git.ts'
import { type ProjectWork, ReportRpc, type Span, type WorkedOn } from '../shared/rpc/report.ts'
import { lastBranch } from '../shared/rpc/worktrees.ts'
import { ticketIn } from '../shared/ticket.ts'
import { Exec } from './Exec.ts'
import { git, tryGit } from './git/git.ts'
import { makeGitHub } from './github/handlers.ts'
import { Threads } from './Threads.ts'
import { readHead } from './worktrees/head.ts'
import { defaultBranch, parseWorktrees } from './worktrees/repo.ts'

/** The first question after a day of fetching a big repo can take a while. */
const TIMEOUT = 60_000

interface Authored {
  readonly commit: Commit
  /** When it was written. A rebase leaves that as it is. */
  readonly at: number
  readonly subject: string
  readonly ticket: string | null
}

/** What `git log -z --format=%H%n%at%n%S%n%s` says. The branch it names is no hint for `shared` commits. */
const parseAuthored = (output: string, shared: ReadonlySet<string>): ReadonlyArray<Authored> =>
  output.split('\0').flatMap((entry) => {
    const [hash = '', at, ref = '', subject = ''] = entry.split('\n')
    if (hash === '') return []
    const ticket = ticketIn(subject) ?? (shared.has(hash) ? null : ticketIn(ref))
    return [{ commit: Commit.make(hash), at: Number(at) * 1000, subject, ticket }]
  })

/**
 * One of each commit that a rebase, a cherry-pick or a merge on GitHub copied. The first two keep the second it was
 * written in. The last, like a fixup, has a mark in its subject. The same words once more for a ticket say nothing new.
 */
const withoutCopies = (commits: ReadonlyArray<Authored>) =>
  [
    ...Map.groupBy(
      // Git has the newest first, also of those from one second.
      commits.toReversed().sort((a, b) => a.at - b.at),
      ({ subject }) => plainSubject(subject),
    ),
  ].flatMap(([subject, copies]) => {
    const found: Array<{ commit: Commit; subject: string; ticket: string | null }> = []
    for (const same of Map.groupBy(copies, ({ at }) => at).values()) {
      const [first] = same
      const ticket = same.find(({ ticket }) => ticket !== null)?.ticket ?? null
      const isMarked = same.every((copy) => copy.subject !== subject)
      const isKnown = found.some((one) => one.ticket === ticket) || (isMarked && ticket === null && found.length > 0)
      if (first && !isKnown) found.push({ commit: first.commit, subject, ticket })
    }
    return found
  })

/** What the user wrote in a repo, wherever it is by now. Nothing for a folder without one. */
const authoredIn = Effect.fnUntraced(function* (cwd: string, { from, to }: Span) {
  const { stdout: email } = yield* tryGit(['config', 'user.email'], { cwd })
  const { code, stdout: worktrees } = yield* tryGit(['worktree', 'list', '--porcelain', '-z'], { cwd })
  if (email.trim() === '' || code !== 0) return []
  // No branch leads to these.
  const detached = parseWorktrees(worktrees).flatMap(({ branch, commit }) =>
    branch === null && /[1-9a-f]/.test(commit) ? [commit] : [],
  )
  const which = ['--branches', '--remotes', ...new Set(detached)]
  const whose = ['--no-mailmap', '--fixed-strings', '--regexp-ignore-case', `--author=<${email.trim()}>`]
  const log = (...options: ReadonlyArray<string>) =>
    git(
      [
        ...['-c', 'log.showSignature=false', 'log', '-z', '--encoding=UTF-8', '--no-merges', ...whose],
        // By when they were committed, which is never before they were written. Git stops looking there.
        ...[`--since=${Math.floor(from / 1000)}`, ...options, '--'],
      ],
      { cwd, timeout: TIMEOUT },
    )
  const main = yield* defaultBranch(cwd)
  // Every branch leads to these, so that none of them says what they were for.
  const shared = main === null ? '' : yield* log('--format=%H', '--first-parent', main)
  const authored = yield* log('--format=%H%n%at%n%S%n%s', ...which)
  return parseAuthored(authored, new Set(shared.split('\0'))).filter(({ at }) => at >= from && at < to)
})

/** What answers `ReportRpc`. */
export const reportHandlers = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const exec = yield* Exec
  const threads = yield* Threads
  const gitHub = makeGitHub()
  const workspace = Stream.runHead(threads.workspace).pipe(Effect.map(Option.getOrThrow))

  const talkedIn = Effect.fnUntraced(function* ({ from, to }: Span) {
    const { threads } = yield* workspace
    // A fork has copies of what was said in the chat it was made from, which was there first. That one
    // has copies of what was said in the fork once it is merged, with the fork's name before theirs.
    const rows = yield* sql<{ id: string }>`SELECT threadId AS id FROM items
      WHERE at >= ${from} AND at < ${to} AND NOT EXISTS (
        SELECT 1 FROM items AS first JOIN threads AS older ON older.id = first.threadId
        WHERE first.at = items.at AND first.id = items.id
          AND older.rowid < (SELECT rowid FROM threads WHERE id = items.threadId)
      ) AND NOT EXISTS (
        SELECT 1 FROM items AS first
        WHERE first.at = items.at AND items.id = first.threadId || '/' || first.id
      )
      GROUP BY threadId ORDER BY min(at)`.pipe(Effect.orDie)
    const talked = rows.flatMap(({ id }) => threads.find((thread) => thread.id === id) ?? [])
    return yield* Effect.forEach(
      talked,
      ({ id: threadId, projectId, title, worktree }) =>
        Effect.gen(function* () {
          // The project's own folder has another branch by now, or later.
          const head = worktree && (yield* readHead(worktree.path))
          const branch = lastBranch(head || null, worktree?.branch)
          const ticket = (branch === null ? null : ticketIn(branch)) ?? ticketIn(title)
          return { projectId, threadId, title, ticket }
        }),
      { concurrency: 8 },
    )
  })
  const Used = Schema.Array(Schema.Struct({ projectId: Schema.String, ...TokenUse.fields }))
  const used = ({ from, to }: Span) =>
    sql`SELECT projectId, sum(input) AS input, sum(cached) AS cached, sum(output) AS output, sum(cost) AS cost
      FROM token_usage WHERE at >= ${from} AND at < ${to} GROUP BY projectId`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Used)),
      Effect.orDie,
    )

  return ReportRpc.of({
    ReadWork: Effect.fnUntraced(
      function* (span) {
        const { projects } = yield* workspace
        const problems: Array<string> = []
        const [authored, chats, tokens] = yield* Effect.all(
          [
            Effect.forEach(
              projects,
              ({ id, name, path }) =>
                id === SCRATCH
                  ? Effect.succeed([])
                  : Effect.catch(authoredIn(path, span), ({ message }) => {
                      problems.push(`${name}: ${message}`)
                      return Effect.succeed([])
                    }),
              { concurrency: 4 },
            ),
            talkedIn(span),
            used(span),
          ],
          { concurrency: 'unbounded' },
        )
        /** Two projects can be of one repo. */
        const known = new Set<Commit>()
        const all = projects.map(({ id: projectId }, at): ProjectWork => {
          const own = (authored[at] ?? []).filter(({ commit }) => !known.has(commit))
          for (const { commit } of own) known.add(commit)
          const use = tokens.find((one) => one.projectId === projectId)
          return {
            projectId,
            commits: withoutCopies(own),
            chats: chats.filter((chat) => chat.projectId === projectId),
            tokens: use ? { input: use.input, cached: use.cached, output: use.output, cost: use.cost } : null,
          }
        })
        return {
          projects: all.filter(({ chats, commits, tokens }) => commits.length + chats.length > 0 || tokens !== null),
          problems,
        }
      },
      Effect.provideService(Exec, exec),
    ),

    ReadWorkedOn: Effect.fnUntraced(
      function* (span) {
        const { projects } = yield* workspace
        const problems = new Set<string>()
        const cut: Array<ProjectId> = []
        const found = yield* Effect.forEach(
          projects.filter(({ id }) => id !== SCRATCH),
          ({ id: projectId, path }) =>
            gitHub.workedOn(path, span).pipe(
              Effect.map(({ found, isCut }) => {
                if (isCut) cut.push(projectId)
                return found.map((one): WorkedOn => ({ projectId, ...one }))
              }),
              Effect.catch((error) => {
                // Many projects have nothing to do with GitHub, or with git.
                if (error._tag === 'GitHubError' && error.reason !== 'noRepo') problems.add(error.message)
                return Effect.succeed([])
              }),
            ),
          { concurrency: 4 },
        )
        return {
          found: [
            ...new Map(
              found
                .flat()
                .toReversed()
                .map((one) => [one.url, one]),
            ).values(),
          ].toReversed(),
          cut,
          problems: [...problems],
        }
      },
      Effect.provideService(Exec, exec),
    ),
  })
})
