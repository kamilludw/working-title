import { RegistryContext, useAtom } from '@effect/atom-react'
import {
  Fragment,
  type ReactNode,
  type Ref,
  type RefCallback,
  type RefObject,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { flushSync } from 'react-dom'
import type { Item, ItemId, ThreadId, Worked } from '../shared/domain.ts'
import { useAppCommands } from './commands.ts'
import { textOf } from './copying.ts'
import { FindBar } from './FindBar.tsx'
import { FinishLine } from './FinishLine.tsx'
import { WrittenContext } from './files/FileLink.tsx'
import { writtenBy } from './files/links.ts'
import { finderFor, type Match, nthOf, rangesIn, termFor } from './finding.ts'
import { foldWork, isWork, keyOf, piecesOf, type Work } from './finishedWork.ts'
import { Icon } from './Icon.tsx'
import { RowView } from './ItemView.tsx'
import { forget, wasOpened } from './opened.ts'
import { asQuote } from './review.ts'
import { afterReply, comesLate, endOfTurn, isReply, ownMessage, type Row, replyAtEnd, toRows } from './rows.ts'
import { useShortenLast } from './ShortAnswer.tsx'
import { StayContext } from './stay.ts'
import { revealChatAtom, type Target, targetAtom } from './ui.ts'
import { useHandToChat } from './useGit.ts'
import { WorkLine } from './WorkLine.tsx'

/** The row at the top, and how far below the top edge it starts. */
interface Reading {
  readonly key: string
  readonly offset: number
  /** The start of a reply that may fit. That only shows once it is in sight: a panel can hide the chat. */
  readonly mayFit?: boolean
  /** The start of a reply that outgrew the view. It gives way if its turn goes on: then it was only a remark. */
  readonly mayGiveWay?: boolean
}
/** Where the user was in chats that they left. Not there for those that they left at the end. */
const readings = new Map<ThreadId, Reading>()
/** An item of each line of finished work that is open. */
const openWork = new Map<ThreadId, ReadonlyArray<ItemId>>()

const readingIn = (scroller: Element, log: Element): Reading | null => {
  const { top } = scroller.getBoundingClientRect()
  const rows = [...log.querySelectorAll<HTMLElement>(':scope > [data-key]')]
  const row = rows.find((row) => row.getBoundingClientRect().bottom > top) ?? rows.at(-1)
  return row?.dataset.key ? { key: row.dataset.key, offset: row.getBoundingClientRect().top - top } : null
}

/** Less than there is between rows, so that nothing of the one before it shows. */
const ABOVE = 12
const startOfReply = (items: ReadonlyArray<Item>, from: ItemId | null): Reading | null => {
  const reply = replyAtEnd(items, from)
  return reply && { key: reply.id, offset: ABOVE, mayFit: true }
}

/** Where a row is, or the one that an item has joined. Work that is open has its items too, before their own rows. */
const rowAt = (rows: ReadonlyArray<Row>, key: string | undefined) =>
  key === undefined ? -1 : rows.findLastIndex((row) => row.key === key || row.items.some(({ id }) => id === key))

const below = ({ clientHeight, scrollHeight, scrollTop }: Element) => scrollHeight - scrollTop - clientHeight
const isAtEnd = (element: Element) => below(element) < 40

/** Rows at the end, and on both sides of a match, that don't wait: a screenful, however small they are. */
const EAGER = 20

/** How high a row will be, more or less, so that the scroll bar is right before the row is there. */
const heightOf = ({ items: [{ content }, ...others] }: Row) =>
  others.length === 0 && 'text' in content && content._tag !== 'Reasoning'
    ? 24 * Math.ceil((content.text.length + 1) / 90)
    : 32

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
  readonly looked: number
  readonly eager: boolean
  readonly working: boolean
  readonly late: boolean
  readonly whenNear: WhenNear
  readonly keep: RefCallback<HTMLElement>
}) => {
  const { late, looked, revealed, row, threadId, whenNear, working } = props
  const [near, setNear] = useState(props.eager)
  const element = useRef<HTMLDivElement>(null)
  useEffect(() => {
    // As a transition: many at once must not stop the scrolling.
    if (!near && element.current) return whenNear(element.current, () => startTransition(() => setNear(true)))
  }, [near, whenNear])
  if (props.eager && !near) setNear(true)
  return (
    <div ref={element} data-key={row.key} style={near ? undefined : { height: heightOf(row) }}>
      {near && (
        <RowView
          row={row}
          threadId={threadId}
          revealed={revealed}
          looked={looked}
          working={working}
          late={late}
          keep={props.keep}
        />
      )}
    </div>
  )
}

