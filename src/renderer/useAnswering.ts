import { useAtom } from '@effect/atom-react'
import { type RefObject, useEffect } from 'react'
import type { ApprovalId, ThreadId } from '../shared/domain.ts'
import { answeringAtom } from './ui.ts'

/** The card itself, not a button: a key that was meant for something else must not answer. */
export const nextCard = (answered?: ApprovalId, within: ParentNode = document) =>
  [...within.querySelectorAll<HTMLElement>('[data-waiting]')].find(({ dataset }) => dataset.waiting !== answered)

/** Moves the focus to what a chat asks when the user came for that. `within` when other chats are shown too. */
export const useAnswering = (threadId: ThreadId, isLoaded: boolean, within?: RefObject<HTMLElement | null>) => {
  const [answering, setAnswering] = useAtom(answeringAtom)
  useEffect(() => {
    if (answering !== threadId) return
    const done = () => setAnswering(null)
    if (isLoaded) {
      nextCard(undefined, within?.current ?? document)?.focus()
      return done()
    }
    // Whoever does something meanwhile keeps the focus.
    const events = ['keydown', 'pointerdown'] as const
    for (const event of events) window.addEventListener(event, done)
    return () => {
      for (const event of events) window.removeEventListener(event, done)
    }
  }, [answering, isLoaded])
}
