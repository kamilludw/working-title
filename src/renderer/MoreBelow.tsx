import { type ReactNode, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './Icon.tsx'

/** A low box that scrolls, and says so while its end is out of sight. */
export const MoreBelow = (props: { readonly children: ReactNode }) => {
  const box = useRef<HTMLDivElement>(null)
  const inside = useRef<HTMLDivElement>(null)
  const [isMore, setIsMore] = useState(false)
  const look = () => {
    const { clientHeight = 0, scrollHeight = 0, scrollTop = 0 } = box.current ?? {}
    // Zoomed, these are rounded.
    setIsMore(scrollHeight - scrollTop - clientHeight > 2)
  }
  useLayoutEffect(() => {
    if (!box.current || !inside.current) return
    look()
    const observer = new ResizeObserver(look)
    observer.observe(box.current)
    observer.observe(inside.current)
    return () => observer.disconnect()
  }, [])
  return (
    <>
      <div ref={box} tabIndex={-1} className="max-h-96 overflow-auto text-xs wrap-anywhere" onScroll={look}>
        <div ref={inside} className="space-y-2">
          {props.children}
        </div>
      </div>
      {isMore && (
        <button
          type="button"
          className="flex items-center gap-1.5 text-xs text-muted hover:text-text"
          onClick={() => {
            // The button goes, and the keys should still scroll.
            box.current?.focus()
            box.current?.scrollTo({ top: box.current.scrollHeight })
          }}
        >
          <Icon name="arrowDown" />
          More below
        </button>
      )}
    </>
  )
}
