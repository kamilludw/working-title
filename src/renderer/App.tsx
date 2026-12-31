import { RegistryContext, useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  askedAt,
  isActive,
  type Project,
  type ProjectId,
  SCRATCH,
  type Thread,
  type ThreadId,
  type Workspace,
} from '../shared/domain.ts'
import { limitOf } from '../shared/limits.ts'
import { goToArea, keepFocus, offerFocus, useLostRows } from './areas.ts'
import { walkRows } from './arrows.ts'
import { BackendStopped } from './BackendStopped.tsx'
import { Boundary, NotShown } from './Boundary.tsx'
import { BringIn } from './BringIn.tsx'
import { followUpsAtom, workspaceAtom } from './backend.ts'
import { useKeptGoing } from './Care.tsx'
import { ChatSearch } from './ChatSearch.tsx'
import { ChooseModels, useCompare } from './ChooseModels.tsx'
import { CommandPalette } from './CommandPalette.tsx'
import { CompareView } from './CompareView.tsx'
import { errorAtom, useCall } from './call.ts'
import {
  canFork,
  canMarkUnread,
  inOrder,
  isAsNew,
  isUnused,
  neighbour,
  nextAfter,
  nextNeeding,
  shownProjects,
} from './chats.ts'
import { useClearing } from './clearAway.ts'
import { useAppCommands, useShortcuts } from './commands.ts'
import { hasMenuFocus, openMenu } from './contextMenu.ts'
import { DayReport } from './DayReport.tsx'
import { ExportChat, exportedAtom } from './ExportChat.tsx'
import { catchTyping } from './earlyTyping.ts'
import { FollowUpForm, followingUpAtom } from './FollowUp.tsx'
import { QuickOpen } from './files/QuickOpen.tsx'
import { followProjects, forgetFiles, unsavedOnlyIn } from './files/state.ts'
import { IconButton } from './Icon.tsx'
import { Farewells, useDeleteThread } from './Leaving.tsx'
import { Overview } from './overview/Overview.tsx'
import { topAtom } from './overview/state.ts'
import { EnlargedPicture } from './Picture.tsx'
import { Pointer } from './Pointer.tsx'
import { ProjectView } from './ProjectView.tsx'
import { PullRequestInbox } from './PullRequestInbox.tsx'
import { Panel } from './panels.tsx'
import { SOURCE } from './pointing.ts'
import { SetAsides, useSeeSetAside, useShowSetAside } from './SetAside.tsx'
import { Settings, SettingsSidebar } from './Settings.tsx'
import { Shortcuts } from './Shortcuts.tsx'
import { Sidebar } from './Sidebar.tsx'
import { StartTickets } from './StartTickets.tsx'
import { comparedAtom, groupAtom } from './startAtoms.ts'
import { forget } from './storage.ts'
import { focusMessage, TerminalPanel } from './TerminalPanel.tsx'
import { ThreadView } from './ThreadView.tsx'
import { TicketCommands } from './TicketLink.tsx'
import { terminalsAtom } from './terminal/state.ts'
import { TerminalCommands } from './terminal/TerminalCommands.tsx'
import { goAlong, type Stop, type Trail, visit } from './trail.ts'
import { UsageRefresh } from './Usage.tsx'
import {
  addToDraftAtom,
  answeringAtom,
  draftAtom,
  groupsAtom,
  openedAtom,
  openedProjectAtom,
  openedThreadAtom,
  panelAtom,
  placeAtom,
  placeOf,
  revealAtom,
  revealChatAtom,
  sentAtom,
  settingsAtom,
  showPanelAtom,
  sidebarAtom,
  targetAtom,
  terminalAtom,
  terminalTallAtom,
  unsentAtom,
  wideAtom,
} from './ui.ts'
import { useLooking } from './useLooking.ts'
import { openDialogAtom } from './useModal.ts'
import { Welcome } from './Welcome.tsx'
import { firstStartAtom } from './whatsNew.ts'
import { makingsAtom } from './worktrees.ts'

