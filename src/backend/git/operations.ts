import { Effect, Stream } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { GitAction, Stopped } from '../../shared/rpc/git.ts'
import { readStatus } from './changes.ts'
import { git, loudGit, tryGit } from './git.ts'
import { readStopped } from './stopped.ts'

const COMMANDS = { merge: 'merge', rebase: 'rebase', cherryPick: 'cherry-pick', revert: 'revert' } as const

/** Stopping at conflicts is no failure: the user goes on from there. */
export const untilConflicts = (root: string, args: ReadonlyArray<string>) =>
  loudGit(args, { cwd: root }).pipe(
    Stream.catch((error) =>
      Stream.unwrap(
        Effect.map(
          Effect.orElseSucceed(readStatus(root), () => ({ conflicted: [] })),
          ({ conflicted }) => (conflicted.length > 0 ? Stream.empty : Stream.fail(error)),
        ),
      ),
    ),
  )

/** Where `base`, as in `Distance`, is in this repo, and how to get what is new there. */
export const findBranch = Effect.fnUntraced(function* (root: string, base: string) {
  const exists = (ref: string) =>
    Effect.map(tryGit(['show-ref', '--verify', '--quiet', '--', ref], { cwd: root }), ({ code }) => code === 0)
  if (yield* exists(`refs/remotes/${base}`)) {
    const remotes = (yield* git(['remote'], { cwd: root })).split('\n').filter(Boolean)
    const remote = remotes.find((name) => base.startsWith(`${name}/`))
    const branch = `refs/heads/${base.slice((remote ?? '').length + 1)}`
    const fetch = remote ? ['fetch', '--', remote, `+${branch}:refs/remotes/${base}`] : null
    return { ref: `refs/remotes/${base}`, fetch, kind: 'remote-tracking branch' }
  }
  if (yield* exists(`refs/heads/${base}`)) return { ref: `refs/heads/${base}`, fetch: null, kind: 'branch' }
  return yield* new Rejected({ message: `There is no branch ${base} here.` })
})

export const update = Effect.fnUntraced(function* (
  root: string,
  { base, how }: Extract<GitAction, { _tag: 'Update' }>,
) {
  const status = yield* readStatus(root)
  if ((yield* readStopped(root, status)) !== null)
    return yield* new Rejected({ message: 'Finish or abort what is going on first.' })
  if (status.branch === null)
    return yield* new Rejected({ message: 'Check out a branch first: this is a loose commit.' })
  // A merge that stops, or a rebase, would mix them with the changes of others.
  const changed = yield* git(['status', '--porcelain', '-uno', '--ignore-submodules=dirty'], { cwd: root })
  if (changed.trim() !== '') return yield* new Rejected({ message: 'Commit or stash your changes first.' })
  const { fetch, kind, ref } = yield* findBranch(root, base)
  // As git words it, which would have the whole path of the reference in it.
  const message = `Merge ${kind} '${base}' into ${status.branch}`
  const join = untilConflicts(root, how === 'merge' ? ['merge', '-m', message, ref] : ['rebase', ref])
  return fetch ? Stream.concat(loudGit(fetch, { cwd: root }), join) : join
})

const stoppedAt = Effect.fnUntraced(function* (root: string) {
  const status = yield* readStatus(root)
  const stopped: Stopped | null = yield* readStopped(root, status)
  if (stopped === null || stopped.kind === 'apply')
    return yield* new Rejected({ message: 'There is nothing to continue or abort by now.' })
  return { kind: stopped.kind, conflicted: status.conflicted }
})

export const goOn = Effect.fnUntraced(function* (root: string) {
  const { conflicted, kind } = yield* stoppedAt(root)
  if (conflicted.length > 0)
    return yield* new Rejected({ message: `Solve the conflicts first: ${conflicted.join(', ')}` })
  const { code } = yield* tryGit(['diff', '--cached', '--quiet', 'HEAD', '--'], { cwd: root })
  // When the solution is what was there already, a pick has nothing left to commit, and git asks what to do.
  const isEmpty = code === 0 && (kind === 'cherryPick' || kind === 'revert')
  return untilConflicts(root, [COMMANDS[kind], isEmpty ? '--skip' : '--continue'])
})

export const abort = Effect.fnUntraced(function* (root: string) {
  const { kind } = yield* stoppedAt(root)
  return loudGit([COMMANDS[kind], '--abort'], { cwd: root })
})
