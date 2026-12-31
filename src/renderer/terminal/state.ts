import { RegistryContext, useAtomSet } from '@effect/atom-react'
import { Effect, Exit, Stream } from 'effect'
import { AsyncResult, Atom, type AtomRegistry } from 'effect/reactivity'
import { useCallback, useContext } from 'react'
import type { Place, ProjectId, ThreadId } from '../../shared/domain.ts'
import type { Command, Terminal, TerminalId } from '../../shared/rpc/terminal.ts'
import { askForFocus, askToOpen, isFocusFree } from '../areas.ts'
import { Backend, send } from '../backend.ts'
import { reporting } from '../call.ts'
import { catchTyping } from '../earlyTyping.ts'
import { folderAtom } from '../files/state.ts'
import { openedAtom, revealAtom, terminalAtom, terminalTallAtom } from '../ui.ts'
import { likelySize, type Run, viewOf } from './view.ts'

/** Those of every place. */
export const terminalsAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTerminals', undefined)))))
  .pipe(Atom.keepAlive)
const activeIn = Atom.family((_: ProjectId | ThreadId) => Atom.make<TerminalId | null>(null).pipe(Atom.keepAlive))
/** The one that a place showed last. A chat takes that along to another project, as it does its terminals. */
export const activeAtom = ({ projectId, threadId }: Place) => activeIn(threadId ?? projectId)

/** What gets the keyboard as soon as it is there. For `any`, a shell is started when there is no terminal yet. */
export const focusAtom = Atom.make<TerminalId | 'any' | null>(null).pipe(Atom.keepAlive)
/** Whether the list of project commands is open. */
export const commandsOpenAtom = Atom.make(false)

export const rootCommandsAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    get(folderAtom(place))
    return Backend.use((client) => client('ListCommands', { place, where: 'root' }))
  }),
)
export const packageCommandsAtom = Atom.family((place: Place) =>
  Backend.runtime.atom((get) => {
    get(folderAtom(place))
    return Backend.use((client) => client('ListCommands', { place, where: 'packages' }))
  }),
)

export const useRun = (): Run => {
  const registry = useContext(RegistryContext)
  return useCallback((request) => send(registry, request), [registry])
}

export const useToggleTerminal = () => {
  const setOpen = useAtomSet(terminalAtom)
  const setFocus = useAtomSet(focusAtom)
  return (open: boolean) => {
    setFocus(open ? 'any' : null)
    setOpen(open)
  }
}

/** Opens the chat or project that a terminal belongs to, with that terminal. */
export const useShowTerminal = () => {
  const registry = useContext(RegistryContext)
  return ({ id, place }: Terminal) => {
    registry.set(activeAtom(place), id)
    registry.set(revealAtom, undefined)
    registry.set(openedAtom, place.threadId ?? place.projectId)
    registry.set(terminalAtom, true)
    registry.set(focusAtom, id)
  }
}

/** Shows the terminal of a typed line once it may wait for the user, and puts back what that changed when it ends. */
const followLine = (registry: AtomRegistry.AtomRegistry, place: Place, id: TerminalId, mayFocus: () => boolean) => {
  const active = activeAtom(place)
  const isOpened = () => registry.get(openedAtom) === place.threadId
  let isListed = false
  let before: { readonly active: TerminalId | null; readonly open: boolean; readonly focus: Element | null } | null =
    null
  const stop = registry.subscribe(terminalsAtom, (result) => {
    const terminal = AsyncResult.getOrElse(result, () => []).find((one) => one.id === id)
    if (terminal) {
      isListed = true
      if (before !== null || terminal.state._tag !== 'Running' || !terminal.state.lasts) return
      before = { active: registry.get(active), open: registry.get(terminalAtom), focus: document.activeElement }
      registry.set(active, id)
      if (!isOpened()) return
      registry.set(terminalAtom, true)
      if (mayFocus()) registry.set(focusAtom, id)
      return
    }
    // The answer that it started can come before the list with it.
    if (!isListed) return
    stop()
    if (before === null || registry.get(active) !== id) return
    registry.set(active, before.active)
    if (!isOpened()) return
    // The screen may be gone already, and its place have gone to the next one.
    const wasInIt = isFocusFree() || document.activeElement?.closest('[data-screen]')
    if (wasInIt && before.focus instanceof HTMLElement) {
      registry.set(focusAtom, null)
      before.focus.focus()
    }
    if (!before.open) registry.set(terminalAtom, false)
  })
}

/** Runs what the user typed after `!` in a chat. Resolves to whether it started. */
export const useRunLine = (place: Place) => {
  const run = useRun()
  const registry = useContext(RegistryContext)
  return async (line: string) => {
    // Not only while the focus is elsewhere: what the user types next in the message box is no answer to it.
    const mayFocus = askToOpen(() => registry.get(openedAtom))
    const exit = await run((client) =>
      client('OpenTerminal', { place, command: { kind: 'line', line }, ...likelySize() }).pipe(
        Effect.tap((id) => Effect.sync(() => followLine(registry, place, id, mayFocus))),
      ),
    )
    reporting(registry)(new Set(['OpenTerminal']), exit)
    return Exit.isSuccess(exit)
  }
}

/** Starts a shell, or a command, and shows it. */
export const useOpenTerminal = (place: Place) => {
  const run = useRun()
  const setActive = useAtomSet(activeAtom(place))
  const setOpen = useAtomSet(terminalAtom)
  const setFocus = useAtomSet(focusAtom)
  const registry = useContext(RegistryContext)
  const setTall = useAtomSet(terminalTallAtom)
  return useCallback(
    async (command: Command | null, focus: 'focus' | 'keepFocus' = 'focus') => {
      const typing = focus === 'focus' && command === null ? catchTyping('Command for the new terminal') : null
      const mayFocus = askForFocus()
      let isHidden = false
      const stopWatching = registry.subscribe(terminalAtom, (open) => {
        if (open) return
        isHidden = true
        typing?.cancel()
      })
      const report = reporting(registry)
      const exit = await run((client) =>
        client('OpenTerminal', { place, command, ...likelySize() }).pipe(
          Effect.tap((id) =>
            Effect.sync(() => {
              setActive(id)
              if (isHidden) return
              if (focus === 'focus' && mayFocus()) setFocus(id)
              setOpen(true)
              typing?.handOver((text) => viewOf(id, place, run).type(text))
            }),
          ),
        ),
      )
      stopWatching()
      report(new Set(['OpenTerminal']), exit)
      // Problems are shown above the chat.
      if (Exit.isFailure(exit)) {
        setTall(false)
        typing?.cancel()
      }
    },
    [place, run, registry, setActive, setFocus, setOpen, setTall],
  )
}
