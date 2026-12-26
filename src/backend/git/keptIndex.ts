import { rmSync } from 'node:fs'
import { copyFile, mkdtemp, readFile, rename, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Each takes as much room as the index it is of. */
const MAX_KEPT = 4

/** Git's list of new files: its mark, two sizes and the folder it is of. The mark alone could be part of a path. */
const NEW_FILES = /UNTR.{5,6}Location \//s

/** By the user's index, a copy of it in which git has noted since which files are unchanged. Nobody writes to it. */
const kept = new Map<string, { readonly stamp: string; readonly folder: string }>()
process.once('exit', () => {
  for (const { folder } of kept.values()) rmSync(folder, { recursive: true, force: true })
})

export const makeIndexFolder = () => mkdtemp(join(tmpdir(), 'hearthside-index-'))
export const removeIndexFolder = (folder: string) => rm(folder, { recursive: true, force: true })

/** Another one whenever something is staged or unstaged: git puts a new file in the place of the index. */
export const stampOf = (index: string) =>
  stat(index).then(
    ({ ctimeMs, ino, mtimeMs, size }) => `${ino} ${size} ${mtimeMs} ${ctimeMs}`,
    () => null,
  )

/** It has to look as old as it is: git only doubts files that changed in the same second as the index, or later. */
const copyAged = async (from: string, to: string) => {
  // Before the copy, or it could be the time of a newer one.
  const { mtime } = await stat(from)
  await copyFile(from, to)
  await utimes(to, mtime, mtime)
}

/** Copies the user's index `from`, if there is one. The copy may know of more files that they are unchanged. */
export const copyIndex = async (from: string, to: string) => {
  const last = kept.get(from)
  if (last && last.stamp === (await stampOf(from))) {
    const isCopied = await copyAged(join(last.folder, 'index'), to).then(
      () => true,
      // Another one took its place just now.
      () => false,
    )
    if (isCopied) return
  }
  await copyAged(from, to).catch(() => {})
}

/**
 * Takes the copy at `path` for the next ones, once nobody needs it. `stamp` is that of the user's index `of` before and
 * after the reading, which began at `began`. Without this, git would compare each file that only got another date at
 * every look, as it can't note that in the user's index.
 */
export const keepIndex = async (path: string, of: string, stamp: string, began: number) => {
  // Git had nothing to note.
  if ((await stat(path)).mtimeMs < began) return
  // Its list of new files is only right by the time of the index it came from.
  if (NEW_FILES.test(await readFile(path, 'latin1'))) return
  // Not when git wrote it: a file may have changed after git had read it, but in the same second.
  const second = Math.floor(began / 1000)
  await utimes(path, second, second)
  const folder = await makeIndexFolder()
  await rename(path, join(folder, 'index'))
  const last = kept.get(of)
  kept.delete(of)
  kept.set(of, { stamp, folder })
  const [oldest] = kept.size > MAX_KEPT ? kept : []
  if (oldest) kept.delete(oldest[0])
  for (const gone of [last, oldest?.[1]]) if (gone) await removeIndexFolder(gone.folder)
}
