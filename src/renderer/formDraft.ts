import { useAtom, useAtomValue } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useLayoutEffect, useRef } from 'react'

type Fields = Readonly<Record<string, string>>

const fieldsAtom = Atom.family((_: string) => Atom.make<Fields | null>(null).pipe(Atom.keepAlive))
const editingAtom = Atom.family((_: string) => Atom.make<string | null>(null).pipe(Atom.keepAlive))

const fieldsOf = (form: HTMLFormElement): Fields =>
  Object.fromEntries([...new FormData(form)].map(([name, value]) => [name, String(value)]))

/**
 * What is typed in a form, kept while the user looks elsewhere. `kept` has the fields by name when it comes back.
 * Without a key nothing is kept.
 */
export const useFormDraft = (key: string | null) => {
  const form = useRef<HTMLFormElement>(null)
  const finished = useRef(key === null)
  const [kept, keep] = useAtom(fieldsAtom(key ?? ''))
  // A layout effect, as the form still has its fields when that one ends.
  useLayoutEffect(() => {
    const { current } = form
    if (key === null || !current) return
    const shown = JSON.stringify(fieldsOf(current))
    return () => {
      const fields = fieldsOf(current)
      if (finished.current) keep(null)
      // What the form began with isn't the user's, and may be out of date by the next time.
      else if (JSON.stringify(fields) !== shown) keep(fields)
    }
  }, [key, keep])
  return {
    form,
    kept: key === null ? null : kept,
    /** Saved or cancelled. */
    finish: () => {
      finished.current = true
      // The form may be gone already.
      if (key !== null) keep(null)
    },
  }
}

/** Whether something is kept for a form, so that it opens again. */
export const useHasDraft = (key: string) => useAtomValue(fieldsAtom(key)) !== null

/** Whether the form for a new item of a list is open. */
export const useIsAdding = (list: string) => useAtomValue(editingAtom(list)) === 'new'

/** Which item of a list is open in a form: its id, or `new`. It may be gone by the time the user is back. */
export const useEditing = (list: string, ids: ReadonlyArray<string>) => {
  const [editing, setEditing] = useAtom(editingAtom(list))
  return [editing === 'new' || ids.some((id) => id === editing) ? editing : null, setEditing] as const
}
