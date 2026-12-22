import { useEffect, useRef, useState } from 'react'

export const MIN = 180
const STEP = 16
const max = () => Math.round(window.innerWidth * 0.4)
const clamp = (width: number) => Math.max(MIN, Math.min(max(), Math.round(width)))

/**
 * The right edge of a panel that starts at the window's left. The panel itself needs `max-w-[40vw]`.
 * Stays inside the panel: over a later `.drag` element it would move the window.
 */
export const ResizeHandle = (props: { readonly width: number; readonly onResize: (width: number) => void }) => {
  const handle = useRef<HTMLDivElement>(null)
  /** Not always what was asked for: the panel also fits its content and the window. */
  const [shown, setShown] = useState(props.width)
  useEffect(() => {
    const panel = handle.current?.parentElement
    if (!panel) return
    const observer = new ResizeObserver(() => setShown(panel.offsetWidth))
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])
  return (
    // biome-ignore lint/a11y/useSemanticElements: an hr can't be dragged or focused.
    <div
      ref={handle}
      role="separator"
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={MIN}
      aria-valuemax={max()}
      aria-valuenow={shown}
      tabIndex={0}
      className="no-drag absolute inset-y-0 -right-px w-2 cursor-col-resize touch-none select-none hover:bg-line active:bg-line"
      onPointerDown={(event) => event.button === 0 && event.currentTarget.setPointerCapture(event.pointerId)}
      onPointerMove={(event) =>
        event.currentTarget.hasPointerCapture(event.pointerId) && props.onResize(clamp(event.clientX))
      }
      onKeyDown={({ key }) => {
        const step = { ArrowLeft: -STEP, ArrowRight: STEP }[key]
        if (step) props.onResize(clamp(shown + step))
      }}
    />
  )
}
