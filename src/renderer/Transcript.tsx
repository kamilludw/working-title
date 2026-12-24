import { useAtom } from '@effect/atom-react'
import {
  type ReactNode,
  type Ref,
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Item, ItemId, ThreadId } from '../shared/domain.ts'
import { declareCommands, useAppCommands } from './commands.ts'
import { FindBar } from './FindBar.tsx'
import { matchesIn, rangesIn } from './finding.ts'
import { Icon } from './Icon.tsx'
import { RowView } from './ItemView.tsx'
import { type Row, toRows } from './rows.ts'
import { targetAtom } from './ui.ts'

/** Rows at the end, and on both sides of a match, that don't wait: a screenful, however small they are. */
const EAGER = 20

/** How high a row will be, more or less, so that the scroll bar is right before the row is there. */
const heightOf = ({ items: [{ content }, ...others] }: Row) =>
  others.length === 0 && 'text' in content ? 24 * Math.ceil((content.text.length + 1) / 90) : 32

/** Tells an element, once, that it is near what is in sight. */
type WhenNear = (element: Element, near: () => void) => () => void
const useWhenNear = (scroller: RefObject<Element | null>): WhenNear => {
  const waiting = useRef(new Map<Element, () => void>())
  const observer = useRef<IntersectionObserver>(null)
  useEffect(() => () => observer.current?.disconnect(), [])
  return useCallback(
    (element, near) => {
      observer.current ??= new IntersectionObserver(
        (entries) => {
          for (const { isIntersecting, target } of entries) if (isIntersecting) waiting.current.get(target)?.()
        },
        { root: scroller.current, rootMargin: '1500px' },
      )
      waiting.current.set(element, near)
      observer.current.observe(element)
      return () => {
        waiting.current.delete(element)
        observer.current?.unobserve(element)
      }
    },
    [scroller],
  )
}

/** Only becomes real near what is in sight: a chat can have thousands. It stays then, with whatever is open in it. */
const LazyRow = (props: {
  readonly row: Row
  readonly threadId: ThreadId
  readonly revealed: string | null
  readonly eager: boolean
  readonly working: boolean
  readonly whenNear: WhenNear
}) => {
  const { revealed, row, threadId, whenNear, working } = props
  const [near, setNear] = useState(props.eager)
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // As a transition: many at once must not stop the scrolling.
    if (!near && element.current) return whenNear(element.current, () => startTransition(() => setNear(true)))
  }, [near, whenNear])
  if (props.eager && !near) setNear(true)
  return (
    <div ref={element} style={near ? undefined : { height: heightOf(row) }}>
      {near && <RowView row={row} threadId={threadId} revealed={revealed} working={working} />}
    </div>
  )
}

const isElsewhere = () => document.activeElement?.closest('.cm-editor, .xterm') != null

export interface TranscriptControls {
  /** Goes to the end, and stays there. */
  readonly follow: () => void
}

const COMMANDS = declareCommands('App', { find: { title: 'Find in chat', keys: '⌘F' } })

