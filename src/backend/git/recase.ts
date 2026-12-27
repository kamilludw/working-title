import { basename, dirname } from 'node:path'
import { Effect } from 'effect'
import { git, NO_HOOKS, tryGit } from './git.ts'

/**
 * Tells git that the file or folder at `from` is now at `to`, which differs only in capitals. On a disk that ignores
 * them git doesn't notice, and `git mv` can't do it for a folder. What is staged stays as it is.
 */
export const recase = Effect.fn('git.recase')(function* (from: string, to: string) {
  const options = { cwd: dirname(to) }
  const inRepo = yield* tryGit(['rev-parse', '--show-prefix'], options)
  if (inRepo.code !== 0) return
  const prefix = inRepo.stdout.replace(/\n$/, '')
  const old = prefix + basename(from).normalize()
  const listed = yield* git(
    ['--literal-pathspecs', 'ls-files', '--stage', '--full-name', '-z', '--', basename(from)],
    options,
  )
  const entries = listed
    .split('\0')
    .filter(Boolean)
    .map((line) => ({ about: line.slice(0, line.indexOf('\t')), path: line.slice(line.indexOf('\t') + 1) }))
  // A submodule also has its path in .gitmodules.
  if (entries.length === 0 || entries.some(({ about }) => about.startsWith('160000 '))) return
  const gone = entries.map(({ about, path }) => `0 ${about.split(' ')[1]}\t${path}\0`)
  const there = entries.map(
    ({ about, path }) => `${about}\t${prefix}${basename(to).normalize()}${path.slice(old.length)}\0`,
  )
  // The branch can be a stranger's.
  yield* git([...NO_HOOKS, 'update-index', '-z', '--index-info'], { ...options, input: [...gone, ...there].join('') })
})
