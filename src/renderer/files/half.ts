import { RegistryContext } from '@effect/atom-react'
import { createContext, useContext } from 'react'
import { flushSync } from 'react-dom'
import { type AppCommand, useAppCommands } from '../commands.ts'
import { terminalTallAtom } from '../ui.ts'
import { browsingAtom } from './state.ts'

/** Whether the user works in this half of the editor. */
export const ActiveHalf = createContext(true)

interface HalfCommand extends AppCommand {
  /** What it does is seen in the editor, which comes back first where the file list or a terminal covers it. */
  readonly showsEditor?: true
}

/** Offers commands about a file, only in the half where the user works. */
export const useHalfCommands = (commands: ReadonlyArray<HalfCommand>) => {
  const registry = useContext(RegistryContext)
  const offered = commands.map(({ showsEditor, run, ...command }) => ({
    ...command,
    run: () => {
      // Drawn at once: what is hidden can neither scroll nor have the focus.
      if (showsEditor)
        flushSync(() => {
          registry.set(browsingAtom, false)
          registry.set(terminalTallAtom, false)
        })
      run()
    },
  }))
  useAppCommands(useContext(ActiveHalf) ? offered : [])
}
