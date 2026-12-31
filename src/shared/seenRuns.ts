import type { Item, ItemId } from './domain.ts'
import { outcomeOf } from './hiddenFailure.ts'
import { commandsIn } from './shellLine.ts'
import { itemsAfter, nameSome } from './transcript.ts'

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

const resolved = (at: string, to: string) => {
  const parts: Array<string> = []
  for (const part of (to.startsWith('/') ? to : `${at}/${to}`).split('/'))
    if (part === '..') parts.pop()
    else if (part !== '' && part !== '.') parts.push(part)
  return `/${parts.join('/')}`
}

/** Whether a line that began in `at` went outside `folder`, or where nobody can tell: that may be other code. */
const isElsewhere = (line: string, at: string, folder: string) => {
  const unquoted = line.replaceAll(`"${folder}"`, folder).replaceAll(`'${folder}'`, folder)
  const targets = commandsIn(unquoted).flatMap((command) => /^cd(?:\s+(.*))?$/.exec(command)?.slice(1) ?? [])
  let now = at
  for (const to of targets) {
    if (!to || /^[-~_]|\$/.test(to)) return true
    now = resolved(now, to)
    if (!`${now}/`.startsWith(`${folder}/`)) return true
  }
  return !`${now}/`.startsWith(`${folder}/`)
}

/** The runs that count at the end: a later one of the same kind or command takes the place of an earlier one. */
const lastRuns = (items: ReadonlyArray<Item>, folder: string) => {
  let runs: ReadonlyArray<Run> = []
  for (const [at, { content, status }] of items.entries()) {
    // The code is no longer what they ran on.
    if (content._tag === 'FilesRestored') runs = []
    if (content._tag !== 'Command' && content._tag !== 'Check') continue
    if (status !== 'completed' && status !== 'failed') continue
    const { command, output } = content
    if (content._tag === 'Command' && isElsewhere(command, content.cwd ?? folder, folder)) continue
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
 * last, and what passed before more files in `folder` were changed. It names too few rather than a wrong one. The chat
 * `cameAfter` an item to that folder.
 */
export const seenRuns = (all: ReadonlyArray<Item>, folder: string, cameAfter: ItemId | null): ReadonlyArray<string> => {
  const items = itemsAfter(all, cameAfter)
  return lastRuns(items, folder)
    .toSorted((a, b) => b.at - a.at)
    .flatMap(({ at, command, passed }) => {
      if (!passed) return [`${shown(command)} failed when it last ran.`]
      const changed = changedIn(items.slice(at), folder)
      return changed.length === 0
        ? []
        : [`${shown(command)} passed, but these files were changed after that: ${nameSome(changed)}.`]
    })
    .slice(0, MOST)
}
