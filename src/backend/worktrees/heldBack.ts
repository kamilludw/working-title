import { realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { Effect } from 'effect'
import type { HeldBack } from '../../shared/rpc/worktrees.ts'
import { branchRef, git, tryGit } from '../git/git.ts'
import { defaultBranch, isStrange } from './repo.ts'

/** What starts commands as soon as an agent starts, without a question. */
const FILES = ['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', '.codex/config.toml']
/** In the repo's own config, which no commit can change: a version of a file that the user said yes to. */
const AGREED = 'hearthside.agreed'
const noted = ({ path, version }: HeldBack) => `${version} ${path}`

/** Where agents look for these files: in the folder and in those above it in the repo. Also what a link there leads to. */
const placesOf = async (top: string, prefix: string) => {
  const parts = prefix.split('/').filter(Boolean)
  const folders = ['', ...parts.map((_, at) => `${parts.slice(0, at + 1).join('/')}/`)]
  const paths = folders.flatMap((folder) => FILES.map((file) => folder + file))
  const real = await Promise.all(paths.map((path) => realpath(join(top, path)).catch(() => null)))
  const linked = real.flatMap((path) => (path === null ? [] : [relative(top, path)]))
  return [...new Set([...paths, ...linked.filter((path) => !path.startsWith('..'))])]
}

const RAW = ['--raw', '--no-abbrev', '--no-renames']
/** The content of a file before and after each commit that `--raw` tells of. */
const changesIn = (lines: ReadonlyArray<string>) =>
  lines.flatMap((line) => {
    const [, before, after] = /^:\d+ \d+ (\w+) (\w+) /.exec(line) ?? []
    return before === undefined || after === undefined ? [] : [{ before, after }]
  })

/** The words of git itself. With `rebase (pick): `, `cherry-pick: ` and the like, others' words follow. */
const MADE_HERE = /^(?:(?:commit(?: \((?:initial|merge)\))?|revert): |(?:merge|pull)\b[^:(]*: Merge made by )/

/** By git's logs of this Mac: anybody can make up an author. What others made comes in by fetching, not by these. */
const ownCommits = Effect.fnUntraced(function* (top: string) {
  const own = new Set<string>()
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
  return own
})

/** Whether each commit of the branch that changed the file was made on this Mac, or only repeats what those did. */
const isOwn = Effect.fnUntraced(function* (top: string, path: string, base: string, own: ReadonlySet<string>) {
  const log = (args: ReadonlyArray<string>, input = '') =>
    git(['log', ...RAW, '--format=%H', ...args, '--', `:(top,literal)${path}`], { cwd: top, input })
  const commits = (yield* log([`${base}..HEAD`])).split(/^(?=[0-9a-f]{40,}$)/m).filter(Boolean)
  const others = commits.map((text) => text.split('\n')).filter(([commit = '']) => !own.has(commit))
  if (others.length === 0) return true
  if (own.size === 0) return false
  const steps = changesIn((yield* log(['--no-walk', '--ignore-missing', '--stdin'], [...own].join('\n'))).split('\n'))
  // A rebase or a squash makes commits anew, of one step or of several.
  const leadsTo = (from: string, to: string) => {
    const reached = new Set([from])
    for (const one of reached) for (const { after, before } of steps) if (before === one) reached.add(after)
    return reached.has(to)
  }
  return others.every((lines) => {
    const changes = changesIn(lines)
    return changes.length > 0 && changes.every(({ after, before }) => leadsTo(before, after))
  })
})

/**
 * The files that would start commands with an agent in `folder`, and that somebody else changed on the branch there, as
 * far as the default branch doesn't have them so and the user didn't say yes. None where nobody can tell which branch
 * that is.
 */
const broughtIn = Effect.fnUntraced(function* (folder: string) {
  const at = yield* tryGit(['rev-parse', '--show-toplevel', '--show-prefix', '--verify', 'HEAD'], { cwd: folder })
  const [top = '', prefix = ''] = at.stdout.split('\n')
  if (at.code !== 0) return []
  const main = yield* defaultBranch(top)
  // Not by its short name, for which git takes a tag that is called the same.
  const base = main === null ? null : yield* branchRef(top, main)
  if (base === null) return []
  const places = yield* Effect.promise(() => placesOf(top, prefix))
  // The Mac finds `.Claude` too.
  const only = places.map((path) => `:(top,literal,icase)${path}`)
  const raw = yield* git(['diff', ...RAW, '-z', '--diff-filter=d', base, 'HEAD', '--', ...only], { cwd: top })
  const changed = [...raw.matchAll(/:\d+ \d+ \w+ (\w+) \w+\0([^\0]+)\0/g)].map(
    ([, version = '', path = '']): HeldBack => ({ path, version }),
  )
  if (changed.length === 0) return []
  const agreed = (yield* tryGit(['config', '--local', '-z', '--get-all', AGREED], { cwd: top })).stdout.split('\0')
  const open = changed.filter((file) => !agreed.includes(noted(file)))
  if (open.length === 0) return []
  const own = yield* ownCommits(top)
  return yield* Effect.filter(open, ({ path }) => Effect.map(isOwn(top, path, base, own), (is) => !is))
})

/** What an agent leaves out until the user says yes. Nothing where the code is a stranger's: there it always does. */
export const listHeldBack = Effect.fnUntraced(function* (folder: string) {
  return (yield* isStrange(folder)) ? [] : yield* broughtIn(folder)
})

/** The user's yes to these versions, and no others. */
export const agreeTo = Effect.fnUntraced(function* (folder: string, files: ReadonlyArray<HeldBack>) {
  for (const file of files) yield* git(['config', '--local', '--add', AGREED, noted(file)], { cwd: folder })
})

/**
 * Whose code an agent starts with. `changed`: the project's, but somebody else changed what starts commands by itself.
 * Then the agent leaves out the project's settings, instructions and skills, as with a stranger's, and only those.
 */
export type Whose = 'own' | 'changed' | 'strange'
const CAREFUL: ReadonlyArray<Whose> = ['own', 'changed', 'strange']
export const moreCareful = (one: Whose, other: Whose) => (CAREFUL.indexOf(one) > CAREFUL.indexOf(other) ? one : other)

/** For agents, which start in any folder. When git can't say, what was known before counts, or else the careful answer. */
export const whoseCode = (folder: string, before: Whose = 'strange') =>
  Effect.gen(function* () {
    if (yield* isStrange(folder)) return 'strange' as const
    return (yield* broughtIn(folder)).length > 0 ? ('changed' as const) : ('own' as const)
  }).pipe(Effect.orElseSucceed(() => before))
