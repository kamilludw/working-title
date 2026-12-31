import { Effect } from 'effect'
import type { Proposal } from '../../shared/pullRequest.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { Exec } from '../Exec.ts'
import { commitAt, git, tryGit } from '../git/git.ts'
import { NONE_LOST, readLostTests } from './lostTests.ts'

/** The branch in a folder, and where pushing takes it. */
export interface Branch {
  readonly name: string
  readonly remote: string
  /** `owner/name` of the repo there, in small letters. Null when its address isn't like that. */
  readonly repo: string | null
  /** Set when `gh pr checkout` made it from a pull request the user can't push to. */
  readonly pullRequest: number | null
}
/** What git's configuration says about remotes and branches. Can contain passwords: never show it. */
export type RemoteConfig = ReadonlyMap<string, string>

export const readRemotes = (cwd: string) =>
  tryGit(['config', '-z', '--get-regexp', '^(remote|branch)\\.'], { cwd }).pipe(
    Effect.map(
      ({ stdout }): RemoteConfig =>
        new Map(
          stdout
            .split('\0')
            .filter((entry) => entry !== '')
            .map((entry) => {
              const end = entry.indexOf('\n')
              return end === -1 ? [entry, ''] : [entry.slice(0, end), entry.slice(end + 1)]
            }),
        ),
    ),
  )

export const remotesIn = (config: RemoteConfig) =>
  [...config].flatMap(([key, url]) => {
    const name = /^remote\.(.+)\.url$/s.exec(key)?.[1]
    return name === undefined ? [] : [{ name, repo: repoIn(url) }]
  })

