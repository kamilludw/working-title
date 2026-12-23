import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Head } from '../../shared/rpc/worktrees.ts'

/** Where git keeps the state of a checkout: in the repo itself for the main one, elsewhere for the others. */
export const gitDirOf = async (folder: string) => {
  const path = join(folder, '.git')
  if ((await stat(path)).isDirectory()) return path
  return resolve(folder, (await readFile(path, 'utf8')).replace(/^gitdir: /, '').trim())
}

/** Reads files instead of asking git, as this runs all the time for many folders. */
export const readHead = async (folder: string): Promise<Head> => {
  const isThere = await stat(folder).then(
    (it) => it.isDirectory(),
    () => false,
  )
  if (!isThere) return { _tag: 'Gone' }
  const head = await gitDirOf(folder)
    .then((dir) => readFile(join(dir, 'HEAD'), 'utf8'))
    .catch(() => '')
  const name = /^ref: refs\/heads\/(.+)/.exec(head)?.[1]
  if (name !== undefined) return { _tag: 'Branch', name }
  return /^[0-9a-f]{40,}/.test(head) ? { _tag: 'Detached', commit: head.trim() } : { _tag: 'NoRepo' }
}
