import { readFile } from 'node:fs/promises'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import { Commit } from '../../shared/rpc/git.ts'
import type { Blame } from '../../shared/rpc/history.ts'
import { versionOf } from '../files/content.ts'
import { fileIn } from './diff.ts'
import { tryGit } from './git.ts'

const TIMEOUT = 120_000

/** What `git blame --incremental` says: groups of lines, in any order, with what is new about their commit. */
export const parseBlame = (output: string): Omit<Blame, 'version'> => {
  type Entry = { -readonly [Key in keyof Blame['commits'][number]]: Blame['commits'][number][Key] }
  const commits: Array<Entry> = []
  const places = new Map<string, number>()
  const lines: Array<number> = []
  let current: Entry | undefined
  for (const line of output.split('\n')) {
    const [, hash, first, count] = /^([0-9a-f]{40,64}) \d+ (\d+) (\d+)$/.exec(line) ?? []
    if (hash !== undefined) {
      // All zeros stand for what isn't committed.
      const isCommitted = !/^0+$/.test(hash)
      if (isCommitted && !places.has(hash))
        places.set(hash, commits.push({ commit: Commit.make(hash), author: '', at: 0, subject: '', path: '' }) - 1)
      const place = places.get(hash) ?? -1
      current = commits[place]
      for (let at = Number(first) - 1; at < Number(first) - 1 + Number(count); at++) lines[at] = place
      continue
    }
    if (!current) continue
    const end = line.indexOf(' ')
    const value = line.slice(end + 1)
    switch (line.slice(0, end)) {
      case 'author':
        current.author = value
        break
      case 'author-time':
        current.at = Number(value) * 1000
        break
      case 'summary':
        current.subject = value
        break
      case 'filename':
        current.path ||= value
    }
  }
  return { commits, lines }
}

/** Reads again and again who changed the lines of a file, but only when that can have changed. Null when it hasn't. */
export const makeBlameReader = (folder: string, path: string) => {
  let last: string | null = null
  return Effect.gen(function* () {
    const at = yield* fileIn(folder, path)
    const readVersion = Effect.tryPromise({
      try: async () => versionOf(await readFile(at)),
      catch: () => new Rejected({ message: `${path} can’t be read.` }),
    })
    const head = yield* tryGit(['rev-parse', '--verify', '--quiet', 'HEAD'], { cwd: folder })
    const version = yield* readVersion
    const key = `${head.stdout.trim()} ${version}`
    if (key === last) return null
    const { code, stderr, stdout } = yield* tryGit(['blame', '--incremental', '--', path], {
      cwd: folder,
      timeout: TIMEOUT,
    })
    // Written to meanwhile, so this may be about another text. The next change is on its way.
    if ((yield* readVersion) !== version) return null
    // Git only knows files that are in the last commit, or staged. Without a repo, nothing is committed either.
    if (code !== 0 && !/no such (path|ref)|not a git repository/i.test(stderr))
      return yield* new Rejected({ message: stderr.trim().replace(/^fatal: /, '') })
    last = key
    return { version, ...parseBlame(stdout) } satisfies Blame
  })
}
