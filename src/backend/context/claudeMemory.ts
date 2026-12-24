import { constants } from 'node:fs'
import { copyFile, readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { findMemory, memoryDirOf, repoRoot } from '../SharedContext.ts'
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

/** Copies the notes that `to` has no file for, with their lines in the index. */
export const bringNotes = (from: string, to: string) =>
  attempt('copy the notes', async () => {
    const names = await missingNotes(from, to)
    // Never over a note an agent writes at this moment.
    for (const name of names)
      await copyFile(join(from, name), join(to, name), constants.COPYFILE_EXCL).catch((error) => {
        if (error.code !== 'EEXIST') throw error
      })
    const [theirs, ours] = await Promise.all(
      [from, to].map(async (dir) => (await readFile(join(dir, INDEX), 'utf8').catch(missing)) ?? ''),
    )
    const lines = (theirs ?? '').split('\n').filter((line) => names.some((name) => line.includes(`](${name})`)))
    if (lines.length === 0) return
    const before = (ours ?? '').trimEnd()
    await replaceFile(join(to, INDEX), `${[...(before === '' ? [] : [before]), ...lines].join('\n')}\n`)
  }).pipe(saving.withPermit, Effect.asVoid)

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

/** The memory is kept by the path of the repo, so a project that is somewhere else now gets a copy. */
export const moveMemory = Effect.fnUntraced(
  function* (from: string, to: string) {
    const root = yield* repoRoot(to)
    yield* bringNotes(memoryDirOf(rootBefore(root, from, to)), yield* findMemory(to))
  },
  Effect.mapError(({ message }) => new Rejected({ message })),
)
