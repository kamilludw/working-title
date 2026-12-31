import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { git } from '../git/git.ts'

const TIMEOUT = 120_000
/** The most that is compared for one worktree. More counts as another content. */
const MAX_FILES = 10_000
const MAX_BYTES = 200 * 1024 * 1024
/** The most that is told of. */
const MAX_TOLD = 100

const MADE = ['node_modules', '.venv', 'venv', 'dist', 'build', 'target', 'coverage', '.next', '.turbo', '.DS_Store']
/** Whether a tool makes it again, by its name alone. */
export const canBeMadeAgain = (path: string) =>
  path.split('/').some((part) => MADE.includes(part) || /(cache|cache__|\.tsbuildinfo)$/.test(part))

/** Whether two files, links or folders are the same, with all that is in them. Fails when either can't be read. */
const isSame = async (one: string, other: string, left: { files: number; bytes: number }): Promise<boolean> => {
  const [a, b] = await Promise.all([lstat(one), lstat(other)])
  if (--left.files < 0) return false
  if (a.isSymbolicLink() && b.isSymbolicLink()) return (await readlink(one)) === (await readlink(other))
  if (a.isDirectory() && b.isDirectory()) {
    for (const name of await readdir(one)) if (!(await isSame(join(one, name), join(other, name), left))) return false
    return true
  }
  if (!a.isFile() || !b.isFile() || a.size !== b.size) return false
  left.bytes -= a.size
  if (left.bytes < 0) return false
  const [mine, theirs] = await Promise.all([readFile(one), readFile(other)])
  return mine.equals(theirs)
}

/**
 * What git ignores in a worktree and only that has: neither made by a tool, nor the same in the project's folder. Git
 * deletes such files with a worktree without a word.
 */
export const listOwnIgnored = Effect.fnUntraced(function* (path: string, project: string) {
  const status = yield* git(
    ['status', '--porcelain', '-z', '--untracked-files=all', '--ignored=matching', '--ignore-submodules=all'],
    { cwd: path, timeout: TIMEOUT },
  )
  const ignored = status.split('\0').flatMap((entry) => (entry.startsWith('!! ') ? [entry.slice(3)] : []))
  const left = { files: MAX_FILES, bytes: MAX_BYTES }
  const own: Array<string> = []
  for (const name of ignored) {
    if (canBeMadeAgain(name)) continue
    const isThere = yield* Effect.promise(() => isSame(join(path, name), join(project, name), left).catch(() => false))
    if (!isThere && own.push(name) === MAX_TOLD) break
  }
  return own
})
