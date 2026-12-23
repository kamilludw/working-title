import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause, Exit } from 'effect'
import { Atom } from 'effect/reactivity'
import { useCallback } from 'react'
import { type Call, callAtom } from './backend.ts'

/** What went wrong last, shown above everything until dismissed. */
export const errorAtom = Atom.make<string | null>(null).pipe(Atom.keepAlive)

export const messageOf = (cause: Cause.Cause<unknown>) =>
  Cause.prettyErrors(cause)[0]?.message ?? 'Something went wrong.'

/** Sends a request. It resolves to true when that succeeded; otherwise the window shows why it didn't. */
export const useCall = () => {
  const run = useAtomSet(callAtom, { mode: 'promiseExit' })
  const setError = useAtomSet(errorAtom)
  return useCallback(
    async (request: Call) => {
      const exit = await run(request)
      setError(Exit.isFailure(exit) ? messageOf(exit.cause) : null)
      return Exit.isSuccess(exit)
    },
    [run, setError],
  )
}
export const useError = () => useAtomValue(errorAtom)
