import { RegistryContext, useAtomSet } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext, useState } from 'react'
import type { Thread } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { offerRemoval } from './removeWorktrees.ts'
import { useSeeSetAside } from './SetAside.tsx'
import { comparedAtom, sideOf } from './startAtoms.ts'
import { openedAtom, terminalTallAtom } from './ui.ts'

export const MERGES = 'Brings its changes and messages there, and archives this one'

/** Merges a fork into the chat that it came from, shows that one, and offers to remove the fork's worktree. */
export const useMerge = () => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const open = useAtomSet(openedAtom)
  const seeSetAside = useSeeSetAside()
  const [busy, setBusy] = useState(false)
  const merge = async (fork: Thread) => {
    if (!(await seeSetAside(fork.id, 'Merge'))) return
    setBusy(true)
    const { model } = sideOf((atom) => registry.get(atom), fork)
    const isDone = await call((client) =>
      client('MergeFork', { threadId: fork.id, model }).pipe(
        Effect.tap((main) =>
          Effect.sync(() => {
            registry.set(comparedAtom, null)
            open(main)
            // Left that way, it would hide what came.
            registry.set(terminalTallAtom, false)
          }),
        ),
      ),
    )
    setBusy(false)
    if (isDone) await call((client) => offerRemoval(client, registry, [fork]))
  }
  return { busy, merge }
}
