import { useAtomSet } from '@effect/atom-react'
import { useEffect } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { callAtom } from './backend.ts'

/** Keeps the backend informed of the chat that the user has in front of them, so that it knows what they missed. */
export const useLooking = (shown: ThreadId | null) => {
  // Not `useCall`: this must not touch the error that the user may be reading.
  const run = useAtomSet(callAtom, { mode: 'promiseExit' })
  useEffect(() => {
    const tell = () => {
      const threadId = document.hasFocus() ? shown : null
      void run((client) => client('Look', { threadId }))
    }
    tell()
    window.addEventListener('focus', tell)
    window.addEventListener('blur', tell)
    return () => {
      window.removeEventListener('focus', tell)
      window.removeEventListener('blur', tell)
    }
  }, [shown, run])
}
