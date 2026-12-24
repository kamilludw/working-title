import { useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { commandOf } from '../shared/commands.ts'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import { workspaceAtom } from './backend.ts'
import { shownProjects } from './chats.ts'
import { appCommands, keysOf, titleOf } from './commands.ts'
import { best } from './fuzzy.ts'
import { Icon } from './Icon.tsx'
import { type Choice, Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

/** Every command, thread and project in one list. */
export const CommandPalette = (props: {
  readonly onOpen: (id: ThreadId | ProjectId) => void
  readonly onClose: () => void
}) => {
  const workspace = useAtomValue(workspaceAtom)
  const open = props.onOpen
  if (!AsyncResult.isSuccess(workspace)) return null
  const { projects, threads } = workspace.value
  const choices: ReadonlyArray<Choice> = [
    ...appCommands()
      .filter(({ id }) => !commandOf(id).hidden)
      .map((command) => ({
        id: command.id,
        title: titleOf(command),
        keys: keysOf(command.id),
        run: command.run,
        icon: <Icon name="chevron" />,
      })),
    ...threads.map((thread) => ({
      id: thread.id,
      title: thread.title,
      detail: `${projects.find(({ id }) => id === thread.projectId)?.name ?? ''}${thread.archived ? ' · Archived' : ''}`,
      icon: <ProviderIcon provider={thread.provider} />,
      run: () => open(thread.id),
    })),
    ...shownProjects(projects, threads).map(({ id, name, path }) => ({
      id,
      title: name,
      detail: path,
      icon: <Icon name="folder" />,
      run: () => open(id),
    })),
  ]
  return (
    <Palette
      label="Commands and chats"
      placeholder="Type a command or a chat"
      choicesFor={(query) => best(choices, query, ({ detail = '', title }) => `${title} ${detail}`, 50)}
      onClose={props.onClose}
    />
  )
}
