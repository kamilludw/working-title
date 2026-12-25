import { useAtomSet } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { type SyntheticEvent, useLayoutEffect, useRef } from 'react'

/** How many dialogs are over the window. */
export const modalsAtom = Atom.make(0).pipe(Atom.keepAlive)

/**
 * For a `<dialog>` over the window that is there for as long as it is open. `onClose` runs at once: the browser's own
 * event comes later, and a shortcut to open it again would be lost until then.
 */
export const useModal = (onClose: () => void) => {
  const ref = useRef<HTMLDialogElement>(null)
  const count = useAtomSet(modalsAtom)
  // A layout effect, as the dialog is still there when that one ends: only closing it gives the focus back.
  useLayoutEffect(() => {
    const { current } = ref
    current?.showModal()
    count((open) => open + 1)
    return () => {
      current?.close()
      count((open) => open - 1)
    }
  }, [])
  /** Whether it was still open. The focus is back where it was afterwards. */
  const close = () => {
    if (!ref.current) return false
    // Else the caret stays in the dialog when it goes, and what is typed next into the field with the focus is lost.
    getSelection()?.removeAllRanges()
    ref.current.close()
    onClose()
    return true
  }
  return {
    close,
    dialog: {
      ref,
      // Escape.
      onCancel: (event: SyntheticEvent) => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        close()
      },
      // A click beside it.
      onPointerDown: (event: SyntheticEvent) => event.target === event.currentTarget && close(),
      // When the browser closes it anyway.
      onClose,
    },
  }
}
