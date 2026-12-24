import { useAtom, useAtomSet } from '@effect/atom-react'
import { Stream } from 'effect'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { GitAction } from '../shared/rpc/git.ts'
import { useCall } from './call.ts'
import { slowActionAtom } from './changes.ts'
import { addToDraft } from './review.ts'
import { draftAtom, revealAtom } from './ui.ts'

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
  const reveal = useAtomSet(revealAtom)
  return (text: string) => {
    setDraft((draft) => addToDraft(draft, text))
    reveal(undefined)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus())
  }
}
