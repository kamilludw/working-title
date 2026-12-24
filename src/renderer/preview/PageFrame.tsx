import { useAtomValue } from '@effect/atom-react'
import { useEffect, useRef, useState } from 'react'
import type { Viewport } from '../../shared/preview.ts'
import { viewportAtom } from './state.ts'

/** All that floats over the window. The rest of the page makes room for the panel instead. */
const FLOATING = 'dialog[open], :popover-open, [role="menu"]'

const isCovered = (area: DOMRect) =>
  [...document.querySelectorAll(FLOATING)].some((element) => {
    // With a modal dialog, all behind it is dimmed.
    if (element.matches(':modal')) return true
    const box = element.getBoundingClientRect()
    return (
      box.width > 0 && box.left < area.right && box.right > area.left && box.top < area.bottom && box.bottom > area.top
    )
  })

/**
 * The part of the panel that the page goes over. The page is not in our document but above the whole window, so this
 * keeps it exactly here, and away while something of ours has to be seen.
 */
export const PageFrame = () => {
  const viewport: Viewport = useAtomValue(viewportAtom)
  const frame = useRef<HTMLDivElement>(null)
  /** What it looked like when it was covered, or its place would be empty. */
  const [still, setStill] = useState<string | null>(null)

  useEffect(() => {
    const element = frame.current
    if (!element) return
    let scheduled = 0
    /** Null while it is covered. */
    let placed: string | null = ''
    const update = () => {
      scheduled = 0
      const box = element.getBoundingClientRect()
      if (box.width === 0 || isCovered(box)) {
        if (placed === null) return
        placed = null
        void window.bridge.preview.cover().then((picture) => placed === null && setStill(picture))
        return
      }
      const place = { x: box.x, y: box.y, width: box.width, height: box.height, viewport }
      const key = JSON.stringify(place)
      if (key === placed) return
      placed = key
      void window.bridge.preview.place(place).then(() => placed !== null && setStill(null))
    }
    const schedule = () => {
      scheduled ||= requestAnimationFrame(update)
    }
    const sizes = new ResizeObserver(schedule)
    sizes.observe(element)
    sizes.observe(document.documentElement)
    // Dialogs and menus come and go, and the parts of the window with them.
    const changes = new MutationObserver(schedule)
    changes.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] })
    const events = ['toggle', 'focusin', 'focusout'] as const
    for (const name of events) document.addEventListener(name, schedule, true)
    schedule()
    return () => {
      cancelAnimationFrame(scheduled)
      sizes.disconnect()
      changes.disconnect()
      for (const name of events) document.removeEventListener(name, schedule, true)
    }
  }, [viewport])
  // The page may come back while a dialog is open.
  useEffect(() => () => void window.bridge.preview.cover(), [])

  return (
    <div
      ref={frame}
      data-testid="page"
      className={`min-h-0 flex-1 overflow-hidden ${viewport === 'full' ? '' : 'bg-panel'}`}
    >
      {still !== null && <img src={still} alt="" className="mx-auto h-full object-contain object-top" />}
    </div>
  )
}
