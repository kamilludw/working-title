import { Effect } from 'effect'
import type { LostTests } from '../../shared/pullRequest.ts'
import { isTestFile } from '../../shared/testFile.ts'
import { git } from '../git/git.ts'

const SKIPS = /\.skip\(|\bxit\(|\bxdescribe\(|@pytest\.mark\.skip\b|\bt\.Skip\(/
/** A command can't have more names than so many. */
const MOST = 1_000

export const NONE_LOST: LostTests = { deleted: [], skipped: [] }

/** The changed test files, by what `git diff -M --name-status -z` says. For a moved one both paths. */
const testsIn = (names: string) => {
  const fields = names.split('\0')
  const all: Array<{ readonly isGone: boolean; readonly paths: ReadonlyArray<string> }> = []
  for (let at = 0; at < fields.length - 1; ) {
    const status = fields[at] ?? ''
    const count = /^[RC]/.test(status) ? 2 : 1
    all.push({ isGone: status === 'D', paths: fields.slice(at + 1, at + 1 + count) })
    at += 1 + count
  }
  return all.filter(({ paths }) => paths.some(isTestFile))
}

/** The lines that skip a test and are new, by a diff without the lines around: one that only moved isn't. */
export const skippedIn = (diff: string): LostTests['skipped'] => {
  const added: Array<{ readonly path: string; readonly line: number; readonly text: string }> = []
  const removed: Array<string> = []
  let path: string | null = null
  let line = 0
  let isHeader = true
  for (const text of diff.split('\n')) {
    const start = /^@@ -\S+ \+(\d+)/.exec(text)?.[1]
    if (text.startsWith('diff --git ')) {
      isHeader = true
      path = null
    } else if (start !== undefined) {
      isHeader = false
      line = Number(start)
    } else if (isHeader) path = /^\+\+\+ b\/(.+?)\t?$/.exec(text)?.[1] ?? path
    else if (text.startsWith('+')) {
      if (path !== null && isTestFile(path) && SKIPS.test(text)) added.push({ path, line, text: text.slice(1).trim() })
      line += 1
    } else if (text.startsWith('-')) removed.push(text.slice(1).trim())
  }
  return added.flatMap(({ line, path, text }) => {
    const at = removed.indexOf(text)
    if (at === -1) return [{ path, line }]
    removed.splice(at, 1)
    return []
  })
}

/** The tests that a branch deletes or skips, by its commits since it left `start`. Nothing when git can't tell. */
export const readLostTests = Effect.fnUntraced(
  function* (start: string, branch: string, cwd: string) {
    const diff = ['diff', '-M', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative']
    const range = `${start}...refs/heads/${branch}`
    const tests = testsIn(yield* git([...diff, '--name-status', '-z', range, '--'], { cwd }))
    if (tests.length === 0) return NONE_LOST
    const paths = tests.flatMap(({ paths }) => paths).slice(0, MOST)
    const lines = ['-U0', '--inter-hunk-context=0', '--src-prefix=a/', '--dst-prefix=b/', range, '--']
    const text = yield* git(
      ['-c', 'core.quotePath=false', ...diff, ...lines, ...paths.map((path) => `:(top,literal)${path}`)],
      { cwd },
    )
    return {
      deleted: tests.flatMap(({ isGone, paths }) => (isGone ? paths : [])),
      skipped: skippedIn(text),
    } satisfies LostTests
  },
  Effect.orElseSucceed(() => NONE_LOST),
)
