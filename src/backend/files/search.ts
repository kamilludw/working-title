import { spawn } from 'node:child_process'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { MAX_MATCHES } from '../../shared/replace.ts'
import type { SearchMatch, SearchOptions, SearchResult } from '../../shared/rpc/files.ts'
import { tryGit } from '../git/git.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { realGit } from '../realGit.ts'

const MAX_TEXT = 300
/** How much of a long line is shown before its first match. */
const LEAD = 40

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
  const indent = text.length - text.trimStart().length
  const first = ranges[0]?.[0] ?? 0
  const from = first - indent > MAX_TEXT / 2 ? first - LEAD : Math.min(indent, first)
  const lead = from > indent ? '…' : ''
  const shown = lead + text.slice(from, from + MAX_TEXT)
  const shift = (at: number) => Math.min(at - from + lead.length, shown.length)
  return {
    path,
    line: Number(line),
    text: shown,
    ranges: ranges.map(([a, b]) => [shift(a), shift(b)] as const).filter(([a, b]) => a < b),
  }
}

export const search = Effect.fn('files.search')(function* (cwd: string, query: string, options: SearchOptions) {
  if (query === '') return { matches: [], capped: false }
  // Git would look for each line on its own.
  if (/[\0\n]/.test(query)) return yield* new Rejected({ message: 'Search for one line at a time.' })
  const env = yield* yield* LoginEnv
  const inGit = (yield* tryGit(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0
  const args = [
    '--no-pager',
    ...['-c', 'core.quotePath=false', '-c', 'color.grep.match=red', '-c', 'color.grep.matchSelected=red', ...COLOURS],
    ...['grep', '--color=always', '--no-column', '--no-full-name', '--no-heading', '--no-break', '-n', '-z', '-I'],
    ...(inGit ? ['--untracked', '--no-recurse-submodules'] : ['--no-index', '--exclude-standard']),
    ...(options.matchCase ? [] : ['-i']),
    ...(options.wholeWord ? ['-w'] : []),
    options.regex ? '-P' : '-F',
    ...['-e', query, '--', '.'],
    ...(inGit ? [] : [':(exclude,glob)**/node_modules/**']),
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
      if (match) matches.push(match)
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
