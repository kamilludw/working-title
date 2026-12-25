import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { CodeBlock } from './CodeBlock.tsx'
import { type Drawing, drawDiagram, drawnBefore } from './diagrams.ts'
import { IconButton } from './Icon.tsx'
import { Enlarged } from './Picture.tsx'

const dark = window.matchMedia('(prefers-color-scheme: dark)')
const onTheme = (listener: () => void) => {
  dark.addEventListener('change', listener)
  return () => dark.removeEventListener('change', listener)
}

/** An agent writes a diagram word by word. Drawing each of those would only flicker. */
const PAUSE = 300

/** A Mermaid diagram as a picture, drawn once it is on screen. */
export const Diagram = ({ code }: { readonly code: string }) => {
  const isDark = useSyncExternalStore(onTheme, () => dark.matches)
  const [latest, setLatest] = useState<Drawing | null>(null)
  const [isCode, setIsCode] = useState(false)
  const [large, setLarge] = useState(false)
  const box = useRef<HTMLElement>(null)
  // Until the new one is there, the one before is closer than nothing.
  const drawing = drawnBefore(code, isDark) ?? latest
  useEffect(() => {
    if (!box.current) return
    const known = drawnBefore(code, isDark)
    if (known) return setLatest(known)
    let wanted = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const observer = new IntersectionObserver(
      (entries) => {
        // It can have come into sight only since the first of them.
        if (!entries.some(({ isIntersecting }) => isIntersecting)) return
        observer.disconnect()
        timer = setTimeout(async () => {
          const next = await drawDiagram(code, isDark).catch(
            (): Drawing => ({ _tag: 'Failed', why: 'It could not be drawn' }),
          )
          if (wanted) setLatest(next)
        }, PAUSE)
      },
      { rootMargin: '300px' },
    )
    observer.observe(box.current)
    return () => {
      wanted = false
      clearTimeout(timer)
      observer.disconnect()
    }
  }, [code, isDark])

  const picture = drawing?._tag === 'Drawn' ? drawing : null
  return (
    <figure ref={box} aria-label="Diagram" className="my-2 flow-root rounded-lg border border-line">
      <figcaption data-repeated className="flex h-7 items-center gap-1 pr-1 pl-2.5 text-xs text-muted">
        <span className="min-w-0 flex-1 truncate">
          {drawing?._tag === 'Failed' ? (
            <span role="status" title={drawing.why}>
              Not drawn: {drawing.why}
            </span>
          ) : (
            'Diagram'
          )}
        </span>
        {picture && (
          <>
            <IconButton
              icon="code"
              label="Show the code"
              title="Code"
              aria-pressed={isCode}
              onClick={() => setIsCode(!isCode)}
            />
            <IconButton icon="expand" label="Enlarge the diagram" title="Enlarge" onClick={() => setLarge(true)} />
          </>
        )}
      </figcaption>
      {picture && !isCode ? (
        <div className="px-3 pb-3">
          <img
            src={picture.src}
            alt={code}
            width={picture.width}
            height={picture.height}
            className="mx-auto h-auto max-w-full"
          />
        </div>
      ) : (
        <div className="px-2 pb-2 *:*:my-0">
          <CodeBlock language="mermaid" code={code} />
        </div>
      )}
      {picture && large && <Enlarged scales src={picture.src} onClose={() => setLarge(false)} />}
    </figure>
  )
}
