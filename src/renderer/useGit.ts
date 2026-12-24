import { useAtom, useAtomSet } from '@effect/atom-react'
import { Stream } from 'effect'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { GitAction } from '../shared/rpc/git.ts'
import { useUndisturbed } from './branches.ts'
import { useCall } from './call.ts'
import { type SlowAction, slowActionAtom } from './changes.ts'
import { addToDraft } from './review.ts'
import { draftAtom, panelAtom, wideAtom } from './ui.ts'

/** Runs git for something quick. */
export const useGit = (place: Place) => {
  const call = useCall()
  return (action: GitAction) => call((client) => client('RunGit', { place, action }).pipe(Stream.runDrain))
}

/** Those that change files under an agent's hands. Steps with a branch ask by themselves. */
const CHANGE_FILES: ReadonlySet<string> = new Set<SlowAction['_tag']>(['Stash', 'Unstash', 'Pull', 'Update'])

export const useSlowAction = (place: Place) => {
  const [result, start] = useAtom(slowActionAtom(place))
  const undisturbed = useUndisturbed(place)
  const run = async (action: Parameters<typeof start>[0]) => {
    if (typeof action === 'object' && '_tag' in action && CHANGE_FILES.has(action._tag) && !(await undisturbed()))
      return
    start(action)
  }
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
