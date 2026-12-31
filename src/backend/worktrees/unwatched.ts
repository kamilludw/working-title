import { existsSync } from 'node:fs'
import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { Clock, Effect } from 'effect'
import { Exec } from '../Exec.ts'
import { git } from '../git/git.ts'
import { gitDirOf, topOf } from './head.ts'
import { listOwnIgnored } from './ignored.ts'
import { listLinks, usedAt } from './repo.ts'

const DAY = 24 * 60 * 60_000
const WEEK = 7 * DAY

/** Whether all of it was a week ago or longer. Not when a moment isn't known, or is still to come: a clock is wrong then. */
export const isWeekAgo = (moments: ReadonlyArray<number | null>, now: number) =>
  moments.every((at) => at !== null && at <= now && now - at >= WEEK)

/**
 * Tells at each look whether the Mac's clock can be believed. Once it was set, everything may look older than it is, so
 * not for a day. `ran` is a clock that nobody can set and that goes on while the Mac sleeps.
 */
export const makeClockCheck = () => {
  let before: number | null = null
  let setAt = Number.NEGATIVE_INFINITY
  return (now: number, ran: number) => {
    const offset = now - ran
    if (before !== null && Math.abs(offset - before) > 60_000) setAt = ran
    before = offset
    return ran - setAt >= DAY
  }
}

/** Claude's are made for work on the project, and it locks one that it is in. Those of other apps lie in hidden folders too. */
const isOfAnotherApp = (path: string, project: string) =>
  !path.startsWith(join(project, '.claude/worktrees') + sep) &&
  relative(dirname(project), path)
    .split(sep)
    .some((part) => part.startsWith('.') && part !== '..')

/** Which folder it is, if it is the one that git made there, on the disk of the project, the user's and not locked. */
const placeOf = async (path: string, project: string) => {
  const [folder, beside, real, dir] = await Promise.all([lstat(path), stat(project), realpath(path), gitDirOf(path)])
  const isIt = resolve(dir, (await readFile(join(dir, 'gitdir'), 'utf8')).trim()) === join(path, '.git')
  if (!isIt || real !== path || !folder.isDirectory() || existsSync(join(dir, 'locked'))) return null
  return folder.dev === beside.dev && folder.uid === process.getuid?.() ? folder.ino : null
}

/** Whether a program works in a folder or below it, or has a file there open. Also when that can’t be told. */
const isInUse = Effect.fnUntraced(function* (path: string) {
  const exec = yield* Exec
  const { code, stdout } = yield* exec.run('/usr/sbin/lsof', ['-w', '-nP', '-Fn'], {
    cwd: '/',
    // Or it writes any other letter than those of English in numbers.
    env: { LC_ALL: 'en_US.UTF-8' },
  })
  const names = stdout.split('\n').flatMap((line) => (line.startsWith('n/') ? [line.slice(1).toLowerCase()] : []))
  const wanted = path.toLowerCase()
  if (code !== 0 || names.length === 0) return true
  return names.some((name) => name === wanted || name.startsWith(wanted + sep))
})

/**
 * Why a worktree that is merged, and has nothing to lose, still can't go while nobody watches. Null when it can. `news`:
 * when something last happened in each of its chats, null where nobody knows. Fails when anything can't be told.
 */
export const whyStays = Effect.fnUntraced(function* (cwd: string, path: string, news: ReadonlyArray<number | null>) {
  const project = yield* Effect.promise(() => topOf(cwd))
  const now = yield* Clock.currentTimeMillis
  const readPlace = Effect.promise(() => placeOf(path, project).catch(() => null))
  const isUnused = Effect.map(
    Effect.promise(() => usedAt(path)),
    (at) => isWeekAgo([at], now),
  )
  const place = yield* readPlace
  if (place === null) return 'It is locked, not where git made it, or not yours.'
  if (isOfAnotherApp(path, project)) return 'Another app made it.'
  if ((yield* listLinks(path)).length > 0) return 'It has repos inside.'
  const committedAt = Number(yield* git(['log', '-1', '--format=%ct', '--'], { cwd: path })) * 1000
  if (!isWeekAgo([committedAt, ...news], now) || !(yield* isUnused)) return 'It was used in the last week.'
  if (yield* isInUse(path)) return 'A program works there.'
  // Late, as nothing else tells of these: git deletes them without a word.
  const [own] = yield* listOwnIgnored(path, project)
  if (own !== undefined) return `Only it has ${own.path}.`
  return (yield* isUnused) && (yield* readPlace) === place ? null : 'It changed meanwhile.'
})
