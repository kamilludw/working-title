import { RegistryContext } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useCallback, useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { TestRun } from '../../shared/rpc/terminal.ts'
import { useBuffers } from '../files/useBuffers.ts'
import { useOpenTerminal } from '../terminal/state.ts'

/** What to run again. */
export const lastTestsAtom = Atom.family((_: Place) => Atom.make<TestRun | null>(null).pipe(Atom.keepAlive))

/** Runs tests as the editor shows them, so what isn't saved yet is saved first. The focus stays where it is. */
export const useRunTests = (place: Place) => {
  const registry = useContext(RegistryContext)
  const buffers = useBuffers(place)
  const open = useOpenTerminal(place)
  return useCallback(
    async (tests: TestRun) => {
      registry.set(lastTestsAtom(place), tests)
      if (await buffers.save(tests.path)) await open(tests, 'keepFocus')
    },
    [registry, place, buffers, open],
  )
}
