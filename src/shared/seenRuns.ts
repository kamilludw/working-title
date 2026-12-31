import type { Item } from './domain.ts'
import { outcomeOf } from './hiddenFailure.ts'
import { nameSome } from './transcript.ts'

/** The newest run of a command that is worth a line. */
interface Run {
  readonly command: string
  readonly of: 'check' | 'tests' | 'errors'
  readonly passed: boolean
  readonly at: number
}
const MOST = 5
const LONGEST = 200

const shown = (command: string) => {
  const line = command.replace(/[\s`]+/g, ' ').trim()
  return `\`${line.length > LONGEST ? `${line.slice(0, LONGEST).toWellFormed()}…` : line}\``
}

/** The runs that count at the end: a later one of the same kind or command takes the place of an earlier one. */
const lastRuns = (items: ReadonlyArray<Item>) => {
  let runs: ReadonlyArray<Run> = []
  for (const [at, { content, status }] of items.entries()) {
    // The code is no longer what they ran on.
    if (content._tag === 'FilesRestored') runs = []
    if (content._tag !== 'Command' && content._tag !== 'Check') continue
    if (status !== 'completed' && status !== 'failed') continue
    const { command, output } = content
    const outcome = outcomeOf(command, output)
    const passed = status === 'completed'
    const isCheck = content._tag === 'Check'
    if (outcome?.tests) runs = runs.filter(({ of }) => of !== 'tests')
    if (isCheck) runs = runs.filter(({ of }) => of !== 'check')
    if (passed || outcome?.tests || outcome?.hasErrors) runs = runs.filter((run) => run.command !== command)
    if (isCheck) runs = [...runs, { command, of: 'check', passed, at }]
    // A line can fail by something else than its tests.
    else if (outcome?.tests === 'failed') runs = [...runs, { command, of: 'tests', passed: false, at }]
    else if (outcome?.hasErrors) runs = [...runs, { command, of: 'errors', passed: false, at }]
    else if (outcome?.tests && passed) runs = [...runs, { command, of: 'tests', passed, at }]
  }
  return runs
}

/** The files in `folder` that the agent changed in these items. */
const changedIn = (items: ReadonlyArray<Item>, folder: string) => [
  ...new Set(
    items.flatMap(({ content, status }) =>
      content._tag === 'FileChange' && status === 'completed'
        ? content.changes.flatMap(({ path }) => {
            if (!path.startsWith('/')) return [path]
            return path.startsWith(`${folder}/`) ? [path.slice(folder.length + 1)] : []
          })
        : [],
    ),
  ),
]

/**
 * What a reviewer should know of a chat's tests, type checks and linters, as far as their output says it: what failed
 * last, and what passed before more files in `folder` were changed. It names too few rather than a wrong one.
 */
export const seenRuns = (items: ReadonlyArray<Item>, folder: string): ReadonlyArray<string> =>
  lastRuns(items)
    .toSorted((a, b) => b.at - a.at)
    .flatMap(({ at, command, passed }) => {
      if (!passed) return [`${shown(command)} failed when it last ran.`]
      const changed = changedIn(items.slice(at), folder)
      return changed.length === 0
        ? []
        : [`${shown(command)} passed, but these files were changed after that: ${nameSome(changed)}.`]
    })
    .slice(0, MOST)
