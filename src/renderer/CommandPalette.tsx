import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { commandOf } from '../shared/commands.ts'
import type { ProjectId, Thread, ThreadId } from '../shared/domain.ts'
import { hasTicket, placeIn } from '../shared/ticket.ts'
import { workspaceAtom } from './backend.ts'
import { messageOf, useCall } from './call.ts'
import { inPalette, shownProjects } from './chats.ts'
import { keysOf, titleOf, useOffered } from './commands.ts'
import { Icon } from './Icon.tsx'
import { type Choice, Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { paletteOrder } from './paletteOrder.ts'
import { foundPullRequestAtom } from './pullRequestAtoms.ts'
import { useReviewInNewChat } from './reviewInNewChat.ts'
import { linesAtom } from './StartTickets.tsx'
import { saved } from './saved.ts'
import { branchesOfChatsAtom, branchOf, nameOf, readsWorktreesAtom, unusedWorktreesAtom } from './worktrees.ts'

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
  const readsWorktrees = useAtomValue(readsWorktreesAtom)
  const call = useCall()
  const review = useReviewInNewChat()
  const setLines = useAtomSet(linesAtom)
  /** What was typed or pasted, once that has rested: GitHub isn't asked about each digit of a number. */
  const [rested, setRested] = useState('')
  const [typed, setTyped] = useState('')
  useEffect(() => {
    const timer = setTimeout(setRested, 200, typed)
    return () => clearTimeout(timer)
  }, [typed])
  const place = placeIn(typed)
  const isRested = typed === rested
  const found = useAtomValue(foundPullRequestAtom(isRested && place?._tag === 'PullRequest' ? place.of : null))
  const [recent, setRecent] = useAtom(recentAtom)
  const commands = useOffered().filter(({ id, keysOnly }) => !keysOnly && !commandOf(id).hidden)
  const offered = commands.map(({ id }) => id)
  /** Those offered at the last letter. */
  const [known, setKnown] = useState(offered)
  const open = props.onOpen
  if (!AsyncResult.isSuccess(workspace)) return null
  const { projects, threads } = workspace.value
  const shown = shownProjects(projects, threads)
  const wordsOf = new Map<string, string>([
    ...shown.map((project) => [project.id, inPalette(project).words] as const),
    ...unused.map(
      ({ project, worktree }) =>
        [worktree.path, `${branchOf(worktree)} ${project.name} ${nameOf(worktree.path)}`] as const,
    ),
  ])
  const all: ReadonlyArray<Choice> = [
    ...commands.map((command) => ({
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
  const late = new Set<string>(offered.filter((id) => !known.includes(id)))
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
  const nameOfProject = (id: ProjectId) => projects.find((project) => project.id === id)?.name ?? ''
  /** The chats that work on something, those that are archived last. */
  const chatsOn = (isIt: (thread: Thread) => boolean, detailOf: (thread: Thread) => string) => {
    const on = threads.filter(isIt)
    return [...on.filter(({ archived }) => !archived), ...on.filter(({ archived }) => archived)].flatMap((thread) => {
      const choice = all.find(({ id }) => id === thread.id)
      return choice ? [{ ...choice, detail: `${detailOf(thread)}${thread.archived ? ' · Archived' : ''}` }] : []
    })
  }
  /** What an address leads to, in place of what has its letters. */
  const choicesAt = (at: NonNullable<ReturnType<typeof placeIn>>): ReadonlyArray<Choice> => {
    if (at._tag === 'Ticket') {
      const { address, key } = at
      const start = commands.find(({ id }) => id === 'tickets')
      return [
        ...chatsOn(
          ({ id, title }) => hasTicket(branches.get(id) ?? '', key) || hasTicket(title, key),
          ({ id, projectId }) => [nameOfProject(projectId), branches.get(id)].filter(Boolean).join(' · '),
        ),
        ...places.filter(({ title }) => hasTicket(title, key)),
        ...(start
          ? [
              {
                id: 'this-ticket',
                title: 'Start from this ticket',
                keys: keysOf('tickets'),
                icon: <Icon name="chevron" />,
                run: () => {
                  setLines((lines) =>
                    lines.split('\n').includes(address) ? lines : [lines.trimEnd(), address].filter(Boolean).join('\n'),
                  )
                  start.run()
                },
              },
            ]
          : []),
      ]
    }
    const { number } = at.of
    if (!AsyncResult.isSuccess(found) || found.value === null) return []
    const { branch, projectIds } = found.value
    const [projectId] = projectIds
    return [
      ...chatsOn(
        (thread) => branch !== null && projectIds.includes(thread.projectId) && branches.get(thread.id) === branch,
        (thread) => `#${number} · ${nameOfProject(thread.projectId)} · works on it`,
      ),
      {
        id: 'this-pull-request',
        title: `Review #${number} in a new chat`,
        detail: nameOfProject(projectId),
        icon: <Icon name="review" />,
        run: () => void review(projectId, number),
      },
    ]
  }
  const isAsking = place?._tag === 'PullRequest' && (!isRested || found.waiting || AsyncResult.isInitial(found))
  const noteOn = () => {
    if (place?._tag !== 'PullRequest') return null
    if (isAsking) return 'Asking GitHub…'
    if (AsyncResult.isFailure(found)) return messageOf(found.cause)
    return AsyncResult.isSuccess(found) && found.value === null ? `No project here is ${place.of.repo}.` : null
  }
  return (
    <Palette
      label="Commands and chats"
      placeholder="Type a command or a chat"
      choicesFor={(query) =>
        place
          ? choicesAt(place)
          : paletteOrder(
              { choices, late, places },
              query,
              ({ detail = '', id, title }) => wordsOf.get(id) ?? `${title} ${detail} ${branches.get(id) ?? ''}`,
            )
      }
      note={noteOn()}
      // Or Enter would start anew on a ticket that has a worktree.
      stale={isAsking || (place?._tag === 'Ticket' && readsWorktrees)}
      onQuery={(query) => {
        setKnown(offered)
        setTyped(query)
      }}
      onClose={props.onClose}
    />
  )
}
