import { Effect } from 'effect'
import { isRefusal, type Refusal, type ThreadId } from '../../shared/domain.ts'
import { nowText } from '../../shared/examples.ts'
import { examplesForGitHub } from '../../shared/markdown.ts'
import { Rejected } from '../../shared/rejected.ts'
import { isLockfile } from '../draft/prompt.ts'
import type { Exec } from '../Exec.ts'
import { readStatus, requireRoot } from '../git/changes.ts'
import { branchRef, git } from '../git/git.ts'
import type { LoginEnv } from '../LoginEnv.ts'
import { Lookouts } from '../Lookouts.ts'
import { Threads } from '../Threads.ts'
import { baseOf } from '../worktrees/repo.ts'
import { type Compared, type Example, Examples, MOST } from './Examples.ts'
import { makeIsPrivate } from './privacy.ts'

export interface ForPullRequest {
  /** Markdown, empty when no example is left. */
  readonly text: string
  readonly leftOut: Compared['leftOut']
}

/** What a chat's branch does, by the examples that ran in the chat and some more, for the end of a description. */
export const makeForPullRequest = Effect.gen(function* () {
  const examples = yield* Examples
  const lookouts = yield* Lookouts
  const threads = yield* Threads
  const services = yield* Effect.context<Exec | LoginEnv>()

  /** Where the branch began. */
  const findStart = Effect.fnUntraced(function* (root: string) {
    const base = yield* baseOf(root, (yield* readStatus(root)).branch)
    const ref = base === null ? null : yield* branchRef(root, base)
    if (ref === null) return yield* new Rejected({ message: 'nobody knows where this branch began.' })
    return (yield* git(['merge-base', ref, 'HEAD'], { cwd: root })).trim()
  })

  /** `began`: the commit, null for where the branch is meant to go. */
  return (threadId: ThreadId, more: ReadonlyArray<Example>, began: string | null = null) =>
    Effect.gen(function* (): Effect.fn.Return<ForPullRequest | 'decline' | Refusal | null, Rejected, Exec | LoginEnv> {
      const { projectId } = yield* threads.findThread(threadId)
      const root = yield* Effect.flatMap(threads.folderOf({ projectId, threadId }), requireRoot)
      const before = began ?? (yield* findStart(root))
      const now = (yield* git(['rev-parse', 'HEAD'], { cwd: root })).trim()
      if (before === now) return yield* new Rejected({ message: 'nothing is committed on this branch yet.' })
      const all = [...more, ...(yield* examples.recent(threadId))]
        .filter(({ command }, at, all) => all.findIndex((it) => it.command === command) === at)
        .slice(0, MOST)
      const refused = yield* Effect.forEach(all, ({ command }) =>
        lookouts.refused({ threadId, script: command, stays: null }),
      )
      const allowed = all.filter((_, at) => refused[at] === null)
      const leftOut = all.flatMap(({ label }, at) => {
        const why = refused[at]
        return why ? [{ label, why }] : []
      })
      if (allowed.length === 0) return { text: '', leftOut }
      const compared = yield* examples.onCommits(threadId, allowed, { before, now })
      if (compared === null || typeof compared === 'string' || isRefusal(compared)) return compared
      const isPrivate = yield* makeIsPrivate(root)
      const hasPrivate = compared.rows.map((row) => [row.label, row.before, nowText(row)].some(isPrivate))
      const changed = yield* git(['diff', '--name-only', '-z', before, now, '--'], { cwd: root })
      return {
        text: examplesForGitHub(
          compared.rows.filter((_, at) => !hasPrivate[at]),
          changed.split('\0').some(isLockfile),
        ),
        leftOut: [
          ...leftOut,
          ...compared.leftOut,
          ...compared.rows.flatMap(({ label }, at) =>
            hasPrivate[at]
              ? [{ label, why: 'shows a path, name or key of this computer, which must not go public' }]
              : [],
          ),
        ],
      }
    }).pipe(Effect.provideContext(services))
})
