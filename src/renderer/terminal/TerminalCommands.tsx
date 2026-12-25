import { useAtom, useAtomMount, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import type { Place } from '../../shared/domain.ts'
import { isSameCommand, type ProjectCommand } from '../../shared/rpc/terminal.ts'
import { workspaceAtom } from '../backend.ts'
import { messageOf } from '../call.ts'
import { useAppCommands } from '../commands.ts'
import { folderAtom } from '../files/state.ts'
import { best } from '../fuzzy.ts'
import { Icon } from '../Icon.tsx'
import { Palette } from '../Palette.tsx'
import { lastTestsAtom, useRunTests } from '../tests/useRunTests.ts'
import { placeOf } from '../ui.ts'
import {
  commandsOpenAtom,
  packageCommandsAtom,
  rootCommandsAtom,
  terminalsAtom,
  useOpenTerminal,
  useShowTerminal,
} from './state.ts'

/** Finds the terminal of another chat in the same folder, or of the project itself, in which a command runs. */
const useElsewhere = (place: Place) => {
  const workspace = useAtomValue(workspaceAtom)
  const terminals = useAtomValue(terminalsAtom)
  const folder = useAtomValue(folderAtom(place))
  return (command: ProjectCommand) => {
    if (!AsyncResult.isSuccess(workspace) || !AsyncResult.isSuccess(terminals)) return null
    const { projects, threads } = workspace.value
    const running = terminals.value.filter(
      (one) =>
        one.root === folder && one.state._tag === 'Running' && one.command && isSameCommand(one.command, command),
    )
    if (running.some((one) => placeOf(one.place.projectId, one.place.threadId) === place)) return null
    for (const terminal of running) {
      const { projectId, threadId } = terminal.place
      const thread = threads.find(({ id }) => id === threadId)
      const name = threadId === null ? projects.find(({ id }) => id === projectId)?.name : thread?.title
      if (name !== undefined && !thread?.archived) return { terminal, name }
    }
    return null
  }
}

/** What the project offers to run: its own commands at once, those of its packages as soon as they are found. */
const ProjectCommands = ({ place, onClose }: { readonly place: Place; readonly onClose: () => void }) => {
  const root = useAtomValue(rootCommandsAtom(place))
  const packages = useAtomValue(packageCommandsAtom(place))
  const open = useOpenTerminal(place)
  const show = useShowTerminal()
  const elsewhere = useElsewhere(place)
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
        best(commands, query, ({ folder, name }) => `${folder} ${name}`.trim(), 100).map((command) => {
          const running = elsewhere(command)
          const start = () => void open(command)
          return {
            id: `${command.kind} ${command.folder} ${command.name}`,
            title: command.name,
            detail: [command.kind === 'script' ? command.folder : command.kind, running && `runs in “${running.name}”`]
              .filter(Boolean)
              .join(' · '),
            icon: <Icon name="play" />,
            run: running ? () => show(running.terminal) : start,
            ...(running && { other: { icon: 'play' as const, label: 'Run here too', run: start } }),
          }
        })
      }
      note={note}
      onClose={onClose}
    />
  )
}

/** The commands for terminals that work whether or not one is shown. */
export const TerminalCommands = ({ place }: { readonly place: Place }) => {
  const [choosing, setChoosing] = useAtom(commandsOpenAtom)
  // Or the first ⌘J would wait for them, and what is typed meanwhile go to the agent.
  useAtomMount(terminalsAtom)
  const open = useOpenTerminal(place)
  const lastTests = useAtomValue(lastTestsAtom(place))
  const runTests = useRunTests(place)
  useAppCommands([
    { id: 'new-terminal', run: () => void open(null) },
    { id: 'run-command', run: () => setChoosing(true) },
    ...(lastTests ? [{ id: 'last-tests' as const, run: () => void runTests(lastTests) }] : []),
  ])
  return choosing && <ProjectCommands place={place} onClose={() => setChoosing(false)} />
}
