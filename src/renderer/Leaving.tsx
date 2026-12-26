import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { useCallback, useEffect } from 'react'
import type { Thread, ThreadId } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { leavingAtom, timeLeft } from './leavingChats.ts'
import { forget } from './storage.ts'

/** Deletes chats. They are archived at first, so that their agent stops and they can come back. */
export const useDeleteThread = () => {
  const call = useCall()
  const setLeaving = useAtomSet(leavingAtom)
  return useCallback(
    ({ archived, id, title }: Thread) => {
      setLeaving((leaving) => [...leaving, { id, title, archived, at: Date.now() }])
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
  const last = leaving.findLast(({ at }) => timeLeft(at, Date.now()) > 0)
  if (!last) return null
  const undo = () => {
    setLeaving((leaving) => leaving.filter(({ id }) => id !== last.id))
    void call((client) => client('ArchiveThread', { threadId: last.id, on: last.archived }))
  }
  return { title: last.title, undo }
}

/** Deletes a chat for good once it can no longer come back. */
const Farewell = ({ at, id }: { readonly at: number | undefined; readonly id: ThreadId }) => {
  const call = useCall()
  const setLeaving = useAtomSet(leavingAtom)
  useEffect(() => {
    const forGood = async () => {
      // Its project may have taken it along.
      const isGone = await call((client) => Effect.ignore(client('DeleteThread', { threadId: id })))
      if (isGone) forget(id)
      setLeaving((leaving) => leaving.filter((other) => other.id !== id))
    }
    const timer = setTimeout(forGood, timeLeft(at, Date.now()))
    return () => clearTimeout(timer)
  }, [at, id, call, setLeaving])
  return null
}
export const Farewells = () => useAtomValue(leavingAtom).map(({ at, id }) => <Farewell key={id} at={at} id={id} />)
