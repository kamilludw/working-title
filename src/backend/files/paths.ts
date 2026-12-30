import { readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { Rejected } from '../../shared/rejected.ts'

/** Git's configuration can hold passwords, and its hooks run. */
const isGits = (path: string) => path.split(sep).some((part) => part.toLowerCase() === '.git')
const gits = () => new Rejected({ message: 'What belongs to git itself can’t be opened here.' })
const leaves = (path: string) => path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)
/** Whether `path` is `folder` or in it, links not followed. */
export const isInside = (folder: string, path: string) => !leaves(relative(folder, path))

/** Where `path` is, links not followed. Throws `Rejected` when that isn't in `root`. */
const locate = (root: string, path: string) => {
  const full = join(root, path)
  if (isAbsolute(path) || path.includes('\0') || leaves(relative(root, full)))
    throw new Rejected({ message: `${path} is outside this folder.` })
  if (isGits(relative(root, full))) throw gits()
  return full
}

/** Where to read `path`. A link may lead out of `root`: agents and tools follow it too. */
export const toRead = async (root: string, path: string) => {
  const real = await realpath(locate(root, path))
  if (isGits(relative(root, real))) throw gits()
  return real
}

/** Where to read a file by its absolute path. Not for one that the window names. */
export const toReadAnywhere = async (path: string) => {
  const real = await realpath(path)
  if (isGits(path) || isGits(real)) throw gits()
  return real
}

/** The real path of something that may not be there yet, in folders that may not be there yet, also where a link leads. */
const realOf = async (path: string, links = 0): Promise<string> => {
  try {
    return await realpath(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || dirname(path) === path) throw error
    const there = join(await realOf(dirname(path), links), basename(path))
    const target = await readlink(there).catch(() => null)
    if (target === null) return there
    // As many as macOS follows. It ends most circles itself, but not one through a folder that is missing.
    if (links === 32) throw new Rejected({ message: `There are too many links at ${there}.` })
    // Not put together with `join`: a `..` after a link starts from where that leads.
    return realOf(isAbsolute(target) ? target : `${dirname(there)}${sep}${target}`, links + 1)
  }
}

const inside = async (root: string, path: string, real: string) => {
  const from = relative(await realpath(root), real)
  if (leaves(from) || isGits(from))
    throw new Rejected({ message: `${path} is a link to somewhere outside this folder, so it can’t be changed here.` })
  return real
}

/** Where to write the text of `path`. */
export const toWrite = async (root: string, path: string) => inside(root, path, await realOf(locate(root, path)))

/** Where `path` can be added, moved or removed. When it is a link itself, this is the link. */
export const toChange = async (root: string, path: string) => {
  const full = locate(root, path)
  if (full === join(root, '.')) throw new Rejected({ message: 'This is the folder itself.' })
  return inside(root, path, join(await realOf(dirname(full)), basename(full)))
}
