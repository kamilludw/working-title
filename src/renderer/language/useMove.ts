import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Edits } from '../../shared/rpc/language.ts'
import { useCall } from '../call.ts'
import { expandedAtom, folderAtom } from '../files/state.ts'
import { movedPath, nameOf } from '../files/tabs.ts'
import type { Buffers } from '../files/useBuffers.ts'
import { useApply } from './useApply.ts'

/** Moves a file or folder, and changes the imports that lead there. Says whether it moved. */
export const useMove = (place: Place, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const { apply, openTexts, say } = useApply(place, buffers)
  return async (path: string, to: string) => {
    const folder = registry.get(folderAtom(place))
    const move = async (from: string, to: string) => {
      if (!(await call((client) => client('MoveFile', { place, path: from, to })))) return false
      buffers.moved(from, to)
      registry.update(expandedAtom(folder), (expanded) => expanded.map((other) => movedPath(other, from, to)))
      return true
    }
    const asked = openTexts()
    const found: Array<{ readonly edits: Edits; readonly complete: boolean }> = []
    say('Looking…')
    // It moves without them too: that only leaves the user where they were before.
    await call((client) =>
      Effect.tap(client('EditsForMove', { place, path, to }), (answer) => Effect.sync(() => found.push(answer))),
    )
    say(null)
    if (!(await move(path, to))) return false
    const texts = new Map(
      [...asked].map(([file, doc]) => [movedPath(file, `${folder}/${path}`, `${folder}/${to}`), doc]),
    )
    for (const { complete, edits } of found)
      if (edits.files.length > 0)
        await apply(edits, `Renamed to ${nameOf(to)}`, texts, complete, () => void move(to, path))
    return true
  }
}
