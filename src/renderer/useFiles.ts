import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect, useMemo } from 'react'
import type { Place } from '../shared/domain.ts'
import { fileListAtom } from './files/state.ts'
import { filesMatching } from './mentions.ts'

const CLOSED: ReturnType<typeof fileListAtom> = Atom.make(AsyncResult.initial())

/** The files the user can choose after typing `@` and `query`. Asks for them each time that starts. */
export const useFiles = (place: Place, query: string | null) => {
  const atom = query === null ? CLOSED : fileListAtom(place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  // The agent may have made new ones.
  useEffect(() => {
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [atom])
  const files = AsyncResult.getOrElse(result, () => null)
  const isLoading = query !== null && AsyncResult.isInitial(result)
  return {
    files: useMemo(() => (query === null || !files ? [] : filesMatching(files, query, 8)), [files, query]),
    // Without a list, an @ is just an @.
    note: isLoading ? 'Loading files…' : null,
    isLoading,
  }
}
