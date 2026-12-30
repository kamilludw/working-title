import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { useContext, useEffect, useRef, useState } from 'react'
import type { ThreadId } from '../shared/domain.ts'
import { send } from './backend.ts'
import { openDialogAtom } from './useModal.ts'

/**
 * Tells the backend which chats the user has in front of them, so that it knows what they missed. `place` is what they
 * went to. It is the same before the chats are loaded, and when the app starts it is where they were. `overview`: its
 * top is on screen.
 */
export const useLooking = (place: string, shown: ThreadId | null, beside: ThreadId | null, overview: boolean) => {
  const isCovered = useAtomValue(openDialogAtom) !== null
  const before = useRef(place)
  const registry = useContext(RegistryContext)
  const [leftAt, setLeftAt] = useState<number | null>(null)
  useEffect(() => window.bridge.onLeft(setLeftAt), [])
  useEffect(() => {
    const tell = (moved: boolean) => {
      const looks = leftAt === null && document.hasFocus()
      const threadIds = looks ? [shown, beside].filter((id) => id !== null) : []
      const sees = overview && !isCovered && looks
      // Not `useCall`: this must not touch the error that the user may be reading.
      void send(registry, (client) => client('Look', { threadIds, overview: sees, moved, leftAt }))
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
  }, [place, shown, beside, overview, isCovered, leftAt, registry])
}
