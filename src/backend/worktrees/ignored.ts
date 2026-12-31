import type { Stats } from 'node:fs'
import { lstat, readdir, readFile, readlink } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import { MOST_COUNTED, MOST_OWN, type OwnIgnored } from '../../shared/rpc/worktrees.ts'
import { git } from '../git/git.ts'

const TIMEOUT = 120_000
/** The most that is compared for one worktree. More counts as another content. */
const MAX_FILES = 20_000
/** The most that is read for it. For the rest its size and time decide, which a clone has as well. */
const MAX_BYTES = 200 * 1024 * 1024

const MADE = ['node_modules', '.venv', 'venv', 'dist', 'build', 'target', 'coverage', '.next', '.turbo', '.DS_Store']
/** Whether a tool makes it again, by its name alone. */
export const canBeMadeAgain = (path: string) =>
  path.split('/').some((part) => MADE.includes(part) || /(cache|cache__|\.tsbuildinfo)$/.test(part))

type Left = { files: number; bytes: number }
const isSame = async (one: string, a: Stats, other: string, b: Stats, left: Left) => {
  if (a.isSymbolicLink() && b.isSymbolicLink()) return (await readlink(one)) === (await readlink(other))
  if (!a.isFile() || !b.isFile() || a.size !== b.size) return false
  left.bytes -= a.size
  if (left.bytes < 0) return a.mtimeMs === b.mtimeMs
  const [mine, theirs] = await Promise.all([readFile(one), readFile(other)])
  return mine.equals(theirs)
}

/** What a file, link or folder has that isn't the same in the `other` one, null when there is none. Fails when it can't be read. */
const countOwn = async (one: string, other: string | null, left: Left): Promise<Omit<OwnIgnored, 'path'>> => {
  const a = await lstat(one)
  const b = other === null || --left.files < 0 ? null : await lstat(other).catch(() => null)
  if (!a.isDirectory())
    return { files: other !== null && b && (await isSame(one, a, other, b, left)) ? 0 : 1, repo: false }
  let [files, repo] = [0, false]
  // Sorted, so that a repo is found before its files are too many.
  for (const name of (await readdir(one)).sort()) {
    const own = await countOwn(join(one, name), other !== null && b?.isDirectory() ? join(other, name) : null, left)
    if (name === '.git') repo ||= own.files > 0
    else {
      files += own.files
      repo ||= own.repo
    }
    if (files > MOST_COUNTED) break
  }
  return { files: Math.min(files, MOST_COUNTED + 1), repo }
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
  const own: Array<OwnIgnored> = []
  for (const name of ignored) {
    if (canBeMadeAgain(name)) continue
    // One that can't be read is told of, without a number.
    const found = yield* Effect.promise(() => countOwn(join(path, name), join(project, name), left).catch(() => null))
    if (found && found.files === 0 && !found.repo) continue
    if (own.push({ path: name, ...(found ?? { files: 0, repo: false }) }) === MOST_OWN) break
  }
  return own
})
