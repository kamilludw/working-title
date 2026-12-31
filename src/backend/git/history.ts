import { Effect } from 'effect'
import { Commit } from '../../shared/rpc/git.ts'
import type { CommitDetails, LoggedCommit, NamedCommit, Ref, Stash } from '../../shared/rpc/history.ts'
import { readCommitted } from './changes.ts'
import { git, tryGit } from './git.ts'

export const PAGE = 100
/** Following a file through a big repo takes long. */
const TIMEOUT = 120_000
/** Not ours, which keep how files were before a message, nor what other tools hide. */
const REFS = [
  '--decorate=full',
  ...['heads', 'remotes', 'tags'].map((kind) => `--decorate-refs=refs/${kind}/*`),
  '--decorate-refs-exclude=refs/remotes/*/HEAD',
]

const KINDS: ReadonlyArray<readonly [string, Ref['kind']]> = [
  ['refs/heads/', 'branch'],
  ['refs/remotes/', 'remote'],
  ['tag: refs/tags/', 'tag'],
]
/** What `%D` says. No name of a ref has a space in it. */
const refsIn = (text: string) =>
  text.split(', ').flatMap((name): ReadonlyArray<Ref> => {
    const [prefix, kind] = KINDS.find(([prefix]) => name.startsWith(prefix)) ?? []
    return prefix !== undefined && kind !== undefined ? [{ name: name.slice(prefix.length), kind }] : []
  })

/** What `git log -z --name-status --format=%H%n%an%n%at%n%D%n%s` says. */
export const parseLog = (output: string): ReadonlyArray<Omit<LoggedCommit, 'unpushed'>> => {
  const commits: Array<Omit<LoggedCommit, 'unpushed'>> = []
  for (const part of output.split('\0')) {
    const [, hash, author = '', at, refs = '', subject = ''] =
      /^\n?([0-9a-f]{40,64})\n([^\n]*)\n(\d+)\n([^\n]*)\n([^\n]*)$/.exec(part) ?? []
    const last = commits.at(-1)
    if (hash !== undefined)
      commits.push({
        commit: Commit.make(hash),
        author,
        at: Number(at) * 1000,
        refs: refsIn(refs),
        subject,
        path: null,
      })
    // After its status, and its older name if it has one.
    else if (last && part.trim() !== '') commits[commits.length - 1] = { ...last, path: part }
  }
  return commits
}

export const findCommits = Effect.fnUntraced(function* (root: string, hashes: ReadonlyArray<string>) {
  // Without any, git shows the newest one.
  if (hashes.length === 0) return []
  const how = ['--no-walk=unsorted', '--ignore-missing', '--no-show-signature', '--format=%H %at %s']
  const output = yield* git(['log', ...how, '--stdin'], { cwd: root, input: `${hashes.join('\n')}\n` })
  return output.split('\n').flatMap((line): ReadonlyArray<NamedCommit> => {
    const [, hash, at, subject = ''] = /^([0-9a-f]{40,64}) (\d+) (.*)$/.exec(line) ?? []
    return hash === undefined ? [] : [{ commit: Commit.make(hash), at: Number(at) * 1000, subject }]
  })
})

/** By name, the one new branches go to first. */
const readRemotes = (root: string) =>
  Effect.map(git(['remote', '-v'], { cwd: root }), (output) => {
    const remotes = new Map(
      output.split('\n').flatMap((line) => {
        const [, name, url] = /^(.+?)\t(.+) \(fetch\)/.exec(line) ?? []
        return name !== undefined && url !== undefined ? [[name, url] as const] : []
      }),
    )
    const origin = remotes.get('origin')
    return [...(origin === undefined ? [] : [origin]), ...remotes.values()]
  })

/** The commits up to `tip` that no remote has. Those of pull requests from forks are in `refs/pull`. */
const unpushed = Effect.fnUntraced(function* (root: string, tip: string, remotes: ReadonlyArray<string>) {
  if (remotes.length === 0) return new Set<string>()
  const output = yield* git(['rev-list', tip, '--not', '--remotes', '--glob=refs/pull/*'], { cwd: root })
  return new Set(output.split('\n'))
})

