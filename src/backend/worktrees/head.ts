import { access, lstat, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import type { Head } from '../../shared/rpc/worktrees.ts'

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

/**
 * Another text once `folder` may have another branch, or git's configuration may say something else of it. Reads files,
 * as it is asked for all the time.
 */
export const headStamp = async (folder: string): Promise<string> => {
  const dir = await gitDirOf(folder).catch(() => null)
  if (dir === null) return folder === dirname(folder) ? '' : headStamp(dirname(folder))
  const shared = (await sharedGitDir(dir).catch(() => null)) ?? dir
  const [head, changedAt] = await Promise.all([
    readFile(join(dir, 'HEAD'), 'utf8').catch(() => ''),
    stat(join(shared, 'config')).then(
      ({ mtimeMs }) => mtimeMs,
      () => 0,
    ),
  ])
  return `${changedAt} ${head}`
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

/** Reads files instead of asking git, as this runs all the time for many folders. */
export const readHead = async (folder: string): Promise<Head> => {
  const isThere = await stat(folder).then(
    (it) => it.isDirectory(),
    () => false,
  )
  if (!isThere) return { _tag: 'Gone' }
  const dir = await gitDirOf(folder).catch(() => null)
  const read = (name: string) => (dir === null ? '' : readFile(join(dir, name), 'utf8').catch(() => ''))
  const head = await read('HEAD')
  const name = /^ref: refs\/heads\/(.+)/.exec(head)?.[1]
  if (name !== undefined) return { _tag: 'Branch', name }
  if (!/^[0-9a-f]{40,}/.test(head)) return { _tag: 'NoRepo' }
  const note = (await read('rebase-merge/head-name')) || (await read('rebase-apply/head-name'))
  const rebasing = /^refs\/heads\/(.+)/.exec(note)?.[1]
  return { _tag: 'Detached', commit: head.trim(), ...(rebasing !== undefined && { rebasing }) }
}
