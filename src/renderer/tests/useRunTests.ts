import { RegistryContext } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useCallback, useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { TestRun } from '../../shared/rpc/terminal.ts'
import { folderAtom, tabsAtom, unsavedAtom } from '../files/state.ts'
import { allOpen, show } from '../files/tabs.ts'
import { useBuffers } from '../files/useBuffers.ts'
import { useOpenTerminal } from '../terminal/state.ts'

/** What to run again. */
export const lastTestsAtom = Atom.family((_: Place) => Atom.make<TestRun | null>(null).pipe(Atom.keepAlive))

/** Runs tests on what the editors show, so what isn't saved yet is saved first. The focus stays where it is. */
export const useRunTests = (place: Place) => {
  const registry = useContext(RegistryContext)
  const buffers = useBuffers(place)
  const open = useOpenTerminal(place)
  return useCallback(
    async (tests: TestRun) => {
      registry.set(lastTestsAtom(place), tests)
      const folder = registry.get(folderAtom(place))
      const unsaved = allOpen(registry.get(tabsAtom(folder))).filter((path) =>
        registry.get(unsavedAtom(`${folder}/${path}`)),
      )
      const kept = await Promise.all(unsaved.map(async (path) => (await buffers.save(path)) || path !== tests.path))
      if (kept.every(Boolean)) await open(tests, 'keepFocus')
      // What is in the way is told there.
      else registry.update(tabsAtom(folder), (tabs) => show(tabs, tests.path))
    },
    [registry, place, buffers, open],
  )
}