/** `owner/name` in the address of a repo. */
export const repoIn = (url: string) => {
  const [, owner, name] = /([^/:]+)\/([^/]+?)(?:\.git)?\/*$/.exec(url) ?? []
  return owner && name ? `${owner}/${name}`.toLowerCase() : null
}

/** `baseRepo` is the repo that pull requests go to. */
export const branchNamed = (name: string, config: RemoteConfig, baseRepo: string): Branch => {
  const remotes = remotesIn(config)
  const own = config.get(`branch.${name}.remote`)
  const remote =
    config.get(`branch.${name}.pushremote`) ??
    config.get('remote.pushdefault') ??
    // `.` follows another branch in this repo.
    (own === '.' ? undefined : own) ??
    (remotes.some((known) => known.name === 'origin') ? 'origin' : (remotes[0]?.name ?? 'origin'))
  const repo = repoIn(config.get(`remote.${remote}.pushurl`) ?? config.get(`remote.${remote}.url`) ?? remote)
  // A renamed repo still answers to the old name in the remote's address.
  const isBase = remotes.every((known) => known.repo === repo)
  const [, pull] = /^refs\/pull\/(\d+)\/head$/.exec(config.get(`branch.${name}.merge`) ?? '') ?? []
  return {
    name,
    remote,
    repo: isBase && remotes.length > 0 ? baseRepo : repo,
    pullRequest: pull === undefined ? null : Number(pull),
  }
}

/** Null when no branch is checked out. */
export const readBranch = Effect.fnUntraced(function* (cwd: string, config: RemoteConfig, baseRepo: string) {
  const { code, stdout } = yield* tryGit(['symbolic-ref', '-q', 'HEAD'], { cwd })
  // Not `--short`: that says `heads/x` when there is a tag `x` too.
  return code === 0 ? branchNamed(stdout.trim().replace(/^refs\/heads\//, ''), config, baseRepo) : null
})

const isPushed = Effect.fnUntraced(function* ({ name, remote }: Branch, cwd: string) {
  const [here, there] = yield* Effect.all(
    [commitAt(cwd, `refs/heads/${name}`), commitAt(cwd, `refs/remotes/${remote}/${name}`)],
    { concurrency: 2 },
  )
  return here !== null && here === there
})

/** The last commit of a branch, with what stays the same when it is rebased. */
export interface Tip {
  readonly oid: string
  readonly authoredAt: number
  readonly message: string
}
export const tipOf = Effect.fnUntraced(function* ({ name }: Branch, cwd: string) {
  const text = yield* git(['log', '-1', '--format=%H%x00%at%x00%B', `refs/heads/${name}`, '--'], { cwd })
  const [oid = '', authored, message = ''] = text.split('\0')
  return { oid, authoredAt: Number(authored) * 1000, message } satisfies Tip
})

/** Whether the branch has commits that `sha` lacks, also when it was rebased since. Null when `sha` isn't here. */
export const wentOnAfter = Effect.fnUntraced(function* (sha: string, { name }: Branch, cwd: string) {
  const [there, here] = yield* Effect.all([commitAt(cwd, sha), commitAt(cwd, `refs/heads/${name}`)])
  if (here === null) return false
  if (there === null) return null
  const { code } = yield* tryGit(['merge-base', '--is-ancestor', here, there], { cwd })
  return code === 1
})

/**
 * Whether the branch, which is checked out, has the commit `sha`, or had it: after an amend or rebase here, its copy on
 * the server is what is old. Null when git can't tell.
 */
export const hasOrHad = Effect.fnUntraced(function* (sha: string, branch: string, cwd: string) {
  const { code } = yield* tryGit(['merge-base', '--is-ancestor', sha, 'HEAD'], { cwd })
  if (code === 0) return true
  const past = yield* tryGit(['log', '--walk-reflogs', '--format=%H', `refs/heads/${branch}`, '--'], { cwd })
  if (past.stdout.trim() === '') return null
  if (past.stdout.split('\n').includes(sha)) return true
  if ((yield* commitAt(cwd, sha)) === null) return false
  // A shallow clone doesn't know what came before.
  const shallow = yield* tryGit(['rev-parse', '--is-shallow-repository'], { cwd })
  return code === 1 && shallow.stdout.trim() === 'false' ? false : null
})

/** `adplat-12-fix-login` becomes `ADPLAT-12: fix login`. */
export const titleFrom = (branch: string) => {
  const [, ticket, rest = ''] = /(?:^|[/.])([a-z][a-z0-9]*-\d+)(?:[-_.]([^/]*))?$/i.exec(branch) ?? []
  const words = (text: string) => text.replace(/[-_]+/g, ' ').trim()
  if (ticket) return [ticket.toUpperCase(), words(rest)].filter((part) => part !== '').join(': ')
  const title = words(branch.slice(branch.lastIndexOf('/') + 1))
  return title.charAt(0).toUpperCase() + title.slice(1)
}

export interface Commit {
  readonly subject: string
  readonly body: string
}

/** What the commits, oldest first, say about themselves. */
export const describe = (branch: string, commits: ReadonlyArray<Commit>, template: string | null) => {
  const [only] = commits.length === 1 ? commits : []
  return {
    title: only?.subject ?? titleFrom(branch),
    body: template ?? only?.body ?? commits.map(({ subject }) => `- ${subject}`).join('\n'),
  }
}

/** What a new pull request from `branch` to `base`, in the repo `baseRepo`, could be. */
export const propose = Effect.fnUntraced(function* (
  branch: Branch,
  {
    base,
    baseRepo,
    config,
    template,
  }: {
    readonly base: string
    readonly baseRepo: string
    readonly config: RemoteConfig
    readonly template: string | null
  },
  cwd: string,
): Effect.fn.Return<Proposal, Rejected, Exec> {
  const remote = remotesIn(config).find(({ repo }) => repo === baseRepo)?.name ?? branch.remote
  const start = (yield* commitAt(cwd, `refs/remotes/${remote}/${base}`)) ?? (yield* commitAt(cwd, `refs/heads/${base}`))
  const log = ['log', '--reverse', '--max-count=100', '--format=%s%x00%b%x00', `${start}..refs/heads/${branch.name}`]
  const [commits, status, bases, pushed, lostTests] = yield* Effect.all(
    [
      start === null ? Effect.succeed(null) : git([...log, '--'], { cwd }),
      git(['status', '--porcelain', '-z', '--no-renames'], { cwd }),
      git(
        [
          'for-each-ref',
          '--sort=-committerdate',
          '--count=200',
          '--format=%(refname:lstrip=3)',
          `refs/remotes/${remote}`,
        ],
        { cwd },
      ),
      isPushed(branch, cwd),
      start === null ? Effect.succeed(NONE_LOST) : readLostTests(start, branch.name, cwd),
    ],
    { concurrency: 4 },
  )
  const texts = (commits ?? '').split('\0')
  const parsed = Array.from({ length: Math.floor(texts.length / 2) }, (_, index) => ({
    subject: (texts[index * 2] ?? '').trim(),
    body: (texts[index * 2 + 1] ?? '').trim(),
  }))
  return {
    branch: branch.name,
    base,
    bases: bases.split('\n').filter((name) => name !== '' && name !== 'HEAD' && name !== branch.name),
    ...describe(branch.name, parsed, template),
    // Without the base here, only GitHub can tell.
    hasCommits: commits === null || parsed.length > 0,
    uncommitted: status.split('\0').filter((entry) => entry !== '').length,
    pushed,
    lostTests,
  }
})

const MAX_REASON = 600
/** The last lines of a long text, whole ones unless it is all in one. */
const endOf = (text: string) => {
  if (text.length <= MAX_REASON) return text
  const end = text.slice(-MAX_REASON)
  return end.slice(end.indexOf('\n') + 1)
}

/** Never forces: when GitHub has other commits, git says so and nothing happens. */
export const push = Effect.fnUntraced(function* (branch: Branch, cwd: string) {
  if (yield* isPushed(branch, cwd)) return
  const { code, stderr } = yield* tryGit(['push', '-u', '--', branch.remote, `refs/heads/${branch.name}`], {
    cwd,
    // The repo's own checks may run first.
    timeout: 15 * 60_000,
  })
  // The end says why. Before it can be everything those checks print.
  if (code !== 0) yield* new Rejected({ message: `Not pushed. ${endOf(stderr.trim())}`.trim() })
})
