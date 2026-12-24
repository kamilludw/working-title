import { createContext, useContext } from 'react'
import { type AppCommand, useAppCommands } from '../commands.ts'

/** Whether the user works in this half of the editor. */
export const ActiveHalf = createContext(true)

/** Offers commands about a file, only in the half where the user works. */
export const useHalfCommands = (commands: ReadonlyArray<AppCommand>) =>
  useAppCommands(useContext(ActiveHalf) ? commands : [])
