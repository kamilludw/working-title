import { useAtom, useAtomSet } from '@effect/atom-react'
import { Stream } from 'effect'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { GitAction } from '../shared/rpc/git.ts'
import { useCall } from './call.ts'
import { slowActionAtom } from './changes.ts'
import { addToDraft } from './review.ts'
import { draftAtom, panelAtom, wideAtom } from './ui.ts'

/** Runs git for something quick. */
export const useGit = (place: Place) => {
  const call = useCall()
  return (action: GitAction) => call((client) => client('RunGit', { place, action }).pipe(Stream.runDrain))
}

export const useSlowAction = (place: Place) => {
  const [result, run] = useAtom(slowActionAtom(place))
  return { result, run, busy: result.waiting }
}

/** Puts something from a panel in the message box, and shows that. */
export const useHandToChat = (threadId: ThreadId) => {
  const setDraft = useAtomSet(draftAtom(threadId))
  const setPanel = useAtomSet(panelAtom)
  const setWide = useAtomSet(wideAtom)
  return (text: string) => {
    setDraft((draft) => addToDraft(draft, text))
    setWide(false)
    // On a narrow window the panel hides the chat.
    if (window.matchMedia('(width < 1100px)').matches) setPanel(null)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus())
  }
}
