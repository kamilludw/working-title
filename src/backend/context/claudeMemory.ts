import { constants } from 'node:fs'
import { copyFile, readdir, readFile, realpath, rename, stat, symlink, utimes } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { findMemory, memoryDirOf, repoRoot } from '../SharedContext.ts'
import { notThere } from '../worktrees/head.ts'
import { attempt, missing, replaceFile, saving } from './sharedDocs.ts'

const INDEX = 'MEMORY.md'

/** Where Claude keeps its own memory of a repo when it runs outside this app. */
export const claudeMemoryDir = (root: string) =>
  join(homedir(), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'), 'memory')

const notesIn = async (dir: string) =>
  ((await readdir(dir, { withFileTypes: true }).catch(missing)) ?? [])
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== INDEX)
    .map(({ name }) => name)

const missingNotes = async (from: string, to: string) => {
  const ours = new Set(await notesIn(to))
  return (await notesIn(from)).filter((name) => !ours.has(name))
}

/** Claude's notes that the shared memory has no file for. */
export const missingClaudeNotes = (from: string, to: string) =>
  attempt("read Claude's memory", () => missingNotes(from, to))

const readIndex = async (dir: string) => (await readFile(join(dir, INDEX), 'utf8').catch(missing)) ?? ''

/** Adds the lines of another index that link to these notes. */
const addLines = async (dir: string, index: string, names: ReadonlyArray<string>) => {
  const lines = index.split('\n').filter((line) => names.some((name) => line.includes(`](${name})`)))
  if (lines.length === 0) return
  const before = (await readIndex(dir)).trimEnd()
  await replaceFile(join(dir, INDEX), `${[...(before === '' ? [] : [before]), ...lines].join('\n')}\n`)
}

/** Copies the notes that `to` has no file for, with their lines in the index. */
export const bringNotes = (from: string, to: string) =>
  attempt('copy the notes', async () => {
    const names = await missingNotes(from, to)
    // Never over a note an agent writes at this moment.
    for (const name of names)
      await copyFile(join(from, name), join(to, name), constants.COPYFILE_EXCL).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
    await addLines(to, await readIndex(from), names)
  }).pipe(saving.withPermit)

const readDated = async (path: string) => {
  const text = await readFile(path, 'utf8').catch(missing)
  return text === null || text.trim() === '' ? null : { text, at: (await stat(path)).mtime }
}
/** Copies a file unless the one that is there is newer. An older one is kept under a name that isn't a note's. */
const bringNewer = async (from: string, to: string) => {
  const [theirs, ours] = await Promise.all([readDated(from), readDated(to)])
  if (theirs === null || theirs.text === ours?.text || (ours && ours.at >= theirs.at)) return
  if (ours) await copyFile(to, `${to}.${ours.at.getTime()}.old`)
  await replaceFile(to, theirs.text)
  // Or else a copy would seem newer than a note that was changed since.
  await utimes(to, theirs.at, theirs.at)
}

/** Joins two memories of one project: it may have been at `to` before. */
const joinMemory = async (from: string, to: string) => {
  const indexes = await Promise.all([from, to].map(readIndex))
  for (const name of [INDEX, ...(await notesIn(from))]) await bringNewer(join(from, name), join(to, name))
  // Both may have notes that the newer index doesn't know.
  for (const index of indexes) {
    const known = await readIndex(to)
    await addLines(
      to,
      index,
      (await notesIn(to)).filter((name) => !known.includes(`](${name})`)),
    )
  }
}

/**
 * Makes the memory of the repo `before` lead to `to`, that of `root`, for all that still knows the old place: a worktree that git has not repaired, or an agent
 * that was started before. The old folder stays under another name. Not when the old repo is still there: it only lost
 * a project to another one, and keeps its own memory.
 */
const leadTo = (before: string, root: string, to: string) =>
  attempt('bring the notes along', async () => {
    const from = memoryDirOf(before)
    // Another project in the same repo moved already.
    if ((await realpath(from).catch(missing)) === to) return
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
