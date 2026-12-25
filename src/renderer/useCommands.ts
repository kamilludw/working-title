import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect } from 'react'
import type { AccountId, ProjectId } from '../shared/domain.ts'
import { skillsAtom } from './backend.ts'
import { matching } from './matching.ts'

const CLOSED: ReturnType<typeof skillsAtom> = Atom.make(AsyncResult.initial())

/** What the user can choose after typing `/` and `query`. Asks the agent each time that starts, but not before. */
export const useCommands = (
  of: { readonly projectId: ProjectId; readonly accountId: AccountId },
  query: string | null,
) => {
  const atom = query === null ? CLOSED : skillsAtom(of)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  // The user may have installed something since the last time.
  useEffect(() => {
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [atom])
  if (query === null) return { commands: [], note: null, isLoading: false }
  const note = AsyncResult.isInitial(result)
    ? 'Loading skills…'
    : AsyncResult.isFailure(result) && !result.waiting
      ? (Cause.prettyErrors(result.cause)[0]?.message ?? 'The skills could not be listed.')
      : null
  return {
    commands: matching(
      AsyncResult.getOrElse(result, () => []),
      query,
    ),
    note,
    isLoading: AsyncResult.isInitial(result),
  }
}
