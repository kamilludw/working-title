import { RegistryContext, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { type MouseEvent, type ReactNode, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { Item, ItemId, ThreadId } from '../shared/domain.ts'
import { timeOf } from './ages.ts'
import { transcriptAtom } from './backend.ts'
import { decode } from './figures.ts'
import { todayAtom } from './now.ts'
import { type Source, sourceOf } from './sources.ts'
import { targetAtom } from './ui.ts'

/** By chat as it is now: what comes later can only change what is found for an answer that is still being written. */
const known = new WeakMap<ReadonlyArray<Item>, Map<string, Source | null>>()

/** An agent's text. A click on a number in it shows the output that it comes from, if the chat has it. */
export const Sourced = (props: {
  readonly threadId: ThreadId
  readonly answer: ItemId
  readonly children: ReactNode
}) => {
  const { answer, threadId } = props
  const registry = useContext(RegistryContext)
  const [open, setOpen] = useState<{ readonly source: Source; readonly number: HTMLElement } | null>(null)
  const sourceAt = (target: EventTarget) => {
    const number = target instanceof Element ? target.closest<HTMLDataElement>('data[data-others]') : null
    const chat = registry.get(transcriptAtom(threadId))
    if (!number || !AsyncResult.isSuccess(chat)) return null
    const { items } = chat.value
    const { others = '' } = number.dataset
    const sources = known.get(items) ?? new Map<string, Source | null>()
    known.set(items, sources)
    const key = [answer, number.value, others].join(' ')
    let source = sources.get(key)
    if (source === undefined) {
      source = sourceOf(items, answer, decode(number.value), others.split(' ').filter(Boolean).map(decode))
      sources.set(key, source)
    }
    number.toggleAttribute('data-sourced', source !== null)
    return source && { source, number }
  }
  const show = ({ target }: MouseEvent) => {
    // The end of a selection is a click too.
    if (document.getSelection()?.isCollapsed !== false) setOpen(sourceAt(target))
  }
  return (
    <>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: every number would be a stop of Tab. */}
      <div onPointerOver={({ target }) => void sourceAt(target)} onClick={show}>
        {props.children}
      </div>
      {open && <SourceMenu threadId={threadId} {...open} onClose={() => setOpen(null)} />}
    </>
  )
}

const TEXT = 'whitespace-pre-wrap wrap-anywhere font-mono leading-4'

const SourceMenu = (props: {
  readonly threadId: ThreadId
  readonly source: Source
  readonly number: HTMLElement
  readonly onClose: () => void
}) => {
  const { isCut, item, number, ran, rest, shown } = props.source
  const menu = useRef<HTMLDivElement>(null)
  const today = useAtomValue(todayAtom)
  const goTo = useAtomSet(targetAtom)
  useLayoutEffect(() => menu.current?.showPopover({ source: props.number }), [props.number])
  return (
    // Without the height of a menu, which would rather shrink than go above the number.
    <div
      ref={menu}
      popover="auto"
      role="dialog"
      aria-label="Source"
      data-repeated
      className="menu max-h-none! w-112 max-w-[calc(100vw-1rem)] [position-area:bottom_span-right] [position-try-fallbacks:flip-inline,flip-block,flip-block_flip-inline]"
      onToggle={({ newState }) => newState === 'closed' && props.onClose()}
    >
      <div className="space-y-2 p-2">
        <pre className={`${TEXT} max-h-32 overflow-y-auto text-muted`}>{ran}</pre>
        <pre className={TEXT}>
          {isCut.before && '…'}
          {shown.slice(0, number.start)}
          <mark className="rounded-xs bg-warn/30 text-inherit">{shown.slice(number.start, number.end)}</mark>
          {shown.slice(number.end)}
          {isCut.after && '…'}
        </pre>
        <div className="flex items-center justify-between text-muted">
          <span>{item.at !== undefined && timeOf(item.at, today)}</span>
          <button
            type="button"
            className="rounded px-2 py-0.5 text-text hover:bg-line"
            onClick={() => {
              props.onClose()
              goTo({ threadId: props.threadId, itemId: item.id, query: shown, rest })
            }}
          >
            Go to step
          </button>
        </div>
      </div>
    </div>
  )
}
