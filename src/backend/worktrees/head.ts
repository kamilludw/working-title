import { access, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { Effect } from 'effect'
import type { Head } from '../../shared/rpc/worktrees.ts'
import { Exec } from '../Exec.ts'

/** Where git keeps the state of a checkout: in the repo itself for the main one, elsewhere for the others. */
export const gitDirOf = async (folder: string) => {
  const path = join(folder, '.git')
  if ((await stat(path)).isDirectory()) return path
  return resolve(folder, (await readFile(path, 'utf8')).replace(/^gitdir: /, '').trim())
}

/**
 * The top of the repo that a folder is in, or else the folder itself. A repo of the home folder doesn't count: it is
 * for settings, and what else lies there belongs to no project.
 */
export const topOf = async (folder: string) => {
  const home = homedir()
  for (let at = folder; at !== home && at !== dirname(at); at = dirname(at))
    if (await stat(join(at, '.git')).catch(() => null)) return at
  return folder
}

/** For a file that may be missing. Not for one that can't be read just now. */
export const notThere = (error: NodeJS.ErrnoException) => {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
  throw error
}

/** The folder that the state at `gitDir` shares with other worktrees, null when it shares nothing. */
export const sharedGitDir = (gitDir: string) =>
  readFile(join(gitDir, 'commondir'), 'utf8').then((path) => resolve(gitDir, path.trim()), notThere)

/** Of a repo that keeps its branches in tables (reftable). The file is only there for programs that look for a repo. */
const STAND_IN = 'ref: refs/heads/.invalid'
/** Whether only git can read where the branches of the checkout at `gitDir` are, and its own marks such as REVERT_HEAD. */
export const hasTables = (gitDir: string) =>
  readFile(join(gitDir, 'HEAD'), 'utf8').then(
    (text) => text.trim() === STAND_IN,
    () => false,
  )
/** Another one once something else is checked out in such a repo, or committed there. */
const tablesStamp = (gitDir: string) =>
  stat(join(gitDir, 'reftable/tables.list')).then(
    ({ ino, mtimeMs }) => `${ino} ${mtimeMs}`,
    () => null,
  )

/** In git's own folder for a worktree, so it goes with that, and no commit can bring or remove it. */
const FORK_MARK = 'hearthside-fork'
/** Remembers that a worktree has a stranger's code. Not in the main checkout, which is the user's whatever is in it now. */
export const markAsFork = async (folder: string) => {
  const dir = await gitDirOf(folder)
  if ((await sharedGitDir(dir)) !== null) await writeFile(join(dir, FORK_MARK), '')
}
/** Whether the code in a folder is a stranger's: nothing of it may run by itself there. */
export const isFromFork = (folder: string) =>
  gitDirOf(folder)
    .then((dir) => access(join(dir, FORK_MARK)))
    .then(
      () => true,
      () => false,
    )

/** Which snapshot a fork's worktree began with, kept in the same place. */
const START_MARK = 'hearthside-start'
export const markStart = async (folder: string, commit: string) =>
  writeFile(join(await gitDirOf(folder), START_MARK), commit)
export const beganWith = async (folder: string, commit: string) =>
  (await readFile(join(await gitDirOf(folder), START_MARK), 'utf8').catch(notThere)) === commit

/**
 * Another text once `folder` may have another branch, or git's configuration may say something else of it. Reads files,
 * as it is asked for all the time.
 */
export const headStamp = async (folder: string): Promise<string> => {
  const dir = await gitDirOf(folder).catch(() => null)
  if (dir === null) return folder === dirname(folder) ? '' : headStamp(dirname(folder))
  const shared = (await sharedGitDir(dir).catch(() => null)) ?? dir
  const [head, tables, changedAt] = await Promise.all([
    readFile(join(dir, 'HEAD'), 'utf8').catch(() => ''),
    tablesStamp(dir),
    stat(join(shared, 'config')).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    ),
  ])
  return `${changedAt} ${tables} ${head}`
}

/**
 * Whether git in a folder below `top` could take that, or one between, for a repository without files of its own, whose
 * config and hooks came with a commit. Also when a link leads out of `top`.
 */
export const mayHideRepo = async (top: string, folder: string) => {
  const [root, start] = await Promise.all([top, folder].map((path) => realpath(path).catch(() => null)))
  // Nothing runs in a folder that isn't there.
  if (!root || !start) return false
  if (relative(root, start).split('/')[0] === '..') return true
  for (let at = start; at !== root; at = dirname(at)) {
    // Git looks for this one first, and no commit can bring it.
    if (await stat(join(at, '.git')).catch(() => null)) return false
    // Not `stat`: a link that points nowhere will do for git.
    const head = await lstat(join(at, 'HEAD')).catch(() => null)
    if (head && !head.isDirectory()) return true
  }
  return false
}

/** What git said was checked out by its tables, by the folder with its state. */
const asked = new Map<string, { readonly stamp: string; readonly head: string }>()
/** The text that the file HEAD has in other repos. */
const askHead = Effect.fnUntraced(function* (dir: string) {
  const exec = yield* Exec
  const stamp = yield* Effect.promise(() => tablesStamp(dir))
  const last = asked.get(dir)
  if (last && last.stamp === stamp) return last.head
  const ask = (...args: ReadonlyArray<string>) => exec.run('git', [`--git-dir=${dir}`, ...args], { cwd: dir })
  const branch = yield* ask('symbolic-ref', '--quiet', 'HEAD')
  const head = branch.code === 0 ? `ref: ${branch.stdout}` : (yield* ask('rev-parse', '--verify', 'HEAD')).stdout
  if (stamp !== null && head !== '') asked.set(dir, { stamp, head })
  return head
})

/** Reads files instead of asking git where it can, as this runs all the time for many folders. */
export const readHead = Effect.fnUntraced(function* (folder: string): Effect.fn.Return<Head, never, Exec> {
  const isThere = yield* Effect.promise(() =>
    stat(folder).then(
      (it) => it.isDirectory(),
      () => false,
    ),
  )
  if (!isThere) return { _tag: 'Gone' }
  const dir = yield* Effect.promise(() => gitDirOf(folder).catch(() => null))
  if (dir === null) return { _tag: 'NoRepo' }
  const read = (name: string) => Effect.promise(() => readFile(join(dir, name), 'utf8').catch(() => ''))
  const head = (yield* Effect.promise(() => hasTables(dir)))
    ? yield* Effect.orElseSucceed(askHead(dir), () => '')
    : yield* read('HEAD')
  const name = /^ref: refs\/heads\/(.+)/.exec(head)?.[1]
  if (name !== undefined) return { _tag: 'Branch', name }
  if (!/^[0-9a-f]{40,}/.test(head)) return { _tag: 'NoRepo' }
  const note = (yield* read('rebase-merge/head-name')) || (yield* read('rebase-apply/head-name'))
  const rebasing = /^refs\/heads\/(.+)/.exec(note)?.[1]
  return { _tag: 'Detached', commit: head.trim(), ...(rebasing !== undefined && { rebasing }) }
})
