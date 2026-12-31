import { useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect } from 'react'
import type { Place, Thread } from '../shared/domain.ts'
import { nameSome } from '../shared/transcript.ts'
import { Backend } from './backend.ts'
import { useCall } from './call.ts'
import { folderAtom } from './files/state.ts'
import { once } from './once.ts'
import { placeOf } from './ui.ts'
import { headAtom } from './worktrees.ts'

const heldBackAtom = Atom.family((place: Place) => Backend.query('ListHeldBack', { place }).pipe(Atom.setIdleTTL(0)))

/** What the agent leaves out as somebody else's branch changed it, and the user's yes to it. */
export const HeldBackLine = ({ active, thread }: { readonly active: boolean; readonly thread: Thread }) => {
  const place = placeOf(thread.projectId, thread.id)
  const atom = heldBackAtom(place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  const folder = useAtomValue(folderAtom(place))
  const head = JSON.stringify(useAtomValue(headAtom(folder)))
  const call = useCall()
  useEffect(() => {
    if (!AsyncResult.isInitial(result)) refresh()
  }, [active, folder, head])
  useEffect(() => {
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [refresh])
  const files = AsyncResult.getOrElse(result, () => [])
  if (files.length === 0) return null
  const use = async () => {
    await call((client) => client('AgreeTo', { place, files }))
    refresh()
  }
  return (
    <section
      aria-label="Left out"
      className="mx-auto flex w-full max-w-3xl items-start gap-2 px-5 pb-2 text-xs text-muted"
    >
      <p className="min-w-0 flex-1 wrap-anywhere">
        This branch changes {nameSome(files.map(({ path }) => path))}. The agent works without the project’s settings,
        instructions and skills.
      </p>
      <button
        type="button"
        title="From your next message, until somebody changes it again"
        className="shrink-0 rounded px-1 text-text hover:bg-line"
        onClick={once(() => void use())}
      >
        Use them
      </button>
    </section>
  )
}
