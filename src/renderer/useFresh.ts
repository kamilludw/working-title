import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult, type Atom } from 'effect/reactivity'
import { useEffect, useRef } from 'react'
import { backOff } from '../shared/pullRequestPace.ts'

type Failure = { readonly _tag: string; readonly message: string }

/**
 * Keeps an answer of GitHub up to date for as long as it is shown and the window is visible. `goodFor` tells how long
 * one is good for, in milliseconds.
 */
export const useFresh = <A, E extends Failure>(
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  goodFor: (answer: A | null) => number,
) => {
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const failures = useRef(0)
  const isDue = useRef(false)

  // It may be from long ago, when it was last shown.
  useEffect(() => {
    failures.current = 0
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [atom])

  useEffect(() => {
    if (result.waiting || AsyncResult.isInitial(result)) return
    isDue.current = false
    const error = AsyncResult.isFailure(result)
      ? (Cause.squash(result.cause) as Partial<Failure & { reason: 'limited' }>)
      : null
    failures.current = error ? failures.current + 1 : 0
    const wait = error
      ? backOff(failures.current, error.reason ?? null)
      : goodFor(AsyncResult.isSuccess(result) ? result.value : null)
    const ask = () => {
      isDue.current = false
      refresh()
    }
    const timer = setTimeout(() => {
      if (document.visibilityState === 'visible') ask()
      else isDue.current = true
    }, wait)
    const answered = Date.now()
    // Coming back from GitHub in the browser is when it has most likely changed.
    const onFocus = () => {
      if (document.visibilityState !== 'visible') return
      if (isDue.current || (error?.reason !== 'limited' && Date.now() - answered > 10_000)) ask()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onFocus)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onFocus)
    }
  }, [result])

  return [result, refresh] as const
}
