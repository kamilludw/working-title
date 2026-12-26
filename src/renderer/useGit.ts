import { RegistryContext, useAtom, useAtomMount } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useContext } from 'react'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { QuickAction } from '../shared/rpc/git.ts'
import type { SlowAction } from '../shared/rpc/slowGit.ts'
import { useUndisturbed } from './branches.ts'
import { useCall } from './call.ts'
import { joiningAtom, slowActionAtom, stoppingAtom } from './changes.ts'
import { addToDraft } from './review.ts'
import { draftAtom, revealAtom } from './ui.ts'

/** Runs git for something quick. */
export const useGit = (place: Place) => {
  const call = useCall()
  return (action: QuickAction) => call((client) => client('RunGit', { place, action }))
}

/** Those that change files under an agent's hands. Steps with a branch ask by themselves. */
const CHANGE_FILES: ReadonlySet<string> = new Set<SlowAction['_tag']>(['Stash', 'Unstash', 'Pull', 'Update'])

export const useSlowAction = (place: Place) => {
  const [result, start] = useAtom(slowActionAtom(place))
  useAtomMount(joiningAtom(place))
  const call = useCall()
  const registry = useContext(RegistryContext)
  const undisturbed = useUndisturbed(place)
  const run = async (action: SlowAction) => {
    if (CHANGE_FILES.has(action._tag) && !(await undisturbed())) return
    // By now, another one may have begun: only one at a time is listened to.
    if (registry.get(slowActionAtom(place)).waiting) return
    start(action)
  }
  const [isStopping, setStopping] = useAtom(stoppingAtom(place))
  // Still listens: how it ends may be something to know.
  const stop = async () => {
    setStopping(true)
    if (!(await call((client) => client('StopRunning', { place })))) setStopping(false)
  }
  return { result, run, stop, isStopping, dismiss: () => start(Atom.Reset), busy: result.waiting }
}

/**
 * Puts something from a panel in the message box of a chat, and goes there. What took a while says with `mayGo` whether
 * the user still waits for it.
 */
export const useHandToChat = () => {
  const registry = useContext(RegistryContext)
  return (threadId: ThreadId, text: string, mayGo: () => boolean = () => true) => {
    registry.update(draftAtom(threadId), (draft) => addToDraft(draft, text))
    if (!mayGo()) return
    registry.set(revealAtom, undefined)
    requestAnimationFrame(() => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus())
  }
}
