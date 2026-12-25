import { useAtomSet } from '@effect/atom-react'
import { useEffect, useRef } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { callAtom } from './backend.ts'

/**
 * Tells the backend which chats the user has in front of them, so that it knows what they missed. `place` is what they
 * went to. It is the same before the chats are loaded, and when the app starts it is where they were.
 */
export const useLooking = (place: string, shown: ThreadId | null, beside: ThreadId | null) => {
  const before = useRef(place)
  // Not `useCall`: this must not touch the error that the user may be reading.
  const run = useAtomSet(callAtom, { mode: 'promiseExit' })
  useEffect(() => {
    const tell = (moved: boolean) => {
      const threadIds = document.hasFocus() ? [shown, beside].filter((id) => id !== null) : []
      void run((client) => client('Look', { threadIds, moved }))
    }
    tell(place !== before.current)
    before.current = place
    const onFocusChange = () => tell(false)
    window.addEventListener('focus', onFocusChange)
    window.addEventListener('blur', onFocusChange)
    return () => {
      window.removeEventListener('focus', onFocusChange)
      window.removeEventListener('blur', onFocusChange)
    }
  }, [place, shown, beside, run])
}
