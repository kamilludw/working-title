import { useEffect, useRef } from 'react'
import { written } from '../shared/shortcuts.ts'
import { isCommand } from './commands.ts'
import { partsAt, placeOfPart } from './pointing.ts'

/** All that a mouse can set off. A move is none: the part under it has to be found. */
const PRESSES = [
  ...['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'],
  ...['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'mousemove', 'dragstart'],
]

/**
 * Outlines the part under the pointer, and tells which one is clicked. Nothing else hears of the mouse meanwhile. ↑
 * takes the part around it, ↓ goes back in, Escape ends it.
 */
export const Pointer = (props: { readonly onPick: (place: string) => void; readonly onEnd: () => void }) => {
  const outline = useRef<HTMLDivElement>(null)
  const latest = useRef(props)
  latest.current = props
  useEffect(() => {
    let parts: ReadonlyArray<Element> = []
    let at = 0
    const draw = () => {
      const { current } = outline
      const part = parts[at]
      if (!current) return
      current.hidden = !part
      if (!part) return
      const { height, left, top, width } = part.getBoundingClientRect()
      Object.assign(current.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` })
    }
    const onMove = (event: PointerEvent) => {
      event.stopImmediatePropagation()
      const found = partsAt(event.clientX, event.clientY)
      if (found[0] !== parts[0]) at = 0
      parts = found
      draw()
    }
    const onPress = (event: Event) => {
      event.preventDefault()
      event.stopImmediatePropagation()
      if (!(event instanceof PointerEvent) || event.type !== 'pointerup' || event.button !== 0) return
      onMove(event)
      const part = parts[at]
      const place = part && placeOfPart(part)
      // Only once the click that comes with it has been held back too.
      if (place) setTimeout(() => latest.current.onPick(place))
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const { ctrlKey, key, metaKey } = event
      if (key === 'Escape') latest.current.onEnd()
      else if (key === 'ArrowUp') at = Math.min(at + 1, Math.max(parts.length - 1, 0))
      else if (key === 'ArrowDown') at = Math.max(at - 1, 0)
      else {
        // Any other shortcut does what it always does.
        if ((metaKey || ctrlKey) && written(event) !== null && !isCommand(event, 'point')) latest.current.onEnd()
        return
      }
      event.preventDefault()
      event.stopImmediatePropagation()
      draw()
    }
    // Above dialogs and menus, which it leaves open.
    outline.current?.showPopover()
    document.documentElement.dataset.pointing = ''
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('scroll', draw, true)
    window.addEventListener('keydown', onKeyDown, true)
    for (const name of PRESSES) window.addEventListener(name, onPress, true)
    return () => {
      delete document.documentElement.dataset.pointing
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('scroll', draw, true)
      window.removeEventListener('keydown', onKeyDown, true)
      for (const name of PRESSES) window.removeEventListener(name, onPress, true)
    }
  }, [])
  return (
    <div
      ref={outline}
      popover="manual"
      hidden
      data-testid="pointed"
      className="pointer-events-none fixed inset-auto m-0 rounded border-2 border-accent bg-accent/10 p-0"
    />
  )
}
