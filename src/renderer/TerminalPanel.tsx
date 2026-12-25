import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { Place, ThreadId } from '../shared/domain.ts'
import { failureAsText, inCodeBlock } from '../shared/failure.ts'
import type { Command, Terminal, TerminalId } from '../shared/rpc/terminal.ts'
import { walkTabs } from './arrows.ts'
import { useAppCommands, withKeys } from './commands.ts'
import { FindBar } from './FindBar.tsx'
import { Icon, IconButton } from './Icon.tsx'
import { addToDraft } from './review.ts'
import {
  activeAtom,
  commandsOpenAtom,
  focusAtom,
  terminalsAtom,
  useOpenTerminal,
  useRun,
  useToggleTerminal,
} from './terminal/state.ts'
import { type TerminalView, viewOf } from './terminal/view.ts'
import { draftAtom, revealAtom, terminalTallAtom } from './ui.ts'

export const focusMessage = () => document.querySelector<HTMLElement>('textarea[aria-label="Message"]')?.focus()

const NO_PASS = 'No test seen to pass'
const State = ({ command, state }: Terminal) => {
  if (command === null) return <Icon name="terminal" />
  if (state._tag === 'Running')
    return (
      <span className="grid size-3.5 place-items-center">
        {/* Still: a dev server runs for hours, and a pulse kept the processor at 5 percent all that time. */}
        <span className="size-1.5 rounded-full bg-accent" />
        <span className="sr-only">Running</span>
      </span>
    )
  const [icon, colour, label] =
    state._tag === 'NoPass'
      ? (['alert', 'text-muted', NO_PASS] as const)
      : state.code === 0
        ? (['check', 'text-accent', 'Succeeded'] as const)
        : (['alert', 'text-bad', 'Failed'] as const)
  return (
    <>
      <Icon name={icon} className={colour} />
      <span className="sr-only">{label}</span>
    </>
  )
}

/** Puts text for the agent in the message box, and shows that. */
const useSend = (threadId: ThreadId) => {
  const setDraft = useAtomSet(draftAtom(threadId))
  const setTall = useAtomSet(terminalTallAtom)
  const reveal = useAtomSet(revealAtom)
  return (text: string) => {
    setDraft((draft) => addToDraft(draft, text))
    setTall(false)
    reveal(undefined)
    // The chat may have been hidden until now.
    setTimeout(focusMessage)
  }
}

const SendToChat = (props: {
  readonly threadId: ThreadId
  readonly view: TerminalView
  readonly selection: string
  readonly finding: boolean
}) => {
  const send = useSend(props.threadId)
  return (
    <button
      type="button"
      className={`absolute right-5 z-10 rounded-md border border-line bg-panel px-2 py-1 text-xs shadow-md hover:bg-line ${props.finding ? 'top-12' : 'top-2'}`}
      // Keeps the selection.
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => {
        send(inCodeBlock(props.selection))
        props.view.clearSelection()
      }}
    >
      Send to chat
    </button>
  )
}

const SendFailure = (props: { readonly threadId: ThreadId; readonly name: string; readonly view: TerminalView }) => {
  const send = useSend(props.threadId)
  return (
    <button
      type="button"
      className="shrink-0 rounded px-1.5 py-1 text-xs text-muted hover:text-text"
      onClick={() => send(failureAsText(props.name, props.view.output()))}
    >
      Send failure to chat
    </button>
  )
}

/** Where a command belongs, when its name doesn't say so. */
const whereOf = (command: Command) => (command.kind === 'test' ? command.path : command.folder)
const titleOf = ({ command, state }: Terminal) =>
  [command && whereOf(command), state._tag === 'NoPass' && NO_PASS].filter(Boolean).join('\n') || undefined
/** For the agent, which has no tab to look at. */
const describe = ({ command, name }: Terminal) =>
  command?.kind !== 'test'
    ? `\`${name}\``
    : `${command.tests._tag === 'All' ? 'Tests' : `Test “${name}”`} in ${command.path}`

const Screen = ({ threadId, view }: { readonly view: TerminalView; readonly threadId: ThreadId | null }) => {
  const container = useRef<HTMLDivElement>(null)
  const selection = useSyncExternalStore(view.onSelection, view.selection)
  useLayoutEffect(() => (container.current ? view.attach(container.current) : undefined), [view])
  /** What the user looks for. Null while they don't. `asked` changes when they ask for the field again. */
  const [finding, setFinding] = useState<{
    readonly asked: number
    readonly query: string
    readonly at: number
    readonly count: number
    /** The match itself, which is selected. */
    readonly match: string
  } | null>(null)
  const chosen = selection === finding?.match ? '' : selection
  const find = (query: string, step: 1 | -1 | null) =>
    finding && setFinding({ ...finding, query, ...view.find(query, step), match: view.selection() })
  const isHere = () => container.current?.parentElement?.contains(document.activeElement) === true
  const ask = () => setFinding((before) => ({ query: '', at: 0, count: 0, match: '', ...before, asked: Date.now() }))
  useAppCommands([{ id: 'find', when: isHere, keysOnly: true, run: ask }])
  return (
    // Until it is fitted, it has the size of the last place. Not `hidden`, which the focus could still scroll.
    <div data-screen className="relative min-h-0 flex-1 overflow-clip py-2 pl-3">
      {finding && (
        <FindBar
          key={finding.asked}
          label="Find in terminal"
          {...finding}
          onQuery={(query) => find(query, null)}
          onStep={(step) => find(finding.query, step)}
          onClose={() => {
            setFinding(null)
            if (chosen === '') view.clearSelection()
            view.focus()
          }}
        />
      )}
      <div ref={container} className="size-full" />
      {threadId !== null && chosen.trim() !== '' && (
        <SendToChat threadId={threadId} view={view} selection={chosen} finding={finding !== null} />
      )}
    </div>
  )
}

