import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { Effect } from 'effect'
import { matchIn } from '../../shared/edits.ts'
import { Rejected } from '../../shared/rejected.ts'
import { MAX_MATCHES } from '../../shared/replace.ts'
import type { SearchFolder, SearchMatch, SearchOptions, SearchResult } from '../../shared/rpc/files.ts'
import { tryGit } from '../git/git.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { realGit } from '../realGit.ts'
import { rejected } from './files.ts'
import { toRead } from './paths.ts'

const START = '\x1b[31m'
const END = '\x1b[m'
/** Only the matches get a colour, whatever the user chose for their terminal. */
const COLOURS = ['filename', 'lineNumber', 'separator', 'selected', 'context'].flatMap((part) => [
  '-c',
  `color.grep.${part}=`,
])

/** A line of `git grep -n -z --color`. Null for anything else it says. */
export const parseMatch = (output: string): SearchMatch | null => {
  const [path, line, marked] = output.split('\0', 3)
  if (path === undefined || line === undefined || marked === undefined) return null
  let text = ''
  const ranges: Array<[number, number]> = []
  for (const [index, part] of marked.replace(/\r$/, '').split(START).entries()) {
    const [match = '', rest] = part.split(END, 2)
    if (index > 0 && rest !== undefined) ranges.push([text.length, text.length + match.length])
    text += match + (rest ?? '')
  }
  return matchIn(path, Number(line), text, ranges)
}

export const search = Effect.fn('files.search')(function* (
  root: string,
  folder: SearchFolder,
  query: string,
  options: SearchOptions,
) {
  if (query === '') return { matches: [], capped: false }
  // Git would look for each line on its own.
  if (/[\0\n]/.test(query)) return yield* new Rejected({ message: 'Search for one line at a time.' })
  // Where a link leads: git doesn't follow it, and that is how pnpm fills `node_modules`.
  const cwd = yield* Effect.tryPromise({ try: () => toRead(root, folder.path), catch: rejected(folder.path) })
  const env = yield* yield* LoginEnv
  const inGit = (yield* tryGit(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0
  const args = [
    '--no-pager',
    ...['-c', 'core.quotePath=false', '-c', 'color.grep.match=red', '-c', 'color.grep.matchSelected=red', ...COLOURS],
    ...['grep', '--color=always', '--no-column', '--no-full-name', '--no-heading', '--no-break', '-n', '-z', '-I'],
    ...(folder.ignored
      ? ['--no-index']
      : inGit
        ? ['--untracked', '--no-recurse-submodules']
        : ['--no-index', '--exclude-standard']),
    ...(options.matchCase ? [] : ['-i']),
    ...(options.wholeWord ? ['-w'] : []),
    options.regex ? '-P' : '-F',
    ...['-e', query, '--', '.'],
    ...(inGit || folder.ignored ? [] : [':(exclude,glob)**/node_modules/**']),
  ]
  // In C, git takes a letter such as `ø` for two, and doesn't know its capital.
  return yield* Effect.callback<SearchResult, Rejected>((resume) => {
    const child = spawn(realGit(env), args, { cwd, env: { ...env, LC_ALL: 'en_US.UTF-8' }, timeout: 60_000 })
    const matches: Array<SearchMatch> = []
    let [rest, said] = ['', '']
    const finish = (result: Effect.Effect<SearchResult, Rejected>) => {
      child.kill()
      resume(result)
    }
    const add = (line: string) => {
      const match = parseMatch(line)
      if (match) matches.push({ ...match, path: join(folder.path, match.path) })
      return matches.length < MAX_MATCHES
    }
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      const lines = (rest + chunk).split('\n')
      rest = lines.pop() ?? ''
      if (matches.length < MAX_MATCHES && !lines.every(add)) finish(Effect.succeed({ matches, capped: true }))
    })
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      said += chunk
    })
    child.on('error', (error) => finish(new Rejected({ message: `git could not be started: ${error.message}` })))
    child.on('close', (code, signal) => {
      // 1 means that nothing was found.
      if (code === 0 || code === 1) finish(Effect.succeed({ matches, capped: false }))
      else if (signal) finish(new Rejected({ message: 'The search took too long.' }))
      else finish(new Rejected({ message: said.trim().replace(/^fatal: (?:command line, |-e option, )?/, '') }))
    })
    return Effect.sync(() => child.kill())
  })
})
