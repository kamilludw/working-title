import { Effect, Stream } from 'effect'
import { Atom } from 'effect/reactivity'
import type { Place } from '../shared/domain.ts'
import type { Repository, Stopped } from '../shared/rpc/git.ts'
import { Backend } from './backend.ts'
import { seenFrom } from './review.ts'

/** The file whose conflicts the Changes panel shows instead of a list. */
export const shownConflictAtom = Atom.family((_: Place) => Atom.make<string | null>(null).pipe(Atom.keepAlive))

export const conflictAtom = Atom.family((of: { readonly place: Place; readonly path: string }) =>
  Backend.runtime.atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchConflict', of))))),
)

/** The files that git waits for. */
export const conflictsIn = ({ groups }: Repository) => [
  ...new Set(groups.flatMap(({ files }) => files.flatMap(({ path, status }) => (status === 'conflicted' ? path : [])))),
]

/** What is going on, in words around the names of branches. */
export const sentenceOf = ({ commit, current, incoming, kind }: Stopped): ReadonlyArray<string> => {
  switch (kind) {
    case 'merge':
      return ['Merging ', incoming, ' into ', current]
    case 'rebase':
      return ['Rebasing ', incoming, ' onto ', current]
    case 'cherryPick':
      return ['Cherry-picking ', incoming, ' onto ', current]
    case 'revert':
      return ['Reverting ', commit?.name ?? '', ' on ', current]
    case 'apply':
      return ['Conflicts on ', current]
  }
}
/** What the user calls it. */
export const OPERATIONS: Record<Exclude<Stopped['kind'], 'apply'>, string> = {
  merge: 'merge',
  rebase: 'rebase',
  cherryPick: 'cherry-pick',
  revert: 'revert',
}

/** Asks an agent that works in the folder `prefix` to solve them. */
export const askToSolve = (stopped: Stopped, files: ReadonlyArray<string>, prefix: string) => {
  const { commit, current, incoming, kind } = stopped
  const at = commit && kind !== 'cherryPick' ? `, at “${commit.subject}” (${commit.name})` : ''
  return [
    `${sentenceOf(stopped).join('')}${at} stopped at conflicts in:`,
    ...files.map((path) => `- ${seenFrom(prefix, path)}`),
    '',
    `In the files, HEAD is ${current} and the other side is ${incoming}. Look at why each side changed it, and keep what both meant.`,
    `Stage each file once it is solved. ${kind === 'apply' ? 'Don’t commit.' : `Don’t continue or abort the ${OPERATIONS[kind]}: I do that after a look.`}`,
  ].join('\n')
}
