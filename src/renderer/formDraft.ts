import { useAtom } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { useLayoutEffect, useRef } from 'react'

type Fields = Readonly<Record<string, string>>

const fieldsAtom = Atom.family((_: string) => Atom.make<Fields | null>(null).pipe(Atom.keepAlive))
const editingAtom = Atom.family((_: string) => Atom.make<string | null>(null).pipe(Atom.keepAlive))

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
    return () => {
      if (key === null || !current) return
      const fields = [...new FormData(current)].map(([name, value]) => [name, String(value)])
      keep(finished.current ? null : Object.fromEntries(fields))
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

/** Which item of a list is open in a form: its id, or `new`. It may be gone by the time the user is back. */
export const useEditing = (list: string, ids: ReadonlyArray<string>) => {
  const [editing, setEditing] = useAtom(editingAtom(list))
  return [editing === 'new' || ids.some((id) => id === editing) ? editing : null, setEditing] as const
}
