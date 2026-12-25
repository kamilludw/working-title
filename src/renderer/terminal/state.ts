import { RegistryContext, useAtomSet } from '@effect/atom-react'
import { Effect, Exit, Stream } from 'effect'
import { Atom } from 'effect/reactivity'
import { useCallback, useContext } from 'react'
import type { Place } from '../../shared/domain.ts'
import type { Command, Terminal, TerminalId } from '../../shared/rpc/terminal.ts'
import { askForFocus } from '../areas.ts'
import { Backend, type Call } from '../backend.ts'
import { report } from '../call.ts'
import { catchTyping } from '../earlyTyping.ts'
import { folderAtom } from '../files/state.ts'
import { openedAtom, placeOf, revealAtom, terminalAtom, terminalTallAtom } from '../ui.ts'
import { likelySize, type Run, viewOf } from './view.ts'

/** Those of every place. */
export const terminalsAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTerminals', undefined)))))
  .pipe(Atom.keepAlive)
/** The one that a place showed last. */
export const activeAtom = Atom.family((_: Place) => Atom.make<TerminalId | null>(null).pipe(Atom.keepAlive))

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

/** Not the window's own `callAtom`: that waits for all its requests, and those of a screen last as long as that does. */
const runAtom = Backend.runtime.fn((call: Call) => Backend.use(call), { concurrent: true }).pipe(Atom.keepAlive)
export const useRun = (): Run => {
  const start = useAtomSet(runAtom)
  return useCallback(
    (request) =>
      new Promise((resolve) => {
        start(
          () => (client: Parameters<Call>[0]) =>
            Effect.onExit(request(client), (exit) => Effect.sync(() => resolve(exit))),
        )
      }),
    [start],
  )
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
  return ({ id, place: { projectId, threadId } }: Terminal) => {
    registry.set(activeAtom(placeOf(projectId, threadId)), id)
    registry.set(revealAtom, undefined)
    registry.set(openedAtom, threadId ?? projectId)
    registry.set(terminalAtom, true)
    registry.set(focusAtom, id)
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
      report(registry, new Set(['OpenTerminal']), exit)
      // Problems are shown above the chat.
      if (Exit.isFailure(exit)) {
        setTall(false)
        typing?.cancel()
      }
    },
    [place, run, registry, setActive, setFocus, setOpen, setTall],
  )
}
