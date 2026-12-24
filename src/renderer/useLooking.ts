import { useAtomSet } from '@effect/atom-react'
import { useEffect } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { callAtom } from './backend.ts'

/** Tells the backend which chats the user has in front of them, so that it knows what they missed. */
export const useLooking = (shown: ThreadId | null, beside: ThreadId | null) => {
  // Not `useCall`: this must not touch the error that the user may be reading.
  const run = useAtomSet(callAtom, { mode: 'promiseExit' })
  useEffect(() => {
    const tell = () => {
      const threadIds = document.hasFocus() ? [shown, beside].filter((id) => id !== null) : []
      void run((client) => client('Look', { threadIds }))
    }
    tell()
    window.addEventListener('focus', tell)
    window.addEventListener('blur', tell)
    return () => {
      window.removeEventListener('focus', tell)
      window.removeEventListener('blur', tell)
    }
  }, [shown, beside, run])
}
