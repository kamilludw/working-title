import { useAtom, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { commandOf } from '../shared/commands.ts'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import { workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { inPalette, shownProjects } from './chats.ts'
import { keysOf, titleOf, useOffered } from './commands.ts'
import { best } from './fuzzy.ts'
import { Icon } from './Icon.tsx'
import { type Choice, Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { saved } from './saved.ts'
import { branchesOfChatsAtom, branchOf, nameOf, unusedWorktreesAtom } from './worktrees.ts'

const RECENT = 5
/** What was chosen last, newest first. */
const recentAtom = saved<ReadonlyArray<string>>('palette-recent', [])

/** Every command, thread and project in one list, after what was chosen last. */
export const CommandPalette = (props: {
  readonly onOpen: (id: ThreadId | ProjectId) => void
  readonly onClose: () => void
}) => {
  const workspace = useAtomValue(workspaceAtom)
  const branches = useAtomValue(branchesOfChatsAtom)
  const unused = useAtomValue(unusedWorktreesAtom)
  const call = useCall()
  const [recent, setRecent] = useAtom(recentAtom)
  const commands = useOffered()
  const open = props.onOpen
  if (!AsyncResult.isSuccess(workspace)) return null
  const { projects, threads } = workspace.value
  const shown = shownProjects(projects, threads)
  const wordsOf = new Map<string, string>(shown.map((project) => [project.id, inPalette(project).words]))
  const all: ReadonlyArray<Choice> = [
    ...commands
      .filter(({ id, keysOnly }) => !keysOnly && !commandOf(id).hidden)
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
    ...shown.map((project) => ({
      id: project.id,
      title: project.name,
      detail: inPalette(project).detail,
      icon: <Icon name="folder" />,
      run: () => open(project.id),
    })),
  ].map((choice) => ({
    ...choice,
    run: () => {
      setRecent([choice.id, ...recent.filter((id) => id !== choice.id)].slice(0, RECENT))
      choice.run()
    },
  }))
  const first = recent.flatMap((id) => all.find((choice) => choice.id === id) ?? [])
  const choices = [...first, ...all.filter((choice) => !first.includes(choice))]
  /** Not among the recent ones, as they come and go. */
  const places = unused.map(({ project, worktree }) => ({
    id: worktree.path,
    title: branchOf(worktree),
    detail: project.name,
    icon: <Icon name="branch" />,
    run: () =>
      void call((client) =>
        client('CreateThread', { projectId: project.id, path: worktree.path }).pipe(
          Effect.tap(({ id }) => Effect.sync(() => open(id))),
        ),
      ),
  }))
  return (
    <Palette
      label="Commands and chats"
      placeholder="Type a command or a chat"
      choicesFor={(query) => [
        ...best(
          choices,
          query,
          ({ detail = '', id, title }) => wordsOf.get(id) ?? `${title} ${detail} ${branches.get(id) ?? ''}`,
          50,
        ),
        // Last: git may take a while, and nothing should move under the mark.
        ...(query.trim() === ''
          ? []
          : best(places, query, ({ detail, id, title }) => `${title} ${detail} ${nameOf(id)}`, 50)),
      ]}
      onClose={props.onClose}
    />
  )
}
