import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect } from 'react'
import type { AccountId, ProjectId } from '../shared/domain.ts'
import { skillsAtom } from './backend.ts'
import { isForCommand, matching } from './matching.ts'

const CLOSED: ReturnType<typeof skillsAtom> = Atom.make(AsyncResult.initial())

/**
 * What the user can choose after `/` and what is `typed` there. Asks the agent each time that starts, but not before.
 * `query` is null when there is nothing to choose.
 */
export const useCommands = (
  of: { readonly projectId: ProjectId; readonly accountId: AccountId },
  typed: string | null,
) => {
  const atom = typed === null ? CLOSED : skillsAtom(of)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  // The user may have installed something since the last time.
  useEffect(() => {
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [atom])
  const skills = AsyncResult.getOrElse(result, () => [])
  if (typed === null || isForCommand(skills, typed)) return { query: null, commands: [], note: null, isLoading: false }
  const note = AsyncResult.isInitial(result)
    ? 'Loading skills…'
    : AsyncResult.isFailure(result) && !result.waiting
      ? (Cause.prettyErrors(result.cause)[0]?.message ?? 'The skills could not be listed.')
      : null
  return { query: typed, commands: matching(skills, typed), note, isLoading: AsyncResult.isInitial(result) }
}
