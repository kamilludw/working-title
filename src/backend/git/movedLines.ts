import { Effect } from 'effect'
import { type Comparison, MAX_COUNTED } from '../../shared/rpc/git.ts'
import type { Lines, MovedLines } from '../../shared/rpc/parts.ts'
import { comparing } from './changes.ts'
import { indexSince, indexWith, ownIndex, paths } from './checkpoints.ts'
import { git } from './git.ts'

/** Fewer moved lines in one change may as well be two that were swapped, which can do something else now. */
const FEWEST = 3
/** All of them, as the user may have others. */
const COLOURS = {
  ...{ meta: 'normal', frag: 'normal', context: 'normal' },
  ...{ old: 'red', new: 'green', oldMoved: 'magenta', newMoved: 'cyan' },
}
const [REMOVED, ADDED] = ['\x1b[35m-', '\x1b[36m+']
const OPTIONS = [
  ...['-U0', '--inter-hunk-context=0', '--full-index', '-M', '--submodule=short', '--ignore-submodules=dirty'],
  ...['--no-ext-diff', '--no-textconv'],
  ...['--color=always', '--color-moved=blocks', '--color-moved-ws=allow-indentation-change'],
]

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/
const INDEX = /^index ([0-9a-f]+)\.\.([0-9a-f]+)/
/** Null for a side that isn't there. */
const idOf = (id = '') => (/^0+$/.test(id) ? null : id)

/** The moved lines among `count` of one side of a change, which begin at `at` in what git printed. */
const movedIn = (printed: ReadonlyArray<string>, at: number, count: number, start: number, mark: string) => {
  const runs: Array<{ from: number; to: number }> = []
  let moved = 0
  for (let line = 0; line < count; line++) {
    if (!printed[at + line]?.startsWith(mark)) continue
    moved++
    const [last, number] = [runs.at(-1), start - 1 + line]
    if (last?.to === number) last.to++
    else runs.push({ from: number, to: number + 1 })
  }
  return moved < FEWEST ? [] : runs
}

/** What `git diff` with those options says, for each file that has any. */
export const parseMoved = (output: string): ReadonlyArray<MovedLines> => {
  // It says so below a last line without an end, which would shift the lines that follow.
  const printed = output.split('\n').filter((line) => !line.startsWith('\\ '))
  const files: Array<{ before: string | null; after: string | null; removed: Array<Lines>; added: Array<Lines> }> = []
  for (let at = 0; at < printed.length; at++) {
    const line = printed[at] ?? ''
    const index = INDEX.exec(line)
    if (index) files.push({ before: idOf(index[1]), after: idOf(index[2]), removed: [], added: [] })
    const hunk = HUNK.exec(line)
    if (!hunk) continue
    const [, from, gone = '1', to, come = '1'] = hunk
    const [old, now] = [Number(gone), Number(come)]
    files.at(-1)?.removed.push(...movedIn(printed, at + 1, old, Number(from), REMOVED))
    files.at(-1)?.added.push(...movedIn(printed, at + 1 + old, now, Number(to), ADDED))
    // What is in a file is never taken for what git says about it.
    at += old + now
  }
  return files.filter(({ added, removed }) => added.length + removed.length > 0)
}

/** An index that also has the names of new files, as something may have been moved to one. */
const indexFor = Effect.fnUntraced(function* (root: string, comparison: Comparison) {
  switch (comparison._tag) {
    case 'Staged':
    case 'InCommit':
      return yield* ownIndex(root)
    case 'SinceMessage':
      return yield* indexSince({ commit: comparison.commit, root, leftOut: [] })
    case 'Unstaged':
    case 'SinceBase': {
      const untracked = paths(yield* git(['ls-files', '-oz', '--exclude-standard'], { cwd: root }))
      return yield* indexWith(root, untracked.length > MAX_COUNTED ? [] : untracked)
    }
  }
})

/** The lines that only moved, within a file or from one to another, also with another indentation. */
export const readMovedLines = Effect.fnUntraced(function* (root: string, comparison: Comparison) {
  const env = yield* indexFor(root, comparison)
  const colours = Object.entries(COLOURS).flatMap(([name, colour]) => ['-c', `color.diff.${name}=${colour}`])
  // Bigger files have no diff in the app.
  const settings = [...colours, '-c', 'core.bigFileThreshold=1m']
  const output = yield* git([...settings, 'diff', ...OPTIONS, ...comparing(comparison), '--'], { cwd: root, env })
  return parseMoved(output)
}, Effect.scoped)
