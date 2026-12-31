import {
  Fragment,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { useModal } from './useModal.ts'

export interface Choice {
  readonly id: string
  readonly title: string
  /** After the title, less important. */
  readonly detail?: string | undefined
  readonly icon?: ReactNode
  readonly keys?: string | undefined
  /** On a second line. */
  readonly below?: ReactNode
  /** At the end, say when it was, or what is being done with it. */
  readonly aside?: string | undefined
  /** A heading, shown above the first of those that follow each other with the same one. */
  readonly group?: string
  readonly run: () => void
  /** Something else to do with it: a button at the end, or ⌘Enter. */
  readonly other?: {
    readonly icon: IconName
    readonly label: string
    readonly run: () => void
    /** It takes a while and closes the list itself, so that the list can say so until then. */
    readonly stays?: true
  }
}

/** For a list that several can be taken from at once: ⌘Enter or ⌘-click ticks one. */
interface Ticks {
  readonly ids: ReadonlySet<string>
  readonly onTick: (id: string) => void
  /** What Enter does with them, once there is one. */
  readonly label: string
  readonly run: () => void
}

/** A search box over the window. The first choice is marked, and Enter picks what is marked. */
export const Palette = (props: {
  readonly label: string
  readonly placeholder: string
  readonly choicesFor: (query: string) => ReadonlyArray<Choice>
  /** Instead of the choices, say while they load. */
  readonly note?: string | null
  /** The choices are still those for what was typed before. Enter waits for the right ones. */
  readonly stale?: boolean
  readonly initial?: string
  readonly onQuery?: (query: string) => void
  readonly ticks?: Ticks
  readonly onClose: () => void
}) => {
  const { close, dialog } = useModal(props.onClose)
  const marked = useRef<HTMLDivElement>(null)
  const list = useId()
  const [query, setQuery] = useState(props.initial ?? '')
  /** By its id too, as others can come above it later. */
  const [mark, setMark] = useState<{ readonly id?: string | undefined; readonly index: number }>({ index: 0 })
  const [picking, setPicking] = useState(false)
  const choices = props.choicesFor(query)
  const markedAt = choices.findIndex(({ id }) => id === mark.id)
  const at = markedAt === -1 ? Math.min(mark.index, choices.length - 1) : markedAt
  const setIndex = (index: number) => setMark({ id: choices[index]?.id, index })
  const shownId = props.stale ? undefined : choices[at]?.id
  // Also the first one, once it is seen.
  useLayoutEffect(() => {
    if (shownId !== undefined) setMark({ id: shownId, index: at })
  }, [shownId, query])
  useLayoutEffect(() => {
    marked.current?.scrollIntoView({ block: 'nearest' })
  }, [at, query])

  const { ticks } = props
  const hasTicked = ticks !== undefined && ticks.ids.size > 0
  const take = () => {
    close()
    ticks?.run()
  }
  const pick = (choice: Choice | Choice['other']) => {
    if (!choice) return
    // First, so that the focus is back before the choice moves it.
    if (!('stays' in choice)) close()
    choice.run()
  }
  useEffect(() => {
    if (!picking || props.stale) return
    setPicking(false)
    pick(choices[0])
  }, [picking, props.stale])
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
    if (step && choices.length > 0) setIndex((at + step + choices.length) % choices.length)
    else if (event.key === 'Enter' && props.stale) setPicking(true)
    else if (event.key === 'Enter' && ticks && event.metaKey) choices[at] && ticks.onTick(choices[at].id)
    else if (event.key === 'Enter' && hasTicked) take()
    else if (event.key === 'Enter')
      pick(event.metaKey || event.ctrlKey ? (choices[at]?.other ?? choices[at]) : choices[at])
    else return
    event.preventDefault()
  }
  return (
    <dialog
      {...dialog}
      aria-label={props.label}
      className="mx-auto mt-[12vh] w-[min(40rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
    >
      <input
        // biome-ignore lint/a11y/noAutofocus: the whole point of the dialog.
        autoFocus
        role="combobox"
        aria-label={props.label}
        aria-expanded
        aria-controls={list}
        aria-activedescendant={choices[at] && `${list}-${at}`}
        placeholder={props.placeholder}
        className="w-full border-b border-line bg-transparent px-4 py-3"
        // It always has the focus, so showing that says nothing.
        style={{ outline: 'none' }}
        value={query}
        onChange={({ target }) => {
          setQuery(target.value)
          setMark({ index: 0 })
          setPicking(false)
          props.onQuery?.(target.value)
        }}
        onKeyDown={onKeyDown}
        // What is typed goes after what it opened with.
        onFocus={({ target }) => target.setSelectionRange(target.value.length, target.value.length)}
      />
      <div
        id={list}
        role="listbox"
        aria-label={props.label}
        // Or Tab would stop here, as it scrolls.
        tabIndex={-1}
        // Only when it takes a while, or it would flash with every letter.
        className={`max-h-[50vh] overflow-y-auto p-1 text-[13px] ${props.stale ? 'opacity-50 transition-opacity delay-200' : ''}`}
      >
        {choices.map((choice, row) => (
          <Fragment key={choice.id}>
            {choice.group !== undefined && choice.group !== choices[row - 1]?.group && (
              <div role="presentation" className="px-3 pt-2 pb-1 text-xs text-muted">
                {choice.group}
              </div>
            )}
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: the search box has the focus and the keys. */}
            <div
              ref={row === at ? marked : null}
              id={`${list}-${row}`}
              role="option"
              tabIndex={-1}
              aria-selected={row === at}
              className="flex cursor-default items-center gap-2 rounded px-3 py-1.5 aria-selected:bg-line"
              onPointerMove={() => setIndex(row)}
              onPointerDown={(event) => event.preventDefault()}
              aria-checked={ticks?.ids.has(choice.id)}
              // Once one is ticked, a click without ⌘ must not leave the others behind.
              onClick={({ metaKey }) => (ticks && (metaKey || hasTicked) ? ticks.onTick(choice.id) : pick(choice))}
            >
              {hasTicked && <Icon name="check" className={ticks.ids.has(choice.id) ? '' : 'invisible'} />}
              {choice.icon}
              {choice.below ? (
                <span className="min-w-0 flex-1">
                  <span className="block truncate">
                    {choice.title} <span className="text-muted">{choice.detail}</span>
                  </span>
                  <span className="block truncate text-xs text-muted">{choice.below}</span>
                </span>
              ) : (
                <>
                  <span className="truncate">{choice.title}</span>
                  <span className="min-w-0 flex-1 truncate text-muted">{choice.detail}</span>
                </>
              )}
              {choice.aside && <span className="shrink-0 text-xs text-muted">{choice.aside}</span>}
              {choice.other && (
                <IconButton
                  icon={choice.other.icon}
                  label={choice.other.label}
                  title={`${choice.other.label} ⌘⏎`}
                  tabIndex={-1}
                  onClick={(event) => {
                    event.stopPropagation()
                    pick(choice.other)
                  }}
                />
              )}
              {choice.keys && <kbd className="shrink-0 font-sans text-xs text-muted">{choice.keys}</kbd>}
            </div>
          </Fragment>
        ))}
        {(props.note || choices.length === 0) && (
          <p role="status" className="px-3 py-1.5 text-muted">
            {props.note ?? 'Nothing found.'}
          </p>
        )}
      </div>
      {ticks && (hasTicked || choices.length > 1) && (
        <div className="flex justify-end border-t border-line px-4 py-2 text-xs text-muted">
          {hasTicked ? (
            <button type="button" className="flex gap-2 text-text" onClick={take}>
              {ticks.label} <kbd className="font-sans text-muted">⏎</kbd>
            </button>
          ) : (
            '⌘⏎ ticks several'
          )}
        </div>
      )}
    </dialog>
  )
}
