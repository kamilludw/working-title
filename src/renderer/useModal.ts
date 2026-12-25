import { type SyntheticEvent, useEffect, useRef } from 'react'

/**
 * For a `<dialog>` over the window that is there for as long as it is open. `onClose` runs at once: the browser's own
 * event comes later, and a shortcut to open it again would be lost until then.
 */
export const useModal = (onClose: () => void) => {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => ref.current?.showModal(), [])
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
      // When the browser closes it anyway.
      onClose,
    },
  }
}
