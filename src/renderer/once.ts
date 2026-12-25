import type { MouseEvent } from 'react'

/**
 * For a button that goes once it is pressed. The second half of a double click would hit whatever took its place, which
 * nobody has read yet. A key press isn't counted, and always works.
 */
export const once =
  <E extends HTMLElement>(run?: (event: MouseEvent<E>) => unknown) =>
  (event: MouseEvent<E>): void => {
    if (event.detail < 2) run?.(event)
    // Or it would still send a form.
    else event.preventDefault()
  }