/** `folder` can be anywhere in the repo, and `path` starts there. */
export const listCommits = Effect.fnUntraced(function* (
  folder: string,
  { path, skip, tip }: { readonly path: string | null; readonly skip: number; readonly tip: Commit },
) {
  // With `--follow`, git also counts the commits it doesn't show as skipped.
  const [skipped, extra] = path === null ? [skip, 0] : [0, skip]
  const page = [`--max-count=${extra + PAGE + 1}`, `--skip=${skipped}`]
  const format = ['-z', '--no-show-signature', '--format=%H%n%an%n%at%n%D%n%s', ...REFS]
  const [output, waiting] = yield* Effect.all(
    [
      git(
        ['log', ...page, ...format, ...(path === null ? [tip, '--'] : ['--follow', '--name-status', tip, '--', path])],
        {
          cwd: folder,
          env: { GIT_LITERAL_PATHSPECS: '1' },
          timeout: TIMEOUT,
        },
      ),
      Effect.flatMap(readRemotes(folder), (remotes) => unpushed(folder, tip, remotes)),
    ],
    { concurrency: 2 },
  )
  const commits = parseLog(output).slice(extra)
  return {
    commits: commits.slice(0, PAGE).map((it): LoggedCommit => ({ ...it, unpushed: waiting.has(it.commit) })),
    more: commits.length > PAGE,
  }
})

/** The address of a commit on GitHub, from that of a remote. Null when the remote is something else. */
export const gitHubUrl = (remote: string, commit: string) => {
  const [, host = '', repo] =
    /^(?:[a-z+]+:\/\/)?(?:[^@/]*@)?([^:/]+)(?::\d+(?=\/))?[:/]\/*([^/]+\/[^/]+?)(?:\.git)?\/*$/i.exec(remote) ?? []
  if (repo === undefined) return null
  // `github.com-work` is how people name a second account in their SSH settings.
  const site = /^(ssh\.)?github\.com(-[\w-]+)?$/i.test(host) ? 'github.com' : host
  return /(^|\.)github\.|\.ghe\.com$/i.test(site) ? `https://${site}/${repo}/commit/${commit}` : null
}

const parentsOf = (text: string) => text.split(' ').flatMap((hash) => (hash === '' ? [] : [Commit.make(hash)]))

export const readCommit = Effect.fnUntraced(function* (root: string, commit: Commit, isStash: boolean) {
  const format = '--format=%P%n%an%n%ae%n%at%n%D%n%B'
  const [output, remotes] = yield* Effect.all(
    [
      git(['log', '--max-count=1', '--no-show-signature', format, ...REFS, commit, '--'], { cwd: root }),
      readRemotes(root),
    ],
    { concurrency: 2 },
  )
  const [hashes = '', author = '', email = '', at, refs = '', ...message] = output.split('\n')
  const [parent = null, , untracked] = parentsOf(hashes)
  const url = remotes.map((remote) => gitHubUrl(remote, commit)).find((it) => it !== null) ?? null
  const [waiting, groups] = yield* Effect.all(
    [
      isStash ? Effect.succeed(new Set<string>()) : unpushed(root, commit, remotes),
      Effect.all([
        readCommitted(root, { _tag: 'InCommit', commit, parent }),
        // Git keeps the new files of a stash in a commit of their own, its third parent.
        ...(isStash && untracked ? [readCommitted(root, { _tag: 'InCommit', commit: untracked, parent: null })] : []),
      ]),
    ],
    { concurrency: 2 },
  )
  return {
    ...{ commit, author, email, at: Number(at) * 1000, refs: refsIn(refs), message: message.join('\n').trim() },
    unpushed: waiting.has(commit),
    url: isStash || waiting.has(commit) ? null : url,
    groups: groups.filter(({ files }) => files.length > 0),
  } satisfies CommitDetails
})

/** What `git stash list -z --format=%H%n%at%n%gs` says. */
export const parseStashes = (output: string) =>
  output.split('\0').flatMap((entry): ReadonlyArray<Stash> => {
    const [, commit, at, unnamed, branch = '', text = ''] =
      /^([0-9a-f]{40,64})\n(\d+)\n(WIP on|On) (.*?): (.*)$/s.exec(entry) ?? []
    if (commit === undefined) {
      // `git stash store` takes any text.
      const [hash, time, ...rest] = entry.split('\n')
      return hash ? [{ commit: Commit.make(hash), at: Number(time) * 1000, branch: '', name: rest.join(' ') }] : []
    }
    return [{ commit: Commit.make(commit), at: Number(at) * 1000, branch, name: unnamed === 'On' ? text : null }]
  })

export const listStashes = (root: string) =>
  Effect.map(
    // Fails before the first commit, and then there are none.
    tryGit(['stash', 'list', '-z', '--no-show-signature', '--format=%H%n%at%n%gs'], { cwd: root }),
    ({ stdout }) => parseStashes(stdout),
  )
