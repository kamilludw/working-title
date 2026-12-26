import { RegistryContext } from '@effect/atom-react'
import { Atom } from 'effect/reactivity'
import { type SyntheticEvent, useContext, useLayoutEffect, useRef } from 'react'
import { openedAtom, settingsAtom } from './ui.ts'

/** The dialog over the window. There is never a second one. */
export const openDialogAtom = Atom.make<{ readonly close: () => void } | null>(null).pipe(Atom.keepAlive)

const shut = (dialog: HTMLDialogElement | null) => {
  if (!dialog?.open) return
  // Else the caret stays in the dialog when it goes, and what is typed next into the field with the focus is lost.
  getSelection()?.removeAllRanges()
  dialog.close()
}

/**
 * For a `<dialog>` over the window that is there for as long as it is open: until the next one opens, or the window
 * shows another chat or page. `onClose` runs at once: the browser's own event comes later, and a shortcut to open it
 * again would be lost until then.
 */
export const useModal = (onClose: () => void) => {
  const ref = useRef<HTMLDialogElement>(null)
  const registry = useContext(RegistryContext)
  /** Whether it was still open. The focus is back where it was afterwards. */
  const close = () => {
    if (!ref.current) return false
    shut(ref.current)
    onClose()
    return true
  }
  // A layout effect, as the dialog is still there when that one ends: only closing it gives the focus back.
  useLayoutEffect(() => {
    const { current } = ref
    // First, so that this one gives the focus back to what had it before both.
    registry.get(openDialogAtom)?.close()
    const own = { close }
    registry.set(openDialogAtom, own)
    current?.showModal()
    // At once, while what had the focus is still there.
    const stops = [registry.subscribe(openedAtom, close), registry.subscribe(settingsAtom, close)]
    return () => {
      for (const stop of stops) stop()
      shut(current)
      registry.update(openDialogAtom, (open) => (open === own ? null : open))
    }
  }, [])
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
      // When the browser closes it anyway. It says so a moment later, and React's StrictMode has it open again by then.
      onClose: () => {
        if (!ref.current?.open) onClose()
      },
    },
  }
}
