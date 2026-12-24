import { useAtom, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { Place } from '../../shared/domain.ts'
import { messageOf } from '../call.ts'
import { declareCommands, useAppCommands } from '../commands.ts'
import { best } from '../fuzzy.ts'
import { Icon } from '../Icon.tsx'
import { Palette } from '../Palette.tsx'
import { lastTestsAtom, useRunTests } from '../tests/useRunTests.ts'
import { commandsOpenAtom, packageCommandsAtom, rootCommandsAtom, useOpenTerminal } from './state.ts'

/** What the project offers to run: its own commands at once, those of its packages as soon as they are found. */
const ProjectCommands = ({ place, onClose }: { readonly place: Place; readonly onClose: () => void }) => {
  const root = useAtomValue(rootCommandsAtom(place))
  const packages = useAtomValue(packageCommandsAtom(place))
  const open = useOpenTerminal(place)
  const commands = [root, packages].flatMap((result) => AsyncResult.getOrElse(result, () => []))
  const failed = [root, packages].find(AsyncResult.isFailure)
  const note = failed
    ? messageOf(failed.cause)
    : AsyncResult.isInitial(root) || AsyncResult.isInitial(packages)
      ? 'Looking for commands…'
      : commands.length === 0
        ? 'No scripts, Makefile or justfile here.'
        : null
  return (
    <Palette
      label="Project commands"
      placeholder="Run a command of this project"
      choicesFor={(query) =>
        best(commands, query, ({ folder, name }) => `${folder} ${name}`.trim(), 100).map((command) => ({
          id: `${command.kind} ${command.folder} ${command.name}`,
          title: command.name,
          detail: command.kind === 'script' ? command.folder : command.kind,
          icon: <Icon name="play" />,
          run: () => void open(command),
        }))
      }
      note={note}
      onClose={onClose}
    />
  )
}

const COMMANDS = declareCommands('App', { 'last-tests': { title: 'Run the last test again', keys: '⌘⌥R' } })

/** The commands for terminals that work whether or not one is shown. */
export const TerminalCommands = ({ place }: { readonly place: Place }) => {
  const [choosing, setChoosing] = useAtom(commandsOpenAtom)
  const open = useOpenTerminal(place)
  const lastTests = useAtomValue(lastTestsAtom(place))
  const runTests = useRunTests(place)
  useAppCommands([
    { id: 'new-terminal', title: 'New terminal', keys: '⌘⇧J', run: () => void open(null) },
    { id: 'run-command', title: 'Run a project command', run: () => setChoosing(true) },
    ...(lastTests ? [{ ...COMMANDS['last-tests'], run: () => void runTests(lastTests) }] : []),
  ])
  return choosing && <ProjectCommands place={place} onClose={() => setChoosing(false)} />
}
