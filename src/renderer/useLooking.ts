import { useAtomSet } from '@effect/atom-react'
import { useEffect } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { callAtom } from './backend.ts'

/** Tells the backend which chats the user has in front of them, so that it knows what they missed. */
export const useLooking = (shown: ThreadId | null, beside: ThreadId | null) => {
  // Not `useCall`: this must not touch the error that the user may be reading.
  const run = useAtomSet(callAtom, { mode: 'promiseExit' })
  useEffect(() => {
    const tell = (moved: boolean) => {
      const threadIds = document.hasFocus() ? [shown, beside].filter((id) => id !== null) : []
      void run((client) => client('Look', { threadIds, moved }))
    }
    tell(true)
    const onFocusChange = () => tell(false)
    window.addEventListener('focus', onFocusChange)
    window.addEventListener('blur', onFocusChange)
    return () => {
      window.removeEventListener('focus', onFocusChange)
      window.removeEventListener('blur', onFocusChange)
    }
  }, [shown, beside, run])
}
