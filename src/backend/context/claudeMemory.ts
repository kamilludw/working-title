import { constants } from 'node:fs'
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rename,
  stat,
  symlink,
  utimes,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { findMemory, memoryDirOf, repoRoot } from '../SharedContext.ts'
import { notThere } from '../worktrees/head.ts'
import { attempt, DELETED, missing, replaceFile, saving } from './sharedDocs.ts'

const INDEX = 'MEMORY.md'

/** Where Claude keeps its own memory of a repo when it runs outside this app. */
export const claudeMemoryDir = (root: string) =>
  join(homedir(), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')

const notesIn = async (dir: string) =>
  ((await readdir(dir, { withFileTypes: true }).catch(missing)) ?? [])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== INDEX)
    .map(({ name }) => name)

const deletedIn = async (dir: string) =>
  ((await readFile(join(dir, DELETED), 'utf8').catch(missing)) ?? '').split('\n').filter(Boolean)

const missingNotes = async (from: string, to: string) => {
  const known = new Set([...(await notesIn(to)), ...(await deletedIn(to))])
  return (await notesIn(from)).filter((name) => !known.has(name))
}

/** Claude's notes that the shared memory has no file for, except those deleted there. */
export const missingClaudeNotes = (from: string, to: string) =>
  attempt("read Claude's memory", () => missingNotes(from, to))

const readIndex = async (dir: string) => (await readFile(join(dir, INDEX), 'utf8').catch(missing)) ?? ''

/** Adds the lines of another index that link to these notes, except to those that have one here. */
const addLines = async (dir: string, index: string, names: ReadonlyArray<string>) => {
  const before = (await readIndex(dir)).trimEnd()
  const links = names.map((name) => `](${name})`).filter((link) => !before.includes(link))
  const lines = index.split('\n').filter((line) => links.some((link) => line.includes(link)))
  if (lines.length === 0) return
  await replaceFile(join(dir, INDEX), `${[...(before === '' ? [] : [before]), ...lines].join('\n')}\n`)
}

/** Copies the missing notes to `to`, with their lines in the index. */
export const bringNotes = (from: string, to: string) =>
  attempt('copy the notes', async () => {
    const names = await missingNotes(from, to)
    // First, as a note that is missing is brought by the next click, and a line that is missing never.
    await addLines(to, await readIndex(from), names)
    // Never over a note an agent writes at this moment.
    for (const name of names)
      await copyFile(join(from, name), join(to, name), constants.COPYFILE_EXCL).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
  }).pipe(saving.withPermit)

/** By their paths. Not what an older file was kept as, nor what is hidden, such as a file that is being written. */
const filesIn = async (dir: string) =>
  ((await readdir(dir, { withFileTypes: true, recursive: true }).catch(missing)) ?? [])
    .filter((entry) => !entry.isDirectory() && !entry.name.endsWith('.old'))
    .map(({ name, parentPath }) => relative(dir, join(parentPath, name)))
    .filter((path) => !/(^|\/)\./.test(path))

/** Null when there is none, and for a blank one unless that counts too. */
const readDated = async (path: string, blankCounts = false) => {
  const info = await stat(path).catch(missing)
  if (!info?.isFile()) return null
  const text = await readFile(path).catch(missing)
  if (text === null || (!blankCounts && text.toString().trim() === '')) return null
  return { text, at: info.mtime, mode: info.mode }
}

/** Copies a file unless the one that is there is newer. An older one is kept under a name that isn't a note's. */
const bringNewer = async (from: string, to: string) => {
  const isNew = (await lstat(to).catch(missing)) === null
  const link = isNew ? await readlink(from).catch(() => null) : null
  if (link !== null) {
    await mkdir(dirname(to), { recursive: true })
    return await symlink(link, to)
  }
  // Has no room for a file, which stays in the old folder.
  if ((await stat(to).catch(missing))?.isDirectory()) return
  // An empty file that isn't a note may say something by being there.
  const [theirs, ours] = await Promise.all([readDated(from, isNew && !from.endsWith('.md')), readDated(to)])
  if (theirs === null || ours?.text.equals(theirs.text) || (ours && ours.at >= theirs.at)) return
  if (ours) await copyFile(to, `${to}.${ours.at.getTime()}.old`)
  await replaceFile(to, theirs.text, theirs.mode)
  // Or else a copy would seem newer than a note that was changed since.
  await utimes(to, theirs.at, theirs.at)
}

/** A file where this one has a folder, or a link that leads nowhere: it stays in the old folder. */
const unlessInTheWay = (error: NodeJS.ErrnoException | Rejected) => {
  if (error instanceof Rejected || ['ENOTDIR', 'EEXIST', 'ENOENT', 'ELOOP'].includes(error.code ?? '')) return
  throw error
}

/** Joins two memories of one project: it may have been at `to` before. */
const joinMemory = async (from: string, to: string) => {
  const indexes = await Promise.all([from, to].map(readIndex))
  for (const name of await filesIn(from)) await bringNewer(join(from, name), join(to, name)).catch(unlessInTheWay)
  // Both may have notes that the newer index doesn't know.
  for (const index of indexes) await addLines(to, index, await filesIn(to)).catch(unlessInTheWay)
  const known = new Set(await deletedIn(to))
  const deleted = (await deletedIn(from)).filter((name) => !known.has(name))
  if (deleted.length === 0) return
  await mkdir(to, { recursive: true })
  await appendFile(join(to, DELETED), deleted.map((name) => `${name}\n`).join(''))
}

/**
 * Makes the memory of the repo `before` lead to `to`, that of `root`, for all that still knows the old place: a worktree that git has not repaired, or an agent
 * that was started before. The old folder stays under another name. Not when the old repo is still there: it only lost
 * a project to another one, and keeps its own memory.
 */
const leadTo = (before: string, root: string, to: string) =>
  attempt('bring the notes along', async () => {
    const named = memoryDirOf(before)
    const real = await realpath(named).catch(missing)
    // Another project in the same repo moved already.
    if (real === to) return
    // A link from an earlier move leads to the folder that the others know. One of the user's own leads elsewhere.
    const isOurs = real !== null && dirname(real) === (await realpath(dirname(named)))
    const from = isOurs ? real : named
    await joinMemory(from, to)
    const still = await realpath(before).catch(notThere)
    // The same one when only its capitals changed.
    if (still !== null && still !== (await realpath(root))) return
    const kept = `${from}.${Date.now()}.old`
    const isThere = (await rename(from, kept).catch(missing)) !== null
    await symlink(to, from).catch(async (error) => {
      if (isThere) await rename(kept, from)
      throw error
    })
    // Again, for a note that was written meanwhile.
    await joinMemory(kept, to)
  }).pipe(saving.withPermit)

/** Where `root` was before `from` became `to`: what both end with didn't change. A submodule's root isn't above it. */
const rootBefore = (root: string, from: string, to: string) => {
  const [before, after] = [from.split(sep), to.split(sep)]
  while (before.length > 0 && before.at(-1) === after.at(-1)) {
    before.pop()
    after.pop()
  }
  const now = after.join(sep)
  return `${root}${sep}`.startsWith(`${now}${sep}`) ? `${before.join(sep)}${root.slice(now.length)}` : root
}

/** The memory is kept by the path of the repo, so that of a project that is somewhere else now moves too. */
export const moveMemory = Effect.fnUntraced(
  function* (from: string, to: string) {
    const root = yield* repoRoot(to)
    yield* leadTo(rootBefore(root, from, to), root, yield* findMemory(to))
  },
  Effect.mapError(({ message }) => new Rejected({ message })),
)
