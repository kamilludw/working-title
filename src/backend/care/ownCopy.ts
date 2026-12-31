import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { Effect } from 'effect'
import type { BugFind, FileChange } from '../../shared/domain.ts'
import { Exec } from '../Exec.ts'
import { envFor, makeFolder, sealed } from '../examples/sandbox.ts'
import { QUIET } from '../git/checkpoints.ts'
import { git } from '../git/git.ts'
import { type Env, FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { sawPass, testLine } from '../terminal/testRuns.ts'

const TEST_TIME = 2 * 60_000
/** Of a test and a fix together, in characters. A bigger one is no small fix. */
const MOST = 100_000
const KINDS: Readonly<Record<string, FileChange['kind']>> = { A: 'add', D: 'delete' }

/**
 * A repo of its own with the files of a commit, in a folder that goes with the scope, and after a crash at the next start.
 * It reads the objects of the project's repo, so its history is there, but no branch, remote or index of the project is
 * within reach, and no list of worktrees has it.
 */
export const makeCopy = Effect.fnUntraced(function* (cwd: string, commit: string) {
  const folder = yield* makeFolder
  // What works in `inside` can't change what git goes by, or our own git would run whatever that says.
  const [gitDir, inside] = [join(folder, 'git'), join(folder, 'in')]
  const [repo, scratch] = [join(inside, 'repo'), join(inside, 'tmp')]
  const asked = [
    '--show-object-format',
    '--show-toplevel',
    '--show-prefix',
    '--git-path',
    'objects',
    '--git-path',
    'shallow',
  ]
  const [format, root = '', prefix = '', objects = '', shallow = ''] = (yield* git(
    ['rev-parse', '--path-format=absolute', ...asked],
    { cwd },
  )).split('\n')
  yield* Effect.promise(async () => {
    await mkdir(repo, { recursive: true })
    await mkdir(scratch)
  })
  const init = ['init', '-q', '--template=', `--object-format=${format}`, `--separate-git-dir=${gitDir}`, repo]
  yield* git([...QUIET, ...init], { cwd: folder })
  yield* Effect.promise(async () => {
    await mkdir(join(gitDir, 'objects/info'), { recursive: true })
    await writeFile(join(gitDir, 'objects/info/alternates'), `${objects}\n`)
    await copyFile(shallow, join(gitDir, 'shallow')).catch(() => {})
  })
  // Not by the `.git` in the folder, which may be another one by now. What Git LFS keeps elsewhere would be fetched.
  const env = { GIT_DIR: gitDir, GIT_WORK_TREE: repo, GIT_LFS_SKIP_SMUDGE: '1' }
  const own = (...args: ReadonlyArray<string>) => git([...QUIET, ...args], { cwd: repo, env, timeout: TEST_TIME })
  yield* own('checkout', '-q', '--detach', commit)
  const keep = Effect.andThen(own('add', '-A'), own('write-tree')).pipe(Effect.map((tree) => tree.trim()))
  /** Makes the files those of a tree, but for what git ignores. */
  const lay = (tree: string) => Effect.andThen(own('read-tree', '--reset', '-u', tree), own('clean', '-fdq'))

  const patchOf = Effect.fnUntraced(function* (from: string, to: string, path: string) {
    const text = yield* own('--literal-pathspecs', 'diff', '--no-renames', '--no-ext-diff', from, to, '--', path)
    const at = text.search(/^@@/m)
    return at < 0 ? { diff: '', lacksDiff: true as const } : { diff: text.slice(at).trimEnd() }
  })
  const changesBetween = Effect.fnUntraced(function* (from: string, to: string) {
    const fields = (yield* own('diff', '--no-renames', '--name-status', '-z', from, to)).split('\0')
    return fields.flatMap((path, at) =>
      at % 2 === 0 ? [] : [{ path, kind: KINDS[fields[at - 1] ?? ''] ?? ('update' as const) }],
    )
  })

  const run = Effect.fnUntraced(function* (test: string, extra: Env) {
    const { args, cwd, env, file } = yield* testLine(repo, {
      kind: 'test',
      path: test,
      tests: { _tag: 'All', names: [] },
    })
    // Not of the copy: direnv loads an `.envrc` only where the user has allowed it.
    const chosen = envFor(yield* yield* LoginEnv, yield* (yield* FolderEnv)(join(root, relative(repo, cwd))))
    const { code, stderr, stdout } = yield* (yield* Exec).run(
      '/usr/bin/sandbox-exec',
      ['-p', sealed(inside), file, ...args],
      { cwd, env: { ...chosen, ...extra, ...env, TMPDIR: scratch }, timeout: TEST_TIME, leavesNothing: true },
    )
    return { hasFailed: code !== 0, hasPassed: code === 0 && sawPass(test, `${stdout}\n${stderr}`) }
  })

  return {
    repo,
    /** The project's folder in it. */
    cwd: join(repo, prefix),
    /** For temporary files, next to it. */
    scratch,
    /** Everything as it is now: what is changed from here on is the agent's. */
    keep,
    /**
     * What was changed since `base`, if `test` is a new file among that which fails without the rest and passes with it.
     * Leaves the files as they were, with these changes for `git diff` and `git status`.
     */
    prove: Effect.fnUntraced(function* (base: string, test: string, env: Env = {}) {
      const fixed = yield* keep
      const changed = yield* changesBetween(base, fixed)
      const path = [join(repo, prefix), repo]
        .map((folder) => relative(repo, resolve(folder, test)))
        .find((path) => changed.some((it) => it.path === path && it.kind === 'add'))
      if (path === undefined || changed.length < 2) return null
      const changes = yield* Effect.forEach(changed, (it) =>
        Effect.map(patchOf(base, fixed, it.path), (patch): FileChange => ({ ...it, ...patch })),
      )
      if (changes.reduce((sum, { diff }) => sum + diff.length, 0) > MOST) return null
      if (!(yield* run(path, env)).hasPassed) return null
      yield* lay(base)
      yield* own('--literal-pathspecs', 'checkout', '-q', fixed, '--', path)
      if (!(yield* run(path, env)).hasFailed) return null
      yield* lay(fixed)
      yield* own('read-tree', base)
      return changes satisfies BugFind['changes']
    }),
  }
})
export type Copy = Effect.Success<ReturnType<typeof makeCopy>>