export const TerminalPanel = ({ place }: { readonly place: Place }) => {
  const result = useAtomValue(terminalsAtom)
  const [activeId, setActive] = useAtom(activeAtom(place))
  const [focus, setFocus] = useAtom(focusAtom)
  const [tall, setTall] = useAtom(terminalTallAtom)
  const setChoosing = useAtomSet(commandsOpenAtom)
  const run = useRun()
  const toggle = useToggleTerminal()
  const open = useOpenTerminal(place)
  const opening = useRef(false)

  const loaded = AsyncResult.isSuccess(result)
  const terminals = loaded
    ? result.value.filter((one) => one.place.projectId === place.projectId && one.place.threadId === place.threadId)
    : []
  const active = terminals.find(({ id }) => id === activeId) ?? terminals.at(-1)
  const view = active && viewOf(active.id, place, run)

  // Unless the user is typing somewhere else.
  useEffect(
    () => () => {
      if (!document.activeElement?.matches('input, textarea, [contenteditable]')) focusMessage()
    },
    [],
  )

  useEffect(() => {
    if (focus === null || !loaded) return
    if (focus !== 'any' && focus !== active?.id) return
    setFocus(null)
    if (view) return view.focus()
    if (opening.current) return
    opening.current = true
    void open(null).finally(() => {
      opening.current = false
    })
  }, [focus, loaded, active?.id])

  const shown = useRef({ place, active, terminals })
  useLayoutEffect(() => {
    const before = shown.current
    shown.current = { place, active, terminals }
    if (!before.active || before.place !== place || terminals.some(({ id }) => id === before.active?.id)) return
    // The user, or its program, ended the one that was shown. The next one takes its position.
    const next = terminals[before.terminals.indexOf(before.active)] ?? terminals.at(-1)
    if (!next) return toggle(false)
    setActive(next.id)
    if (document.activeElement === document.body) setFocus(next.id)
  })

  const selectedTab = useRef<HTMLDivElement>(null)
  useEffect(() => {
    selectedTab.current?.scrollIntoView({ inline: 'nearest' })
  }, [active?.id, active?.name])

  /** Resolves to what still runs in it, if that was a reason not to. */
  const closeUnless = async (terminalId: TerminalId, ask: boolean) => {
    const exit = await run((client) => client('CloseTerminal', { terminalId, ask }))
    return Exit.isSuccess(exit) && typeof exit.value === 'string' ? exit.value : null
  }
  const close = async (terminal: Terminal) => {
    const program = await closeUnless(terminal.id, true)
    if (program !== null && (await window.bridge.confirmStop(program))) await closeUnless(terminal.id, false)
  }

  return (
    <section
      data-area
      aria-label="Terminal"
      className={`flex shrink-0 flex-col border-t border-line ${tall ? 'h-full' : 'h-[35%]'}`}
    >
      <header className={`flex shrink-0 items-center border-b border-line pr-3 pl-2 ${tall ? 'drag h-11' : 'h-9'}`}>
        <div
          role="tablist"
          aria-label="Terminals"
          onKeyDown={walkTabs}
          className="flex min-w-0 overflow-x-auto text-xs [scrollbar-width:none]"
        >
          {terminals.map((terminal) => (
            <div
              key={terminal.id}
              ref={terminal === active ? selectedTab : null}
              className={`flex shrink-0 items-center rounded ${terminal === active ? 'bg-line' : 'text-muted hover:text-text'}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={terminal === active}
                className="flex items-center gap-1.5 py-1 pl-2"
                title={titleOf(terminal)}
                onClick={() => {
                  setActive(terminal.id)
                  setFocus(terminal.id)
                }}
              >
                <State {...terminal} />
                <span className="max-w-40 truncate">{terminal.name}</span>
              </button>
              <IconButton
                data-keep
                icon="close"
                label={`Close ${terminal.name}`}
                onClick={() => void close(terminal)}
              />
            </div>
          ))}
        </div>
        <IconButton
          icon="plus"
          label="New terminal"
          title={withKeys('New terminal', 'new-terminal')}
          onClick={() => void open(null)}
        />
        <IconButton icon="play" label="Run a project command" onClick={() => setChoosing(true)} />
        {active?.command && active.state._tag !== 'Running' && (
          <IconButton icon="retry" label="Run again" onClick={() => void open(active.command)} />
        )}
        {active?.command && view && active.state._tag === 'Ended' && active.state.code !== 0 && place.threadId && (
          <SendFailure threadId={place.threadId} name={describe(active)} view={view} />
        )}
        <span className="flex-1" />
        <IconButton
          icon={tall ? 'shrink' : 'expand'}
          label={tall ? 'Show the chat too' : 'Fill the window'}
          onClick={() => {
            setTall(!tall)
            setFocus('any')
          }}
        />
        <IconButton
          icon="close"
          label="Hide the terminal"
          title={withKeys('Hide the terminal', 'terminal')}
          onClick={() => toggle(false)}
        />
      </header>
      {view ? (
        <Screen key={active.id} view={view} threadId={place.threadId} />
      ) : (
        loaded && (
          <div className="grid flex-1 place-items-center">
            <button type="button" className="text-muted hover:text-text" onClick={() => void open(null)}>
              New terminal
            </button>
          </div>
        )
      )}
    </section>
  )
}
