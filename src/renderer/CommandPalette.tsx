import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult } from 'effect/reactivity'
import { workspaceAtom } from './backend.ts'
import { appCommands } from './commands.ts'
import { best } from './fuzzy.ts'
import { Icon } from './Icon.tsx'
import { type Choice, Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { openedAtom } from './ui.ts'

/** Every command, thread and project in one list. */
export const CommandPalette = (props: { readonly onClose: () => void }) => {
  const workspace = useAtomValue(workspaceAtom)
  const open = useAtomSet(openedAtom)
  if (!AsyncResult.isSuccess(workspace)) return null
  const { projects, threads } = workspace.value
  const choices: ReadonlyArray<Choice> = [
    ...appCommands()
      .filter(({ hidden }) => !hidden)
      .map(({ id, keys, run, title }) => ({ id, title, keys, run, icon: <Icon name="chevron" /> })),
    ...threads.map((thread) => ({
      id: thread.id,
      title: thread.title,
      detail: `${projects.find(({ id }) => id === thread.projectId)?.name ?? ''}${thread.archived ? ' · Archived' : ''}`,
      icon: <ProviderIcon provider={thread.provider} />,
      run: () => open(thread.id),
    })),
    ...projects.map(({ id, name, path }) => ({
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
