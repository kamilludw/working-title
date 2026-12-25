import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { useCallback, useEffect } from 'react'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { leavingAtom } from './leavingChats.ts'
import { NOTHING_SEEN, seenAtom } from './seenFiles.ts'

/** So long the user can have a chat back, in milliseconds. */
const PATIENCE = 10_000
/** Those that were deleted since the app started. */
const recent = new Set<ThreadId>()

/** Deletes chats. They are archived at first, so that their agent stops and they can come back. */
export const useDeleteThread = () => {
  const call = useCall()
  const setLeaving = useAtomSet(leavingAtom)
  return useCallback(
    ({ archived, id, title }: Thread) => {
      recent.add(id)
      setLeaving((leaving) => [...leaving, { id, title, archived }])
      // Also one from the archive: a follow-up brings those back.
      void call((client) => client('ArchiveThread', { threadId: id, on: 'leaving' }))
    },
    [call, setLeaving],
  )
}

/** The chat that was deleted last, while it can come back. */
export const useUndoDelete = () => {
  const call = useCall()
  const [leaving, setLeaving] = useAtom(leavingAtom)
  const last = leaving.findLast(({ id }) => recent.has(id))
  if (!last) return null
  const undo = () => {
    setLeaving((leaving) => leaving.filter(({ id }) => id !== last.id))
    void call((client) => client('ArchiveThread', { threadId: last.id, on: last.archived }))
  }
  return { title: last.title, undo }
}

/** Deletes a chat for good once it can no longer come back. */
const Farewell = ({ id }: { readonly id: ThreadId }) => {
  const call = useCall()
  const setLeaving = useAtomSet(leavingAtom)
  const setSeen = useAtomSet(seenAtom(id))
  useEffect(() => {
    const forGood = async () => {
      // Its project may have taken it along.
      await call((client) => Effect.ignore(client('DeleteThread', { threadId: id })))
      setSeen(NOTHING_SEEN)
      setLeaving((leaving) => leaving.filter((other) => other.id !== id))
    }
    // The app was closed before it was time.
    const timer = setTimeout(forGood, recent.has(id) ? PATIENCE : 0)
    return () => clearTimeout(timer)
  }, [id, call, setLeaving, setSeen])
  return null
}
export const Farewells = () => useAtomValue(leavingAtom).map(({ id }) => <Farewell key={id} id={id} />)
