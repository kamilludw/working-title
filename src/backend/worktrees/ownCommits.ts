import { Effect } from 'effect'
import { git, tryGit } from '../git/git.ts'

/** What starts commands as soon as an agent starts, without a question. */
export const FILES = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.codex/config.toml']

export const RAW = ['--raw', '--no-abbrev', '--no-renames']
/** The content of a file before and after each commit that `--raw` tells of. */
export const changesIn = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) => {
    const [, before, after, path] = /^:\d+ \d+ (\w+) (\w+) \w+\t(.*)$/.exec(line) ?? []
    return before === undefined || after === undefined || path === undefined ? [] : [{ before, after, path }]
  })

/** In the repo's own config, which no commit can change: what the logs said of branches and worktrees that are gone. */
const KEPT = 'hearthside.own'
const readKept = (cwd: string) =>
  Effect.map(tryGit(['config', '--local', '-z', '--get-all', KEPT], { cwd }), ({ stdout }) =>
    stdout.split('\0').filter(Boolean),
  )

/** The words of git itself. With `rebase (pick): `, `cherry-pick: ` and the like, others' words follow. */
const MADE_HERE = /^(?:(?:commit(?: \((?:initial|merge)\))?|revert): |(?:merge|pull)\b[^:(]*: Merge made by )/

/** By git's logs of this Mac: anybody can make up an author. What others made comes in by fetching, not by these. */
export const ownCommits = Effect.fnUntraced(function* (top: string) {
  const kept = (yield* readKept(top)).map((note) => note.split(' '))
  const own = new Set(kept.map(([commit = '']) => commit))
  const steps = kept.flatMap(([, before, after, ...path]) =>
    before === undefined || after === undefined ? [] : [{ before, after, path: path.join(' ') }],
  )
  const amended: Array<{ readonly commit: string; readonly of: string }> = []
  for (const which of ['--branches', 'HEAD']) {
    const args = ['log', '--walk-reflogs', '--no-show-signature', '--format=%H %gD %gs', which, '--']
    const moves = (yield* tryGit(args, { cwd: top })).stdout.split('\n').flatMap((line) => {
      const [, commit, ref, what] = /^(\w+) (.+?)@\{.*?\} (.*)$/.exec(line) ?? []
      return commit === undefined || what === undefined ? [] : [{ commit, ref, what }]
    })
    for (const [at, { commit, ref, what }] of moves.entries()) {
      const before = moves[at + 1]
      // It can be of somebody else's commit.
      if (what.startsWith('commit (amend): ')) {
        if (before?.ref === ref && before !== undefined) amended.push({ commit, of: before.commit })
      } else if (MADE_HERE.test(what)) own.add(commit)
    }
  }
  // The oldest first, as one can be amended again.
  for (const { commit, of } of amended.reverse()) if (own.has(of)) own.add(commit)
  return { commits: own, steps }
})
export type Own = Effect.Success<ReturnType<typeof ownCommits>>

/**
 * Before a branch or worktree goes, as git's log of it goes too. The changes are kept as well, as git throws the commits
 * themselves away after a while.
 */
export const keepOwn = Effect.fnUntraced(
  function* (folder: string) {
    const { commits } = yield* ownCommits(folder)
    if (commits.size === 0) return
    const kept = new Set(yield* readKept(folder))
    // Of a merge only what neither side had, which is no step from one version to the next.
    const args = ['log', ...RAW, '-c', '--format=%H', '--no-walk', '--ignore-missing', '--stdin', '--']
    const paths = FILES.map((file) => `:(top,icase,glob)**/${file}`)
    const text = yield* git([...args, ...paths], { cwd: folder, input: [...commits].join('\n') })
    for (const [commit = '', ...lines] of text.split(/^(?=[0-9a-f]{40,}$)/m).map((part) => part.split('\n'))) {
      if (!lines.some((line) => line.startsWith(':'))) continue
      const steps = changesIn(lines).map(({ after, before, path }) => `${commit} ${before} ${after} ${path}`)
      for (const note of steps.length > 0 ? steps : [commit])
        if (!kept.has(note)) yield* git(['config', '--local', '--add', KEPT, note], { cwd: folder })
    }
  },
  (kept) => Effect.ignore(kept),
)
