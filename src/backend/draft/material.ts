import { lstat, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Commit } from '../../shared/rpc/git.ts'
import { ticketIn } from '../../shared/ticket.ts'
import { foldersUpwards } from '../claude/skills.ts'
import { isBinary, MAX_FILE_SIZE, parseDiff, readStatus } from '../git/changes.ts'
import { ownIndex } from '../git/checkpoints.ts'
import { fileIn } from '../git/diff.ts'
import { commitAt, git, tryGit } from '../git/git.ts'
import { type Change, type Conventions, isTelling, rulesIn, shorten } from './prompt.ts'

/** Files to name, and files to show. */
const MAX_NAMED = 200
const MAX_SHOWN = 80

/** Null when it is gone, no plain file, too long or binary. */
const textOf = Effect.fnUntraced(function* (root: string, path: string) {
  const at = yield* fileIn(root, path)
  return yield* Effect.promise(async () => {
    try {
      const { size, ...found } = await lstat(at).then((it) => ({ size: it.size, isFile: it.isFile() }))
      if (!found.isFile || size > MAX_FILE_SIZE) return null
      const content = await readFile(at)
      return isBinary(content) ? null : content.toString()
    } catch {
      return null
    }
  })
})

/** What the user and the project tell every agent, the most general first. */
export const readRules = (folder: string) =>
  Effect.promise(async () => {
    const paths = [
      join(homedir(), '.agents/AGENTS.md'),
      ...foldersUpwards(folder)
        .reverse()
        .flatMap((dir) => ['AGENTS.md', 'CLAUDE.md'].map((name) => join(dir, name))),
    ]
    const texts = await Promise.all(paths.map((path) => readFile(path, 'utf8').catch(() => '')))
    // Often one is a link to the other.
    return [...new Set(texts.map((text) => text.trim()).filter(Boolean))].join('\n\n')
  })

/** The tracked files that match, whatever capitals they have. */
const tracked = (root: string, patterns: ReadonlyArray<string>) =>
  git(['ls-files', '-z', '--', ...patterns.map((pattern) => `:(icase,glob)${pattern}`)], { cwd: root }).pipe(
    Effect.map((files) => files.split('\0').filter(Boolean)),
  )
/** The first of those that has a text. */
const firstText = Effect.fnUntraced(function* (root: string, patterns: ReadonlyArray<string>) {
  for (const path of yield* tracked(root, patterns)) {
    const text = yield* textOf(root, path)
    if (text !== null) return text
  }
  return ''
})
const places = (name: string) => [name, `.github/${name}`, `docs/${name}`]

/** `from` is the branch whose commits set the example. */
export const readConventions = Effect.fnUntraced(function* (root: string, from: string, branch: string | null) {
  const [log, guide, config] = yield* Effect.all(
    [
      // Fails before the first commit.
      tryGit(['log', '-15', '--no-merges', '--no-show-signature', '--format=%s', '--end-of-options', from, '--'], {
        cwd: root,
      }),
      firstText(root, places('contributing.md')),
      firstText(root, ['commitlint.config.*', '.commitlintrc', '.commitlintrc.*']),
    ],
    { concurrency: 3 },
  )
  return {
    subjects: log.code === 0 ? log.stdout.split('\n').filter(Boolean) : [],
    ticket: branch === null ? null : ticketIn(branch),
    rules: [rulesIn(guide), config.slice(0, 2_000)].filter(Boolean).join('\n\n'),
  } satisfies Conventions
})

export const readTemplate = (root: string) =>
  firstText(root, [...places('pull_request_template.md'), '.github/pull_request_template/*.md'])

/** `what` is what `git diff` compares. */
const readChange = Effect.fnUntraced(function* (
  root: string,
  what: ReadonlyArray<string>,
  untracked: ReadonlyArray<string>,
) {
  const options = ['-M', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty']
  // `git diff` would lock the user's.
  const env = yield* ownIndex(root)
  const files = parseDiff(
    yield* git(['diff', '--raw', '--numstat', '-z', ...options, ...what, '--'], { cwd: root, env }),
  )
  const telling = files.filter(({ from, path }) => isTelling(path) && (from === null || isTelling(from)))
  const shown = telling.slice(0, MAX_SHOWN).flatMap(({ from, path }) => (from === null ? [path] : [from, path]))
  const diff =
    shown.length === 0
      ? ''
      : yield* git(['diff', '--no-color', '-U2', ...options, ...what, '--', ...shown], {
          cwd: root,
          env: { ...env, GIT_LITERAL_PATHSPECS: '1' },
        })
  const added = yield* Effect.forEach(
    untracked.filter(isTelling).slice(0, MAX_SHOWN),
    (path) =>
      Effect.map(textOf(root, path), (text) =>
        text === null ? '' : `diff --git a/${path} b/${path}\nnew file\n${text.trimEnd().replace(/^/gm, '+')}\n`,
      ),
    { concurrency: 8 },
  )
  const names = [
    ...files.map(({ from, lines, path, status }) =>
      [status, from === null ? path : `${from} -> ${path}`, lines && `+${lines.added} -${lines.removed}`]
        .filter(Boolean)
        .join(' '),
    ),
    ...untracked.map((path) => `added ${path}`),
  ]
  const more = names.length - MAX_NAMED
  return {
    files: [...names.slice(0, MAX_NAMED), ...(more > 0 ? [`and ${more} more`] : [])].join('\n'),
    diff: shorten(diff + added.join('')),
  } satisfies Change
}, Effect.scoped)

/** What a commit would change. `all` and `amend` as in `Commit`. */
export const readCommit = Effect.fnUntraced(function* (root: string, amend: Commit | null, all: boolean) {
  const { conflicted, untracked } = yield* readStatus(root)
  if (conflicted.length > 0) return yield* new Rejected({ message: 'Solve the conflicts first.' })
  const parent = yield* tryGit(['rev-parse', '--verify', '--quiet', amend === null ? 'HEAD' : `${amend}^`], {
    cwd: root,
  })
  // Before the first commit there is nothing, which git knows by the hash of an empty folder.
  const from =
    parent.code === 0
      ? parent.stdout.trim()
      : (yield* git(['hash-object', '-t', 'tree', '--stdin'], { cwd: root })).trim()
  const change = yield* readChange(root, [...(all ? [] : ['--cached']), from], all ? untracked : [])
  return change.files === '' ? yield* new Rejected({ message: 'There is nothing to commit.' }) : change
})

/** What the branch has that `base`, the name of a branch, lacks. */
export const readBranchChange = Effect.fnUntraced(function* (root: string, base: string) {
  const known = yield* Effect.filter(
    [`refs/remotes/origin/${base}`, `refs/remotes/upstream/${base}`, `refs/heads/${base}`],
    (ref) => Effect.map(commitAt(root, ref), (commit) => commit !== null),
  )
  const [ref] = known
  if (ref === undefined) return yield* new Rejected({ message: `There is no branch ${base} here. Fetch first.` })
  const start = (yield* git(['merge-base', ref, 'HEAD'], { cwd: root })).trim()
  const commits = yield* git(['log', '--reverse', '-50', '--no-show-signature', '--format=%B', `${ref}..HEAD`, '--'], {
    cwd: root,
  })
  if (commits.trim() === '') return yield* new Rejected({ message: `Nothing is committed yet that ${base} lacks.` })
  return { ref, start, commits: commits.trim().slice(0, 8_000), change: yield* readChange(root, [start, 'HEAD'], []) }
})
