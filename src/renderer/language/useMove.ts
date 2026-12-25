import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Edits } from '../../shared/rpc/language.ts'
import { errorAtom, useCall } from '../call.ts'
import { expandedAtom, folderAtom } from '../files/state.ts'
import { movedPath, nameOf } from '../files/tabs.ts'
import type { Buffers } from '../files/useBuffers.ts'
import { movingAtom } from './state.ts'
import { useApply } from './useApply.ts'

/** Moves a file or folder, and changes the imports that lead there. Says whether it moved. */
export const useMove = (place: Place, buffers: Buffers) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const { apply, openTexts, say } = useApply(place, buffers)
  return async (path: string, to: string) => {
    const folder = registry.get(folderAtom(place))
    const move = async (from: string, to: string) => {
      const hasMoved = await call((client) =>
        Effect.tap(client('MoveFile', { place, path: from, to }), (note) =>
          Effect.sync(() => note !== null && registry.set(errorAtom, note)),
        ),
      )
      if (!hasMoved) return false
      buffers.moved(from, to)
      registry.update(expandedAtom(folder), (expanded) => expanded.map((other) => movedPath(other, from, to)))
      return true
    }
    const setMoving = (name: string | null) =>
      registry.update(movingAtom(folder), (moving) => {
        const others = [...moving].filter(([other]) => other !== path)
        return new Map(name === null ? others : [...others, [path, name]])
      })
    const asked = openTexts()
    const found: Array<{ readonly edits: Edits; readonly complete: boolean }> = []
    setMoving(nameOf(to))
    say('Looking…')
    // It moves without them too: that only leaves the user where they were before.
    await call((client) =>
      Effect.tap(client('EditsForMove', { place, path, to }), (answer) => Effect.sync(() => found.push(answer))),
    )
    say(null)
    const hasMoved = await move(path, to)
    setMoving(null)
    if (!hasMoved) return false
    const texts = new Map(
      [...asked].map(([file, doc]) => [movedPath(file, `${folder}/${path}`, `${folder}/${to}`), doc]),
    )
    for (const { complete, edits } of found)
      if (edits.files.length > 0)
        await apply(edits, `Renamed to ${nameOf(to)}`, texts, complete, () => void move(to, path))
    return true
  }
}