/** The items of a chat, and after them whatever is happening now. */
export const Transcript = ({
  children,
  controls,
  items,
  onFound,
  threadId,
  working,
}: {
  readonly threadId: ThreadId
  readonly items: ReadonlyArray<Item>
  readonly working: boolean
  readonly controls: Ref<TranscriptControls>
  /** The user is done with finding. */
  readonly onFound: () => void
  readonly children: ReactNode
}) => {
  const scroller = useRef<HTMLDivElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const whenNear = useWhenNear(scroller)
  const rows = useMemo(() => toRows(items), [items])

  const following = useRef(true)
  const lastTop = useRef(0)
  /** For the button. The ref is what counts: it is right between renders too. */
  const [away, setAway] = useState(false)
  const setFollowing = (on: boolean) => {
    following.current = on
    setAway(!on)
  }
  const goToEnd = () => scroller.current?.scrollTo({ top: scroller.current.scrollHeight })
  const follow = () => {
    setFollowing(true)
    goToEnd()
  }
  useImperativeHandle(controls, () => ({ follow }))
  // New output, rows that turn out higher than expected, images that load, a message box that grows.
  useLayoutEffect(() => {
    if (!scroller.current || !log.current) return
    const observer = new ResizeObserver(() => following.current && goToEnd())
    observer.observe(scroller.current)
    observer.observe(log.current)
    return () => observer.disconnect()
  }, [])
  const onScroll = () => {
    const { clientHeight, scrollHeight, scrollTop } = scroller.current ?? document.documentElement
    if (scrollHeight - scrollTop - clientHeight < 40) setFollowing(true)
    // Only the user goes up. Rows that grow leave the end further down.
    else if (scrollTop < lastTop.current) setFollowing(false)
    lastTop.current = scrollTop
  }

  /** What the user looks for. Null while they don't. */
  const [query, setQuery] = useState<string | null>(null)
  /** Which match is in sight. Those that arrive meanwhile come after it. */
  const [at, setAt] = useState(0)
  /** Changes when the user asks for the field again. */
  const [asked, setAsked] = useState(0)
  const matches = useMemo(() => (query === null ? [] : matchesIn(items, query)), [items, query])
  const match = matches[at]
  useAppCommands([
    {
      ...COMMANDS.find,
      when: () => !isElsewhere(),
      run: () => {
        setQuery((query) => query ?? '')
        setAsked(Date.now())
      },
    },
  ])
  const rowOf = (item: ItemId | undefined) =>
    item === undefined ? -1 : rows.findIndex((row) => row.items.some(({ id }) => id === item))
  const rowOfMatch = useMemo(() => rowOf(match?.item), [rows, match?.item])

  /** What the user chose elsewhere, such as in the search of all chats. */
  const [target, setTarget] = useAtom(targetAtom)
  const [shown, setShown] = useState<{ readonly item: ItemId } | null>(null)
  const rowOfShown = useMemo(() => rowOf(shown?.item), [rows, shown])
  if (target?.threadId === threadId && target.itemId !== shown?.item && rowOf(target.itemId) >= 0)
    setShown({ item: target.itemId })
  useEffect(() => {
    if (target?.threadId !== threadId || target.itemId !== shown?.item) return
    const element = log.current?.querySelector(`[data-item="${CSS.escape(target.itemId)}"]`)
    if (!element) return
    setFollowing(false)
    element.scrollIntoView({ block: 'start' })
    const outlineOffset = '4px'
    element.firstElementChild?.animate(
      [
        { outline: '2px solid var(--accent)', outlineOffset },
        { outline: '2px solid transparent', outlineOffset },
      ],
      2_000,
    )
    setTarget(null)
  }, [target, shown])
  useEffect(() => {
    const element = match && log.current?.querySelector(`[data-item="${CSS.escape(match.item)}"]`)
    if (!element || query === null) return
    setFollowing(false)
    const mark = () => {
      const ranges = rangesIn(element, query)
      const now = ranges[Math.min(match.nth, ranges.length - 1)]
      CSS.highlights.set('find', new Highlight(...ranges))
      CSS.highlights.set('find-now', new Highlight(...(now ? [now] : [])))
      return now?.startContainer.parentElement
    }
    const target = mark() ?? element
    target.scrollIntoView({ block: 'center' })
    // Text that streams in, or code that gets its colours, leaves the marks behind.
    const observer = new MutationObserver(mark)
    observer.observe(element, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      CSS.highlights.clear()
    }
  }, [match?.item, match?.nth, query])

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {query !== null && (
        <FindBar
          key={asked}
          query={query}
          at={at + 1}
          count={matches.length}
          onQuery={(query) => {
            setQuery(query)
            // The newest: that is where the user mostly is.
            setAt(Math.max(0, matchesIn(items, query).length - 1))
          }}
          onStep={(step) => setAt((at + step + matches.length) % matches.length)}
          onClose={() => {
            setQuery(null)
            // It may have ended where the newest is.
            onScroll()
            onFound()
          }}
        />
      )}
      <div ref={scroller} className="flex-1 overflow-y-auto" onScroll={onScroll}>
        <div ref={log} role="log" aria-label="Transcript" className="mx-auto max-w-3xl space-y-4 px-5 py-6">
          {rows.map((row, at) => (
            <LazyRow
              key={row.key}
              row={row}
              threadId={threadId}
              eager={
                at >= rows.length - EAGER ||
                [rowOfMatch, rowOfShown].some((row) => row >= 0 && Math.abs(at - row) < EAGER)
              }
              revealed={at === rowOfMatch && match ? match.item : at === rowOfShown && shown ? shown.item : null}
              whenNear={whenNear}
              working={working}
            />
          ))}
          {children}
        </div>
      </div>
      {away && (
        <button
          type="button"
          className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-line bg-panel px-3 py-1 text-xs shadow-lg hover:bg-line"
          onClick={follow}
        >
          <Icon name="arrowDown" />
          Jump to latest
        </button>
      )}
    </div>
  )
}