const NOTHING = finderFor('')
/** How long what was gone to is marked. */
const FLASH = 2_000

/** In each box that scrolls: `scrollIntoView` only knows elements, and the one around a match can be longer than its box. */
const centre = (range: Range) => {
  for (let box = range.startContainer.parentElement; box; box = box.parentElement) {
    if (!/auto|scroll/.test(getComputedStyle(box).overflowY)) continue
    const [match, seen] = [range.getBoundingClientRect(), box.getBoundingClientRect()]
    box.scrollTop += (match.top + match.bottom - seen.top - seen.bottom) / 2
  }
}

const isElsewhere = () => document.activeElement?.closest('.cm-editor, [data-screen]') != null

/** What is selected, if that begins in the chat. */
const quotable = () => {
  const selection = getSelection()
  if (!selection || selection.isCollapsed || selection.toString().trim() === '') return null
  const { startContainer: at } = selection.getRangeAt(0)
  return (at instanceof Element ? at : at.parentElement)?.closest('[role=log]') ? selection : null
}

export interface TranscriptControls {
  /** The user sent something: goes to the end, stays there, and folds the work before it. */
  readonly follow: () => void
}

/** The items of a chat, and after them whatever is happening now. */
export const Transcript = ({
  children,
  controls,
  items,
  onFound,
  opensAt,
  settled,
  threadId,
  waiting,
  worked,
  working,
}: {
  readonly threadId: ThreadId
  readonly items: ReadonlyArray<Item>
  readonly working: boolean
  /** Nothing goes on by itself any more, nor does a check decide that yet. */
  readonly settled: boolean
  readonly worked: Worked | null
  /** Something in `children` waits for the user. */
  readonly waiting: boolean
  /** Only counts at first. `before` is where the user left it, a message the one whose reply to begin with. */
  readonly opensAt: 'before' | 'end' | { readonly replyTo: ItemId | null }
  readonly controls: Ref<TranscriptControls>
  /** The user is done with finding. */
  readonly onFound: () => void
  readonly children: ReactNode
}) => {
  const scroller = useRef<HTMLDivElement>(null)
  const log = useRef<HTMLDivElement>(null)
  const whenNear = useWhenNear(scroller)
  const pieces = useMemo(() => piecesOf(toRows(items)), [items])
  const [reading] = useState(() => {
    if (opensAt === 'end') return null
    return opensAt === 'before' ? (readings.get(threadId) ?? null) : startOfReply(items, opensAt.replyTo)
  })
  /** The work that folds: what was over when the chat was opened, or when the user sent a message. */
  const [finished, setFinished] = useState<ReadonlySet<string>>(() => new Set(pieces.slice(0, -1).map(keyOf)))
  /** An item of each finished work that is open. */
  const [opened, setOpened] = useState<ReadonlySet<string>>(
    () =>
      new Set([
        ...(openWork.get(threadId) ?? []),
        ...items.map(({ id }) => id).filter(wasOpened),
        ...(reading ? [reading.key] : []),
      ]),
  )
  const rows = useMemo(() => foldWork(items, pieces, finished, opened), [items, pieces, finished, opened])
  useLayoutEffect(() => {
    // While the chat loads, nothing is known of its lines.
    if (rows.length === 0) return
    openWork.set(
      threadId,
      rows.filter((row) => isWork(row) && row.isOpen).map(({ items: [{ id }] }) => id),
    )
  }, [rows])
  const to = settled ? (worked?.to ?? null) : null
  const end = useMemo(() => (to === null ? -1 : endOfTurn(rows, to)), [rows, to])
  const written = useMemo(() => writtenBy(items, threadId), [items, threadId])
  // The items change with every word that streams in, and all links would be drawn again.
  const links = useMemo(() => written, [JSON.stringify([...written])])

  // Its row may have joined the one before it.
  const rowOfReading = useMemo(() => rowAt(rows, reading?.key), [rows, reading])
  /** Until the user moves: rows above it only get their real height once they are near. `top` is where that led to. */
  const held = useRef(reading && { ...reading, top: 0 })
  const following = useRef(reading === null)
  const lastTop = useRef(0)
  const lastScale = useRef(devicePixelRatio)
  /** For the button. The ref is what counts: it is right between renders too. */
  const [away, setAway] = useState(reading !== null)
  /** The newest reply, while nothing came after it. */
  const newest = useRef<Item | null>(null)
  /** The one that was last compared with the view, which changes with every word. */
  const compared = useRef<Item | null>(null)
  /** What the user has seen the end of, or was held already. No reply among them is held. */
  const [passed] = useState(() => new Set(items.map(({ id }) => id)))
  const newestPiece = useRef('')
  const setFollowing = (on: boolean) => {
    if (on && !following.current && newest.current) passed.add(newest.current.id)
    held.current = null
    readings.delete(threadId)
    following.current = on
    setAway(!on)
    // Whoever reads the newest work would see it fold when a message that waits goes.
    const { current: piece } = newestPiece
    if (!on) setFinished((finished) => (finished.has(piece) ? finished.difference(new Set([piece])) : finished))
  }
  const goToEnd = () => {
    const element = scroller.current
    if (!element) return
    element.scrollTop = element.scrollHeight
    lastTop.current = element.scrollTop
  }
  const follow = () => {
    stepped.current = null
    setFollowing(true)
    goToEnd()
  }
  const foldFinished = () => {
    // While it works, what is sent waits for the end, and the user may read by then.
    setFinished(new Set((working ? pieces.slice(0, -1) : pieces).map(keyOf)))
    const open = log.current?.querySelectorAll<HTMLElement>(':scope > [data-key]:has(details[open])') ?? []
    setOpened(
      new Set([
        ...(openWork.get(threadId) ?? []),
        // Several in one row are only open there, and what isn't near isn't there.
        ...[...open].flatMap(({ dataset }) => dataset.key ?? []),
        ...items.map(({ id }) => id).filter(wasOpened),
      ]),
    )
  }
  useImperativeHandle(controls, () => ({
    follow: () => {
      follow()
      foldFinished()
    },
  }))
  const goBack = () => {
    const element = scroller.current
    const row = held.current && log.current?.querySelector(`:scope > [data-key="${CSS.escape(held.current.key)}"]`)
    if (!element || !row || !held.current) return
    element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - held.current.offset
    held.current.top = element.scrollTop
    if (!held.current.mayFit || element.clientHeight === 0) return
    // A reply that fits is as good as read.
    if (isAtEnd(element)) follow()
    else held.current = { ...held.current, mayFit: false }
  }
  /** Only as the reply grows: one that no longer fits as the view got smaller stays at its end. */
  const holdStart = () => {
    const { current: reply } = newest
    const element = scroller.current
    // Behind a tall terminal nothing has a height.
    if (!element || !reply || !following.current || element.clientHeight === 0 || compared.current === reply) return
    compared.current = reply
    if (passed.has(reply.id)) return
    goToEnd()
    const row = log.current?.querySelector(`:scope > [data-key="${CSS.escape(reply.id)}"]`)
    if (!row || row.getBoundingClientRect().top - element.getBoundingClientRect().top >= ABOVE) return
    passed.add(reply.id)
    following.current = false
    held.current = { key: reply.id, offset: ABOVE, mayGiveWay: true, top: 0 }
    goBack()
    setAway(below(element) >= 1)
  }
  useLayoutEffect(() => {
    const newest = pieces.at(-1)
    newestPiece.current = newest ? keyOf(newest) : ''
  }, [pieces])
  // It may have gone meanwhile, with a message that was taken back.
  useLayoutEffect(() => {
    if (!held.current || rows.length === 0) return
    const row = rows[rowAt(rows, held.current.key)]
    if (row) held.current = { ...held.current, key: row.key }
    else follow()
  }, [rows])
  useLayoutEffect(() => {
    if (items.length === 0) return
    // Before the newest reply is known: that one may be held in turn, as the user didn't go to its end.
    if (held.current?.mayGiveWay) {
      const after = afterReply(items, held.current.key)
      if (after === 'more' || (after === null && waiting)) follow()
      else if (after !== null || settled) held.current = { ...held.current, mayGiveWay: false }
    }
    const reply = items.findLast(isReply)
    newest.current = reply && afterReply(items, reply.id) === null ? reply : null
    // What waits is below it, in sight.
    if (waiting && newest.current) passed.add(newest.current.id)
    holdStart()
  }, [items, waiting, settled])
  // New output, rows that turn out higher than expected, images that load, a message box that grows.
  useLayoutEffect(() => {
    const [element, content] = [scroller.current, log.current]
    if (!element || !content) return
    goBack()
    const observer = new ResizeObserver(() => {
      holdStart()
      if (following.current) return goToEnd()
      goBack()
      if (!following.current) setAway(below(element) >= 1)
    })
    observer.observe(element)
    observer.observe(content)
    return () => {
      observer.disconnect()
      if (following.current) return void readings.delete(threadId)
      // Behind a tall terminal nothing has a place.
      const reading = held.current ?? (element.clientHeight === 0 ? null : readingIn(element, content))
      if (reading) readings.set(threadId, reading)
    }
  }, [])
  const onScroll = () => {
    const element = scroller.current ?? document.documentElement
    const { scrollTop } = element
    const wasKept = kept.current === scrollTop
    kept.current = null
    const isUp = scrollTop < lastTop.current
    lastTop.current = scrollTop
    // Another zoom or display rounds the place to its own pixels: that isn't the user.
    const isRounded = lastScale.current !== devicePixelRatio
    lastScale.current = devicePixelRatio
    if (isRounded || wasKept || held.current?.top === scrollTop) return
    // First, as the end itself comes up when what is above it gets shorter.
    if (below(element) < 1) setFollowing(true)
    // Only the user goes up. Rows that grow leave the end further down.
    else if (isUp) setFollowing(false)
    else if (isAtEnd(element)) setFollowing(true)
    else if (held.current) setFollowing(false)
  }
  const stay = useCallback((opens: boolean) => {
    setFollowing(false)
    if (opens) return
    // This may be the end again. Not when only nearly: following would move it by the rest.
    requestAnimationFrame(() => scroller.current && below(scroller.current) < 1 && setFollowing(true))
  }, [])

  const toggle = useCallback((work: Work) => {
    const { isOpen, items } = work
    const ids = items.map(({ id }) => id)
    stay(!isOpen)
    if (isOpen) forget(ids)
    flushSync(() =>
      setOpened((opened) => (isOpen ? opened.difference(new Set<string>(ids)) : new Set(opened).add(items[0].id))),
    )
  }, [])

  /** The open item that this commit takes out, as it joins a row that draws it anew, and where it was. */
  const gone = useRef<{ readonly id: string | undefined; readonly top: number } | null>(null)
  /** Where putting one back led to: that isn't the user who scrolls. */
  const kept = useRef<number | null>(null)
  const keep = useCallback((element: HTMLElement | null) => {
    const view = scroller.current
    if (!element || !view) return
    const id = element.dataset.item
    const { current: was } = gone
    if (was && was.id === id && !following.current && !held.current) {
      const { scrollTop } = view
      view.scrollTop += element.getBoundingClientRect().top - was.top
      if (view.scrollTop !== scrollTop) kept.current = view.scrollTop
    }
    return () => {
      if (following.current || !element.querySelector('details[open]')) return
      const [{ bottom, top }, seen] = [element.getBoundingClientRect(), view.getBoundingClientRect()]
      if (bottom <= seen.top || top >= seen.bottom) return
      gone.current = { id, top }
      // Only for this commit: later the user may have scrolled.
      queueMicrotask(() => {
        gone.current = null
      })
    }
  }, [])

  /** What the user looks for. Null while they don't. */
  const [query, setQuery] = useState<string | null>(null)
  const isFinding = query !== null
  /** Which match is in sight. Those that arrive meanwhile come after it. */
  const [at, setAt] = useState(0)
  /** What a search in all chats led to. It counts as the match until the user looks for more, whatever comes before it. */
  const [led, setLed] = useState<Match | null>(null)
  /** How often the user looked for something or went to another match. */
  const [looks, setLooks] = useState(0)
  const countLook = () => setLooks((looks) => looks + 1)
  /** Changes when the user asks for the field again. */
  const [asked, setAsked] = useState(0)
  /** The message of the user's that was gone to last. `top` is where that led to: near the end it isn't at the top edge. */
  const stepped = useRef<{ readonly item: ItemId; readonly at: number; readonly top: number } | null>(null)
  /** Follows the query once the user stops typing, as looking through a long chat takes a moment. */
  const [finder, setFinder] = useState(NOTHING)
  const typing = useRef<ReturnType<typeof setTimeout>>(undefined)
  const found = useMemo(() => finder.lookIn(items), [items, finder])
  const match = useMemo(() => led ?? found.matchAt(at), [found, at, led])
  const lookFor = (query: string) => {
    clearTimeout(typing.current)
    const next = finderFor(query)
    setFinder(next)
    countLook()
    // The newest: that is where the user mostly is.
    setAt(Math.max(0, next.lookIn(items).count - 1))
  }
  const registry = useContext(RegistryContext)
  // Drawn at once: what is hidden can neither scroll nor have the focus.
  const uncover = () => flushSync(() => registry.set(revealChatAtom, undefined))
  useAppCommands([
    {
      id: 'find',
      title: 'Find in chat',
      when: () => !isElsewhere(),
      run: () => {
        uncover()
        if (led !== null) {
          const index = items.findIndex(({ id }) => id === led.item)
          setAt(finder.lookIn(items.slice(0, Math.max(0, index))).count + led.nth)
          setLed(null)
          countLook()
        }
        // What a search in all chats led here for, if it did.
        setQuery((query) => query ?? finder.query)
        setAsked(Date.now())
      },
    },
  ])
  const hand = useHandToChat()
  const quote = () => {
    const selection = quotable()
    if (selection) hand(threadId, asQuote(textOf(selection)))
  }
  useAppCommands([
    { id: 'send-selection', title: 'Quote', when: () => quotable() !== null, keysOnly: true, run: quote },
  ])
  useEffect(() => window.bridge.onQuote(quote), [threadId])
  const shorten = useShortenLast(threadId, items)
  useAppCommands(shorten ? [{ id: 'shorten', run: () => void shorten() }] : [])
  const openWorkWith = (item: ItemId) => {
    const row = rows[rowAt(rows, item)]
    if (row && isWork(row)) setOpened((opened) => new Set(opened).add(item))
  }
  const matched = match && `${match.item} ${match.nth}`
  const [lastMatched, setLastMatched] = useState<string | null>(null)
  // Not in an effect, as for `useOpen`. Once for each match, so that the user can still close it.
  if (matched !== lastMatched) {
    setLastMatched(matched)
    if (match) openWorkWith(match.item)
  }
  const rowOfMatch = useMemo(() => rowAt(rows, match?.item), [rows, match?.item])

  /** What the user chose elsewhere, such as in the search of all chats. */
  const [target, setTarget] = useAtom(targetAtom)
  const [shown, setShown] = useState<Target | null>(null)
  const rowOfShown = useMemo(() => rowAt(rows, shown?.itemId), [rows, shown])
  if (target?.threadId === threadId && target !== shown && rowAt(rows, target.itemId) >= 0) {
    setShown(target)
    openWorkWith(target.itemId)
    if (target.query !== undefined) {
      const item = items.find(({ id }) => id === target.itemId)
      const term = item ? termFor(item, target.query) : null
      setQuery(null)
      countLook()
      setFinder(finderFor(term ?? ''))
      setLed(
        item && term !== null
          ? { item: item.id, nth: target.rest === undefined ? 0 : nthOf(item, term, target.rest) }
          : null,
      )
    }
  }
  const place = (scroller: Element, log: Element) => {
    const { current: last } = stepped
    // Rows get their real height just after they are gone to, which moves what is in sight.
    if (last && (last.top === scroller.scrollTop || Date.now() - last.at < 1_000)) return rowAt(rows, last.item)
    const reading = readingIn(scroller, log)
    const at = rows.findIndex(({ key }) => key === reading?.key)
    // Its start is out of sight.
    return reading && reading.offset < -1 ? at + 0.5 : at
  }
  const step = (by: 1 | -1) => () => {
    uncover()
    const [element, content] = [scroller.current, log.current]
    if (!element || !content) return
    const itemId = ownMessage(rows, place(element, content), by)
    if (itemId === null) {
      if (by === 1) follow()
      return
    }
    stepped.current = { item: itemId, at: Date.now(), top: -1 }
    setTarget({ threadId, itemId, passing: true })
  }
  useAppCommands([
    { id: 'next-message', run: step(1) },
    { id: 'previous-message', run: step(-1) },
  ])
  useEffect(() => {
    if (target?.threadId !== threadId || target !== shown) return
    const element = log.current?.querySelector(`[data-item="${CSS.escape(target.itemId)}"]`)
    if (!element) return
    setFollowing(false)
    element.scrollIntoView({ block: 'start' })
    if (stepped.current?.item === target.itemId && scroller.current)
      stepped.current = { ...stepped.current, top: scroller.current.scrollTop }
    const outlineOffset = '4px'
    element.firstElementChild?.animate(
      [
        { outline: '2px solid var(--accent)', outlineOffset },
        { outline: '2px solid transparent', outlineOffset },
      ],
      FLASH,
    )
    setTarget(null)
  }, [target, shown])
  useEffect(() => {
    const element = match && log.current?.querySelector(`[data-item="${CSS.escape(match.item)}"]`)
    if (!element) return
    setFollowing(false)
    const mark = () => {
      const ranges = rangesIn(element, finder.query)
      const now = ranges[Math.min(match.nth, ranges.length - 1)]
      CSS.highlights.set('find', new Highlight(...ranges))
      CSS.highlights.set('find-now', new Highlight(...(now ? [now] : [])))
      return now
    }
    const now = mark()
    const target = now?.startContainer.parentElement ?? element
    target.scrollIntoView({ block: 'center' })
    if (now) centre(now)
    // Text that streams in, or code that gets its colours, leaves the marks behind.
    const observer = new MutationObserver(mark)
    observer.observe(element, { childList: true, characterData: true, subtree: true })
    const unmark = () => {
      observer.disconnect()
      CSS.highlights.clear()
    }
    // Without the bar, for as long as the outline.
    const timer = isFinding ? undefined : setTimeout(unmark, FLASH)
    return () => {
      clearTimeout(timer)
      unmark()
    }
  }, [match?.item, match?.nth, finder, isFinding, looks])

  return (
    <div className="@container relative flex min-h-0 flex-1 flex-col">
      {isFinding && (
        <FindBar
          key={asked}
          label="Find in chat"
          query={query}
          at={at + 1}
          count={found.count}
          stale={query !== finder.query}
          onQuery={(query) => {
            setQuery(query)
            clearTimeout(typing.current)
            if (query === '') lookFor('')
            // Back at what it looked for last, looking again would only undo a step.
            else if (query !== finder.query) typing.current = setTimeout(lookFor, 120, query)
          }}
          onStep={(step) => {
            if (query !== finder.query) lookFor(query)
            else {
              countLook()
              setAt((at + step + found.count) % found.count)
            }
          }}
          onClose={() => {
            setQuery(null)
            lookFor('')
            // It may have ended where the newest is.
            onScroll()
            onFound()
          }}
        />
      )}
      <div
        ref={scroller}
        className="flex-1 overflow-y-auto [--bars:calc(100cqw-100%)] [scrollbar-gutter:stable_both-edges]"
        onScroll={onScroll}
      >
        <div
          ref={log}
          role="log"
          aria-label="Transcript"
          // The room for a scroll bar comes off the edges, so that the text is as wide as the message box.
          className="mx-auto max-w-[calc(48rem-var(--bars))] space-y-4 wrap-anywhere px-[calc((2.5rem-var(--bars))/2)] py-6"
        >
          <StayContext value={stay}>
            <WrittenContext value={links}>
              {rows.map((row, at) => (
                <Fragment key={row.key}>
                  {isWork(row) ? (
                    <div data-key={row.key}>
                      <WorkLine work={row} threadId={threadId} onToggle={toggle} />
                    </div>
                  ) : (
                    <LazyRow
                      row={row}
                      threadId={threadId}
                      eager={
                        at >= rows.length - EAGER ||
                        [rowOfMatch, rowOfShown, rowOfReading].some((row) => row >= 0 && Math.abs(at - row) < EAGER)
                      }
                      revealed={
                        at === rowOfMatch && match
                          ? match.item
                          : at === rowOfShown && shown && !shown.passing
                            ? shown.itemId
                            : null
                      }
                      looked={at === rowOfMatch ? looks : 0}
                      whenNear={whenNear}
                      keep={keep}
                      working={working}
                      late={comesLate(rows, at)}
                    />
                  )}
                  {at === end && worked && to !== null && <FinishLine from={worked.from} to={to} />}
                </Fragment>
              ))}
            </WrittenContext>
          </StayContext>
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
