import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { Effect } from 'effect'
import { matchIn } from '../../shared/edits.ts'
import { Rejected } from '../../shared/rejected.ts'
import { MAX_MATCHES, matcherFor } from '../../shared/replace.ts'
import type { SearchFolder, SearchMatch, SearchOptions, SearchResult } from '../../shared/rpc/files.ts'
import { tryGit } from '../git/git.ts'
import { LoginEnv } from '../LoginEnv.ts'
import { realGit } from '../realGit.ts'
import { rejected } from './files.ts'
import { toRead } from './paths.ts'
import { makeTimed } from './timed.ts'

/** How much of a line is looked at on each side of its first match, in bytes. It can be megabytes long. */
const AROUND = 2_000

const utf8 = (bytes: string) => Buffer.from(bytes, 'latin1').toString()

/** What is around the first match of a line, which begins at `at`. */
interface Found extends Pick<SearchMatch, 'path' | 'line' | 'text'> {
  readonly at: number
  /** Whether the line goes on after `text`. */
  readonly cut: boolean
}

/** A line of `git grep -n -z --column`, with a character for each byte, as git counts those. Null for anything else. */
const parse = (output: string): Found | null => {
  const [path, line, column, text] = output.split('\0', 4)
  if (path === undefined || line === undefined || column === undefined || text === undefined) return null
  const first = Number(column) - 1
  const before = utf8(text.slice(Math.max(0, first - AROUND), first))
  const rest = text.replace(/\r$/, '').slice(first)
  const after = utf8(rest.slice(0, AROUND))
  return { path: utf8(path), line: Number(line), text: before + after, at: before.length, cut: rest.length > AROUND }
}

interface Lines {
  readonly found: ReadonlyArray<Found>
  readonly capped: boolean
}

/** Marks what matches. Git says which lines do, and from where: it only gets slow when it has to give each a colour. */
const marked = Effect.fnUntraced(function* (found: ReadonlyArray<Found>, query: string, options: SearchOptions) {
  const ranges: Array<ReadonlyArray<readonly [number, number]>> = []
  yield* makeTimed()(() => {
    const matcher = matcherFor(query, options)
    for (const { at, cut, text } of found) {
      matcher.lastIndex = at
      const matches = [...text.matchAll(matcher)].map(({ 0: match, index }) => [index, index + match.length] as const)
      // Git found one at `at`. When it isn't here, it ends after the cut.
      ranges.push(cut && matches[0]?.[0] !== at ? [[at, text.length]] : matches)
    }
    // An expression that only git understands, or that takes JavaScript too long: the lines are right without marks.
  }).pipe(Effect.ignore)
  // The empty one is where git found it. It isn't shown.
  return found.map(({ at, line, path, text }, index) => matchIn(path, line, text, [[at, at], ...(ranges[index] ?? [])]))
})

/**
 * The files that git has although it ignores their names, which `git grep --untracked` leaves out. Not those it takes
 * from the index instead of the folder, as in a sparse checkout.
 */
export const trackedButIgnored = (cwd: string) =>
  Effect.map(
    tryGit(['ls-files', '-v', '-z', '-c', '-i', '--exclude-standard', '--', '.'], { cwd }),
    ({ stdout }) => new Set(stdout.split('\0').flatMap((entry) => (/^[HM] /.test(entry) ? [entry.slice(2)] : []))),
  )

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
  const argsFor = (where: ReadonlyArray<string>) => [
    '--no-pager',
    ...['-c', 'core.quotePath=false'],
    ...['grep', '--no-color', '--column', '--no-full-name', '--no-heading', '--no-break', '-n', '-z', '-I'],
    ...where,
    ...(options.matchCase ? [] : ['-i']),
    ...(options.wholeWord ? ['-w'] : []),
    options.regex ? '-P' : '-F',
    ...['-e', query, '--', '.'],
    ...(inGit || folder.ignored ? [] : [':(exclude,glob)**/node_modules/**']),
  ]
  // In C, git takes a letter such as `ø` for two, and doesn't know its capital.
  const grep = (where: ReadonlyArray<string>, room: number, only: ReadonlySet<string> | null) =>
    Effect.callback<Lines, Rejected>((resume) => {
      const child = spawn(realGit(env), argsFor(where), {
        cwd,
        env: { ...env, LC_ALL: 'en_US.UTF-8' },
        timeout: 60_000,
      })
      const found: Array<Found> = []
      let [rest, said] = ['', '']
      const finish = (result: Effect.Effect<Lines, Rejected>) => {
        child.kill()
        resume(result)
      }
      const add = (line: string) => {
        const one = parse(line)
        if (one && (only === null || only.has(one.path))) found.push({ ...one, path: join(folder.path, one.path) })
        return found.length < room
      }
      child.stdout.setEncoding('latin1').on('data', (chunk: string) => {
        const lines = (rest + chunk).split('\n')
        rest = lines.pop() ?? ''
        if (found.length < room && !lines.every(add)) finish(Effect.succeed({ found, capped: true }))
      })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        said += chunk
      })
      child.on('error', (error) => finish(new Rejected({ message: `git could not be started: ${error.message}` })))
      child.on('close', (code, signal) => {
        // 1 means that nothing was found.
        if (code === 0 || code === 1) finish(Effect.succeed({ found, capped: false }))
        else if (signal) finish(new Rejected({ message: 'The search took too long.' }))
        else finish(new Rejected({ message: said.trim().replace(/^fatal: (?:command line, |-e option, )?/, '') }))
      })
      return Effect.sync(() => child.kill())
    })
  const first = yield* grep(
    folder.ignored
      ? ['--no-index']
      : inGit
        ? ['--untracked', '--no-recurse-submodules']
        : ['--no-index', '--exclude-standard'],
    MAX_MATCHES,
    null,
  )
  const left = inGit && !folder.ignored && !first.capped ? yield* trackedButIgnored(cwd) : new Set<string>()
  const more = left.size > 0 ? yield* grep(['--no-recurse-submodules'], MAX_MATCHES - first.found.length, left) : null
  const found = [...first.found, ...(more?.found ?? [])]
  return {
    matches: yield* marked(found, query, options),
    capped: first.capped || more?.capped === true,
  } satisfies SearchResult
})
