import { RegistryContext, useAtom, useAtomMount, useAtomValue } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useContext } from 'react'
import { flushSync } from 'react-dom'
import type { Place, ThreadId } from '../shared/domain.ts'
import type { QuickAction } from '../shared/rpc/git.ts'
import type { SlowAction } from '../shared/rpc/slowGit.ts'
import { useUndisturbed } from './branches.ts'
import { useCall } from './call.ts'
import { joiningAtom, slowActionAtom, stoppingAtom } from './changes.ts'
import { addToDraftAtom, revealChatAtom, terminalTallAtom } from './ui.ts'

const NOTHING_RUNS: ReadonlyArray<QuickAction> = []
const runningAtom = Atom.family((_: Place) => Atom.make(NOTHING_RUNS).pipe(Atom.keepAlive))
/** The quick things that git is at. On a busy Mac they can take seconds. */
export const useRunning = (place: Place) => useAtomValue(runningAtom(place))
export const isSame = (action: QuickAction) => {
  const text = JSON.stringify(action)
  return (other: QuickAction) => JSON.stringify(other) === text
}

/** Runs git for something quick, unless it is at just that. */
export const useGit = (place: Place) => {
  const call = useCall()
  const registry = useContext(RegistryContext)
  return async (action: QuickAction) => {
    const running = runningAtom(place)
    if (registry.get(running).some(isSame(action))) return false
    registry.update(running, (all) => [...all, action])
    const isDone = await call((client) => client('RunGit', { place, action }))
    registry.update(running, (all) => all.filter((it) => it !== action))
    return isDone
  }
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
    // The panel says how it goes.
    registry.set(terminalTallAtom, false)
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
 * the user still waits for it. `end` goes below all that is in the box.
 */
export const useHandToChat = () => {
  const registry = useContext(RegistryContext)
  return (threadId: ThreadId, text: string, mayGo: () => boolean = () => true, end = '') => {
    // Drawn at once, or what is typed next would get lost until the box has the focus.
    const goes = flushSync(() => {
      registry.set(addToDraftAtom, { id: threadId, text, end })
      if (!mayGo()) return false
      registry.set(revealChatAtom, undefined)
      return true
    })
    if (goes) document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus()
  }
}