export const App = () => {
  const workspace = useAtomValue(workspaceAtom)
  const call = useCall()
  const registry = useContext(RegistryContext)
  const [opened, setOpened] = useAtom(openedAtom)
  const [settings, setSettings] = useAtom(settingsAtom)
  const [palette, setPalette] = useState(false)
  const [searching, setSearching] = useState(false)
  const [ticketing, setTicketing] = useState(false)
  const [helping, setHelping] = useState(false)
  const [compared, setCompared] = useAtom(comparedAtom)
  const openedThread = useAtomValue(openedThreadAtom)
  const group = useAtomValue(groupAtom(openedThread?.id ?? null))
  const groups = useAtomValue(groupsAtom)
  const setTarget = useAtomSet(targetAtom)
  const setAnswering = useAtomSet(answeringAtom)
  const [error, setError] = useAtom(errorAtom)
  const place = useAtomValue(placeAtom)
  const panel = useAtomValue(panelAtom)
  const showPanel = useAtomSet(showPanelAtom)
  const wide = useAtomValue(wideAtom)
  const reveal = useAtomSet(revealAtom)
  const terminal = useAtomValue(terminalAtom)
  const tall = useAtomValue(terminalTallAtom)
  const [sidebar, setSidebar] = useAtom(sidebarAtom)
  const [exported, setExported] = useAtom(exportedAtom)
  const [followingUp, setFollowingUp] = useAtom(followingUpAtom)
  const compareWith = useCompare()
  const [forking, setForking] = useState<ThreadId | null>(null)
  const trail = useRef<Trail>({ back: [], now: opened, forward: [] })
  useEffect(() => {
    trail.current = visit(trail.current, opened)
  }, [opened])

  const [stopped, setStopped] = useState<{ readonly diskFull: boolean } | null>(null)
  useEffect(() => window.bridge.onBackendStopped((diskFull) => setStopped({ diskFull })), [])
  const [fullScreen, setFullScreen] = useState(false)
  useEffect(() => window.bridge.onFullScreen(setFullScreen), [])

  // Whatever section is open already is fine.
  const openSettings = () => setSettings((section) => section ?? 'codex')
  useEffect(() => window.bridge.onOpenSettings(openSettings), [])

  const closeDialog = () => registry.get(openDialogAtom)?.close()
  /** Null for the overview. */
  const show = (stop: Stop) => {
    // Whatever would cover it. A dialog goes by itself, unless this is open already.
    closeDialog()
    // Asked for again, so its terminal hides it. From Settings, one only comes back to it.
    if (registry.get(openedAtom) === stop && registry.get(settingsAtom) === null) registry.set(terminalTallAtom, false)
    setSettings(null)
    reveal(undefined)
    setAnswering(null)
    setOpened(stop)
  }
  /** For who comes for what is in the chat, which its terminal may hide. */
  const showChat = (id: ThreadId) => {
    show(id)
    registry.set(terminalTallAtom, false)
  }
  const openThread = (id: ThreadId | undefined) => id !== undefined && show(id)
  useEffect(() => window.bridge.onOpenThread(showChat), [])
  /** The opened thread and those beside it, when they are compared. */
  const sides = openedThread && compared === openedThread.id ? group : null
  useClearing()
  useLooking(
    settings === null ? `${opened} ${compared === opened}` : 'settings',
    settings === null && openedThread ? (sides?.map(({ id }) => id) ?? [openedThread.id]) : [],
    useAtomValue(topAtom),
  )

  const seeSetAside = useSeeSetAside()
  /** Whether it went on. */
  const archiveThread = async (threadId: ThreadId, on: boolean) => {
    if (on && !(await seeSetAside(threadId, 'Archive'))) return false
    if (on && threadId === opened) {
      const others = inOrder(groups).filter((chat) => !chat.archived || chat.id === threadId)
      setOpened(nextAfter(others, threadId) ?? openedThread?.projectId ?? null)
    }
    void call((client) => client('ArchiveThread', { threadId, on }))
    return true
  }
  const deleteThread = useDeleteThread()
  const pinThread = (threadId: ThreadId, on: boolean) => void call((client) => client('PinThread', { threadId, on }))
  const markUnread = (threadId: ThreadId) => void call((client) => client('MarkUnread', { threadId }))

  const addProject = async () => {
    const path = await window.bridge.pickFolder()
    if (path !== null) await openProject(path)
  }
  /** Adds it, unless it is there already. Without a chat it starts with one. */
  const openProject = (path: string) =>
    call((client) =>
      client('AddProject', { path }).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            // Choosing a folder takes a while, so the ones of now.
            const { threads } = AsyncResult.getOrElse(registry.get(workspaceAtom), () => ({ threads: [] }))
            if (threads.some(({ projectId }) => projectId === id)) show(id)
            else void createThread(id)
          }),
        ),
      ),
    )
  useEffect(() => followProjects(registry), [registry])
  const known = AsyncResult.isSuccess(workspace) ? workspace.value.projects : null
  useEffect(() => {
    if (known === null) return
    return window.bridge.onOpenFolder(async (path) => {
      const project = known.find((project) => project.path === path)
      if (project) return show(project.id)
      if (!(await window.bridge.trustFolder(path))) return
      await openProject(path)
    })
  }, [known])
  // Read here, as most pages don't show them.
  const followUps = useAtomValue(followUpsAtom)
  /** Whether nothing is on its way in a chat that looks unused. */
  const isQuiet = (thread: Thread) =>
    !registry.get(sentAtom).has(thread.id) &&
    !registry.get(makingsAtom)?.some(({ threadId }) => threadId === thread.id) &&
    !AsyncResult.getOrElse(followUps, () => []).some(({ threadId }) => threadId === thread.id) &&
    // Its agent is about to hear how a command ended.
    !AsyncResult.getOrElse(registry.get(terminalsAtom), () => []).some(
      ({ command, place }) => command?.kind === 'line' && place.threadId === thread.id,
    )
  /** One that was never used, so that they don't pile up. One with a draft or a follow-up is in use. */
  const emptyChatIn = (projectId: ProjectId) =>
    AsyncResult.getOrElse(workspace, () => ({ threads: [] })).threads.find(
      (thread) =>
        thread.projectId === projectId &&
        isAsNew(thread) &&
        isQuiet(thread) &&
        registry.get(unsentAtom(thread.id)) === null,
    )
  /** Null for one without a project. */
  const createThread = async (projectId: ProjectId | null) => {
    const empty = emptyChatIn(projectId ?? SCRATCH)
    if (empty) {
      showChat(empty.id)
      // It may be open already.
      setTimeout(focusMessage)
      return
    }
    // Nothing beside it could be typed in.
    closeDialog()
    const typing = catchTyping('Message for the new chat')
    const isCreated = await call((client) =>
      (projectId === null ? client('CreateScratchChat', undefined) : client('CreateThread', { projectId })).pipe(
        Effect.tap(({ id }) =>
          Effect.sync(() => {
            show(id)
            typing.handOver((text) => registry.set(draftAtom(id), text))
          }),
        ),
      ),
    )
    if (!isCreated) typing.cancel()
  }

  /** The project with the app's own source. */
  const own = known?.find(({ path }) => path === SOURCE.folder)
  /** Whether the next click takes a part of the app instead of using it. */
  const [isPointing, setPointing] = useState(false)
  /** Several places come together in one message: in the open chat, or else in the newest that nothing was sent in. */
  const askAbout = (projectId: ProjectId, text: string) => {
    setPointing(false)
    // It would take the focus back.
    document.querySelector<HTMLElement>('[popover=auto]:popover-open')?.hidePopover()
    const { threads } = AsyncResult.getOrElse(workspace, () => ({ threads: [] }))
    const write = (id: ThreadId) => {
      registry.set(addToDraftAtom, { id, text })
      showChat(id)
      registry.set(revealChatAtom, undefined)
      setTimeout(focusMessage)
    }
    const chat =
      openedThread?.projectId === projectId
        ? openedThread
        : threads.find((it) => it.projectId === projectId && !it.archived && isUnused(it) && isQuiet(it))
    if (chat) return write(chat.id)
    void call((client) =>
      client('CreateThread', { projectId }).pipe(Effect.tap(({ id }) => Effect.sync(() => write(id)))),
    )
  }

  const openedProject = useAtomValue(openedProjectAtom)
  const showOverview = () => {
    // First, as it gives the focus back.
    closeDialog()
    if (settings !== null || openedProject) offerFocus()
    show(null)
  }
  useEffect(() => window.bridge.onOpenOverview(showOverview), [settings, openedProject])
  const go = (direction: 'back' | 'forward') => {
    if (settings !== null) return direction === 'back' && setSettings(null)
    const { projects, threads } = AsyncResult.getOrElse(workspace, () => ({ projects: [], threads: [] }))
    const next = goAlong(trail.current, direction, (stop) =>
      // The overview is also what is shown instead of something that was deleted.
      stop === null ? openedProject !== undefined : [...threads, ...projects].some(({ id }) => id === stop),
    )
    if (!next) return
    trail.current = next
    if (next.now === null) showOverview()
    else setOpened(next.now)
  }
  /** Tickets need a repo. */
  const ticketed = AsyncResult.isSuccess(workspace) ? workspace.value.projects.filter(({ id }) => id !== SCRATCH) : []
  const chats = AsyncResult.getOrElse(workspace, () => ({ threads: [] })).threads
  /** Where a new chat goes: on the overview, to where the newest one is. */
  const newChatIn = place?.projectId ?? chats[0]?.projectId ?? ticketed[0]?.id ?? null

  const newestIn = chats.find(({ projectId }) => projectId !== SCRATCH)?.projectId
  /** For tickets and pull requests: the open project, or on the overview the one with the newest chat. */
  const nearestProject =
    ticketed.find(({ id }) => id === openedProject?.id) ?? ticketed.find(({ id }) => id === newestIn) ?? ticketed[0]

  const isSettings = settings !== null
  // Settings starts at its sections, and a start at what is open. At once, before the page there gets the focus.
  const isKnown = known !== null
  const startFirst = useAtomSet(firstStartAtom)
  useEffect(() => {
    if (isKnown && chats.length === 0) startFirst(undefined)
  }, [isKnown])
  useLayoutEffect(() => keepFocus(isSettings ? 'nav' : 'main'), [isSettings, isKnown])

  /** The only chat on screen. Settings hides it, and of those that are compared nothing says which one is meant. */
  const alone = isSettings || sides ? null : openedThread

  const showSetAside = useShowSetAside(alone?.id ?? null)
  const isKeptGoing = useKeptGoing(alone?.id ?? null) !== null
  useLostRows()
  const shortcuts = useShortcuts()
  useAppCommands([
    { id: 'palette', run: () => setPalette(true) },
    // Settings has one of its own.
    ...(isSettings
      ? []
      : [
          {
            id: 'sidebar' as const,
            title: sidebar ? 'Hide the sidebar' : 'Show the sidebar',
            run: () => setSidebar(!sidebar),
          },
        ]),
    { id: 'overview', run: showOverview },
    { id: 'back', run: () => go('back') },
    { id: 'forward', run: () => go('forward') },
    ...(own
      ? [
          {
            id: 'point' as const,
            run: () => setPointing(!isPointing),
          },
        ]
      : []),
    { id: 'next-area', run: () => goToArea(1) },
    { id: 'previous-area', run: () => goToArea(-1) },
    { id: 'context-menu', when: hasMenuFocus, run: openMenu },
    { id: 'settings', run: openSettings },
    ...(known ? [{ id: 'new-thread' as const, run: () => void createThread(newChatIn) }] : []),
    { id: 'new-scratch', run: () => void createThread(null) },
    ...(nearestProject ? [{ id: 'tickets' as const, run: () => setTicketing(true) }] : []),
    { id: 'add-project', run: () => void addProject() },
    { id: 'shortcuts', run: () => setHelping(true) },
    { id: 'search-chats', run: () => setSearching(true) },
    {
      id: 'next-needing',
      run: () => {
        const isWaiting = (id: ThreadId) => chats.some((chat) => chat.id === id && askedAt(chat.state) !== null)
        const next = nextNeeding(chats, opened) ?? [openedThread?.id].find((id) => id && isWaiting(id))
        if (!next) return
        showChat(next)
        if (isWaiting(next)) setAnswering(next)
      },
    },
    {
      id: 'next-chat',
      run: () => openThread(neighbour(inOrder(groups), opened, 1)?.id),
    },
    {
      id: 'previous-chat',
      run: () => openThread(neighbour(inOrder(groups), opened, -1)?.id),
    },
    ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map((nth) => ({
      id: `chat-${nth}` as const,
      run: () => openThread(inOrder(groups)[nth - 1]?.id),
    })),
    ...(alone
      ? [
          {
            id: 'pin' as const,
            title: alone.pinned ? 'Unpin this chat' : 'Pin this chat',
            run: () => pinThread(alone.id, !alone.pinned),
          },
          ...(canMarkUnread(alone) ? [{ id: 'mark-unread' as const, run: () => markUnread(alone.id) }] : []),
          {
            id: 'archive' as const,
            title: alone.archived ? 'Bring this chat back' : 'Archive this chat',
            run: () => archiveThread(alone.id, !alone.archived),
          },
          ...(showSetAside ? [{ id: 'set-aside' as const, run: showSetAside }] : []),
          { id: 'follow-up' as const, run: () => setFollowingUp(alone.id) },
          ...(canFork(alone) ? [{ id: 'fork' as const, run: () => setForking(alone.id) }] : []),
          ...(isKeptGoing || !(alone.archived || alone.planning || isUnused(alone))
            ? [
                {
                  id: 'keep-going' as const,
                  title: isKeptGoing ? 'No longer keep going' : 'Keep going',
                  run: () =>
                    void call((client) =>
                      client('KeepGoing', { threadId: alone.id, going: isKeptGoing ? null : { until: null } }),
                    ),
                },
              ]
            : []),
          { id: 'export' as const, run: () => setExported(alone.id) },
        ]
      : []),
  ])

  if (stopped || AsyncResult.isFailure(workspace)) return <BackendStopped diskFull={stopped?.diskFull ?? false} />
  if (!AsyncResult.isSuccess(workspace)) return null
  const { accounts, grants, projects, threads }: Workspace = workspace.value
  const thread = threads.find(({ id }) => id === opened)
  const project = projects.find(({ id }) => id === opened)
  const isFirstRun = shownProjects(projects, threads).length === 0 && !thread && !project
  const toExport = threads.find(({ id }) => id === exported)
  const toFork = threads.find(({ id }) => id === forking)
  const toFollowUp = threads.find(({ id }) => id === followingUp)

  const deleteProject = async ({ id, name, path }: Project) => {
    const chats = threads.filter(({ projectId }) => projectId === id)
    const worktreesOf = (all: Workspace['threads']) => all.flatMap(({ worktree }) => worktree?.path ?? [])
    const folders = [path, ...worktreesOf(chats)]
    const others = [
      ...projects.flatMap((other) => (other.id === id ? [] : other.path)),
      ...worktreesOf(threads.filter(({ projectId }) => projectId !== id)),
    ]
    const unsaved = unsavedOnlyIn(registry, folders, others).length
    if (!(await window.bridge.confirmDelete(name, path, unsaved))) return false
    if (!(await call((client) => client('DeleteProject', { projectId: id })))) return false
    for (const gone of [id, ...chats.map((chat) => chat.id)]) forget(gone)
    forgetFiles(registry, folders, others)
    return true
  }

  const renameProject = (projectId: ProjectId, name: string) =>
    void call((client) => client('RenameProject', { projectId, name }))

  const openFolder = async ({ path }: Project) => setError(await window.bridge.openFolder(path))

  return (
    <div className="flex h-full" data-bare={(!sidebar || isFirstRun) && settings === null && !fullScreen}>
      <Farewells />
      {isPointing && own && <Pointer onPick={(text) => askAbout(own.id, text)} onEnd={() => setPointing(false)} />}
      {accounts.map((account) => (
        <UsageRefresh
          key={account.id}
          account={account}
          working={threads.filter((thread) => thread.account === account.id && isActive(thread.state)).length}
          limitedUntil={Math.max(
            0,
            ...threads.map((thread) =>
              thread.account === account.id && !thread.archived ? (limitOf(thread)?.resetsAt ?? 0) : 0,
            ),
          )}
        />
      ))}
      {settings !== null ? (
        <SettingsSidebar section={settings} onSelect={setSettings} onBack={() => setSettings(null)} />
      ) : (
        sidebar &&
        !isFirstRun && (
          <Sidebar
            accounts={accounts}
            threads={threads}
            selected={opened}
            onSelect={show}
            onSelectProject={show}
            overview={{ selected: !thread && !project, onSelect: showOverview }}
            onOpenSettings={(account) => setSettings(account?.provider ?? 'codex')}
            onAddProject={addProject}
            onCreateThread={createThread}
            onOpenFolder={openFolder}
            onRenameThread={(threadId, title) => void call((client) => client('RenameThread', { threadId, title }))}
            onRenameProject={renameProject}
            onPinThread={pinThread}
            onMarkUnread={markUnread}
            onArchiveThread={archiveThread}
            onExportThread={setExported}
            onFollowUp={setFollowingUp}
            onFork={setForking}
            onDeleteThread={deleteThread}
            onDeleteProject={deleteProject}
            onTakeOut={own ? (text) => askAbout(own.id, text) : null}
          />
        )
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={`min-h-0 flex-1 ${terminal && tall && settings === null && place ? 'hidden' : 'flex'}`}>
          <main
            data-area
            onKeyDown={walkRows}
            className={`flex min-w-0 flex-1 flex-col ${panel !== null && settings === null && place ? (wide ? 'hidden' : 'max-[1100px]:hidden') : ''}`}
          >
            <Boundary
              of={`${settings} ${opened} ${sides !== null}`}
              instead={(why) => (
                <>
                  <header className="drag h-11 shrink-0 border-b border-line" />
                  <NotShown why={why} />
                </>
              )}
            >
              {settings !== null ? (
                <Settings section={settings} accounts={accounts} grants={grants} shortcuts={shortcuts} call={call} />
              ) : thread && sides ? (
                <CompareView sides={sides} />
              ) : thread ? (
                <ThreadView key={thread.id} thread={thread} accounts={accounts} call={call} />
              ) : project ? (
                <ProjectView
                  key={project.id}
                  project={project}
                  accounts={accounts}
                  threads={threads.filter(({ projectId }) => projectId === project.id)}
                  onRename={(name) => renameProject(project.id, name)}
                  onOpenFolder={() => openFolder(project)}
                  onDisallow={(rule) =>
                    void call((client) => client('DisallowCommand', { projectId: project.id, rule }))
                  }
                  onDisallowReviewer={(provider) =>
                    void call((client) => client('DisallowReviewer', { projectId: project.id, provider }))
                  }
                />
              ) : isFirstRun ? (
                <Welcome
                  accounts={accounts}
                  onAddProject={addProject}
                  onNewScratchChat={() => createThread(null)}
                  onOpenSettings={() => setSettings('codex')}
                />
              ) : (
                <Overview
                  accounts={accounts}
                  projects={projects}
                  onOpen={(id, panel) => {
                    openThread(id)
                    if (panel) showPanel(panel)
                  }}
                  onPin={pinThread}
                  onMarkUnread={markUnread}
                  onArchive={archiveThread}
                  onExport={setExported}
                  onFollowUp={setFollowingUp}
                  onFork={setForking}
                />
              )}
            </Boundary>
          </main>
          {settings === null && place && <Panel place={place} />}
        </div>
        {/* Not in `main`, which a panel can hide. */}
        {error !== null && (
          <div role="alert" className="flex items-start gap-3 border-t border-line bg-panel px-5 py-2 text-bad">
            <span className="max-h-[33vh] min-w-0 flex-1 overflow-y-auto wrap-anywhere whitespace-pre-line">
              {error}
            </span>
            <IconButton icon="close" label="Dismiss" onClick={() => setError(null)} />
          </div>
        )}
        {settings === null && place && terminal && <TerminalPanel place={place} />}
      </div>
      {settings === null && place && <QuickOpen place={place} />}
      {nearestProject && (
        <PullRequestInbox
          place={place ?? placeOf(nearestProject.id, null)}
          elsewhere={place ? null : nearestProject.name}
          onChoose={() => setSettings(null)}
        />
      )}
      {settings === null && place && <TerminalCommands place={place} />}
      <TicketCommands />
      <EnlargedPicture />
      <DayReport onOpen={openThread} />
      <BringIn onOpen={() => setSettings(null)} />
      {palette && <CommandPalette onOpen={show} onClose={() => setPalette(false)} />}
      <SetAsides />
      {toExport && <ExportChat thread={toExport} onClose={() => setExported(null)} />}
      {toFollowUp && <FollowUpForm thread={toFollowUp} onClose={() => setFollowingUp(null)} />}
      {toFork && (
        <ChooseModels
          thread={toFork}
          accounts={accounts}
          kind="fork"
          onConfigure={() => {}}
          onChoose={(others, alone) =>
            void call(compareWith({ threadId: toFork.id, others, message: null, alone })).then(
              (done) => done && setSettings(null),
            )
          }
          onClose={() => setForking(null)}
        />
      )}
      {ticketing && nearestProject && (
        <StartTickets
          project={nearestProject}
          projects={ticketed}
          accounts={accounts}
          threads={threads}
          onOpen={openThread}
          onClose={() => setTicketing(false)}
        />
      )}
      {helping && <Shortcuts onChange={() => setSettings('shortcuts')} onClose={() => setHelping(false)} />}
      {searching && (
        <ChatSearch
          onOpen={(threadId, itemId, query) => {
            setTarget(itemId && { threadId, itemId, query })
            setCompared(null)
            showChat(threadId)
          }}
          onBringIn={() => setSettings(null)}
          onClose={() => setSearching(false)}
        />
      )}
    </div>
  )
}
