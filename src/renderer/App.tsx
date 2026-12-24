import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useRef, useState } from 'react'
import {
  type ItemId,
  isActive,
  type Project,
  type ProjectId,
  SCRATCH,
  type ThreadId,
  type Workspace,
} from '../shared/domain.ts'
import { BackendStopped } from './BackendStopped.tsx'
import { BringIn } from './BringIn.tsx'
import { workspaceAtom } from './backend.ts'
import { ChatSearch } from './ChatSearch.tsx'
import { CommandPalette } from './CommandPalette.tsx'
import { CompareView } from './CompareView.tsx'
import { errorAtom, useCall } from './call.ts'
import { inOrder, neighbour, nextNeeding, shownProjects } from './chats.ts'
import { useAppCommands, useShortcuts } from './commands.ts'
import { DayReport } from './DayReport.tsx'
import { ExportChat, exportedAtom } from './ExportChat.tsx'
import { QuickOpen } from './files/QuickOpen.tsx'
import { Farewells, useDeleteThread } from './Leaving.tsx'
import { Overview } from './overview/Overview.tsx'
import { ProjectView } from './ProjectView.tsx'
import { PullRequestInbox } from './PullRequestInbox.tsx'
import { Panel } from './panels.tsx'
import { Settings, type SettingsSection, SettingsSidebar } from './Settings.tsx'
import { Shortcuts } from './Shortcuts.tsx'
import { Sidebar } from './Sidebar.tsx'
import { StartTickets } from './StartTickets.tsx'
import { comparedAtom, twinAtom } from './startAtoms.ts'
import { TerminalPanel } from './TerminalPanel.tsx'
import { ThreadView } from './ThreadView.tsx'
import { TicketCommands } from './TicketLink.tsx'
import { TerminalCommands } from './terminal/TerminalCommands.tsx'
import { goAlong, type Stop, type Trail, visit } from './trail.ts'
import { UsageRefresh } from './Usage.tsx'
import {
  groupsAtom,
  openedAtom,
  openedProjectAtom,
  openedThreadAtom,
  panelAtom,
  placeAtom,
  sidebarAtom,
  targetAtom,
  terminalAtom,
  terminalTallAtom,
  wideAtom,
} from './ui.ts'
import { useLooking } from './useLooking.ts'
import { Welcome } from './Welcome.tsx'

export const App = () => {
  const workspace = useAtomValue(workspaceAtom)
  const call = useCall()
  const [opened, setOpened] = useAtom(openedAtom)
  /** Shown instead of the threads, unless null. */
  const [settings, setSettings] = useState<SettingsSection | null>(null)
  const [palette, setPalette] = useState(false)
  const [searching, setSearching] = useState(false)
  const [ticketing, setTicketing] = useState(false)
  const [helping, setHelping] = useState(false)
  const [compared, setCompared] = useAtom(comparedAtom)
  const openedThread = useAtomValue(openedThreadAtom)
  const twin = useAtomValue(twinAtom(openedThread?.id ?? null))
  const groups = useAtomValue(groupsAtom)
  const setTarget = useAtomSet(targetAtom)
  const [error, setError] = useAtom(errorAtom)
  const place = useAtomValue(placeAtom)
  const [panel, setPanel] = useAtom(panelAtom)
  const [wide, setWide] = useAtom(wideAtom)
  const terminal = useAtomValue(terminalAtom)
  const tall = useAtomValue(terminalTallAtom)
  const [sidebar, setSidebar] = useAtom(sidebarAtom)
  const [exported, setExported] = useAtom(exportedAtom)
  const trail = useRef<Trail>({ back: [], now: opened, forward: [] })
  useEffect(() => {
    trail.current = visit(trail.current, opened)
  }, [opened])

  const [stopped, setStopped] = useState(false)
  useEffect(() => window.bridge.onBackendStopped(() => setStopped(true)), [])

  // Whatever section is open already is fine.
  useEffect(() => window.bridge.onOpenSettings(() => setSettings((section) => section ?? 'codex')), [])

  /** One at a time. */
  const showPalette = (which: 'commands' | 'search' | 'tickets' | 'shortcuts') => {
    setPalette(which === 'commands')
    setSearching(which === 'search')
    setTicketing(which === 'tickets')
    setHelping(which === 'shortcuts')
  }
  /** Null for the overview. */
  const show = (stop: Stop) => {
    // Whatever would cover it.
    setSettings(null)
    setPalette(false)
    setSearching(false)
    setTicketing(false)
    setHelping(false)
    setWide(false)
    setOpened(stop)
  }
  const openThread = (id: ThreadId | undefined) => id !== undefined && show(id)
  useEffect(() => window.bridge.onOpenThread(openThread), [])
  /** The one beside the opened thread, when they are compared. */
  const rival = openedThread && compared === openedThread.id ? twin : null
  useLooking(settings === null ? (openedThread?.id ?? null) : null, settings === null ? (rival?.id ?? null) : null)

  const archiveThread = (threadId: ThreadId, on: boolean) => {
    if (on && threadId === opened) {
      const others = inOrder(groups).filter((chat) => !chat.archived || chat.id === threadId)
      const next = neighbour(others, threadId, 1)
      setOpened(next && next.id !== threadId ? next.id : (openedThread?.projectId ?? null))
    }
    void call((client) => client('ArchiveThread', { threadId, on }))
  }
  const deleteThread = useDeleteThread()
  const pinThread = (threadId: ThreadId, on: boolean) => void call((client) => client('PinThread', { threadId, on }))

  const addProject = async () => {
    const path = await window.bridge.pickFolder()
    if (path !== null) await call((client) => client('AddProject', { path }))
  }
  const known = AsyncResult.isSuccess(workspace) ? workspace.value.projects : null
  useEffect(() => {
    if (known === null) return
    return window.bridge.onOpenFolder(async (path) => {
      const project = known.find((project) => project.path === path)
      if (project) return show(project.id)
      if (!(await window.bridge.trustFolder(path))) return
      await call((client) => client('AddProject', { path }).pipe(Effect.tap(({ id }) => Effect.sync(() => show(id)))))
    })
  }, [known])
  /** Null for one without a project. */
  const createThread = (projectId: ProjectId | null) =>
    call((client) =>
      (projectId === null ? client('CreateScratchChat', undefined) : client('CreateThread', { projectId })).pipe(
        Effect.tap((created) =>
          Effect.sync(() => {
            show(created.id)
          }),
        ),
      ),
    )

  const openedProject = useAtomValue(openedProjectAtom)
  const showOverview = () => {
    // The page takes the focus when nothing has it.
    if (settings !== null || openedProject) (document.activeElement as HTMLElement | null)?.blur()
    show(null)
  }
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
  const anyProject = ticketed.find(({ id }) => id === openedProject?.id) ?? ticketed[0]

  useShortcuts()
  useAppCommands([
    {
      id: 'palette',
      title: 'Commands and chats',
      keys: '⌘K',
      hidden: true,
      overDialog: true,
      run: () => showPalette('commands'),
    },
    {
      id: 'sidebar',
      title: sidebar ? 'Hide the sidebar' : 'Show the sidebar',
      keys: '⌘B',
      run: () => setSidebar(!sidebar),
    },
    { id: 'overview', title: 'Overview', keys: '⌘⇧D', overDialog: true, run: showOverview },
    { id: 'back', title: 'Back', keys: '⌘[', run: () => go('back') },
    { id: 'forward', title: 'Forward', keys: '⌘]', run: () => go('forward') },
    { id: 'settings', title: 'Settings', keys: '⌘,', run: () => setSettings('codex') },
    ...(place
      ? [
          {
            id: 'new-thread',
            title: 'New chat',
            keys: '⌘N',
            overDialog: true,
            run: () => void createThread(place.projectId),
          },
        ]
      : []),
    { id: 'new-scratch', title: 'New scratch chat', run: () => void createThread(null) },
    ...(anyProject
      ? [
          {
            id: 'tickets',
            title: 'Start from a ticket',
            keys: '⌘⇧N',
            overDialog: true,
            run: () => showPalette('tickets'),
          },
        ]
      : []),
    { id: 'add-project', title: 'Add project', run: () => void addProject() },
    {
      id: 'shortcuts',
      title: 'Keyboard shortcuts',
      keys: '⌘⇧?',
      overDialog: true,
      run: () => showPalette('shortcuts'),
    },
    { id: 'search-chats', title: 'Search all chats', keys: '⌘⇧K', overDialog: true, run: () => showPalette('search') },
    {
      id: 'next-needing',
      title: 'Next chat that needs you',
      keys: '⌘⇧A',
      overDialog: true,
      run: () => openThread(nextNeeding(AsyncResult.isSuccess(workspace) ? workspace.value.threads : [], opened)),
    },
    {
      id: 'next-chat',
      title: 'Next chat',
      keys: '⌘⌥↓',
      overDialog: true,
      run: () => openThread(neighbour(inOrder(groups), opened, 1)?.id),
    },
    {
      id: 'previous-chat',
      title: 'Previous chat',
      keys: '⌘⌥↑',
      overDialog: true,
      run: () => openThread(neighbour(inOrder(groups), opened, -1)?.id),
    },
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((nth) => ({
      id: `chat-${nth}`,
      title: `Chat ${nth}`,
      keys: `⌘${nth}`,
      overDialog: true,
      hidden: true,
      run: () => openThread(inOrder(groups)[nth - 1]?.id),
    })),
    ...(openedThread
      ? [
          {
            id: 'pin',
            title: openedThread.pinned ? 'Unpin this chat' : 'Pin this chat',
            run: () => pinThread(openedThread.id, !openedThread.pinned),
          },
          {
            id: 'archive',
            title: openedThread.archived ? 'Bring this chat back' : 'Archive this chat',
            run: () => archiveThread(openedThread.id, !openedThread.archived),
          },
          { id: 'export', title: 'Export this chat', run: () => setExported(openedThread.id) },
        ]
      : []),
  ])

  if (stopped || AsyncResult.isFailure(workspace)) return <BackendStopped />
  if (!AsyncResult.isSuccess(workspace)) return null
  const { accounts, grants, projects, threads }: Workspace = workspace.value
  const thread = threads.find(({ id }) => id === opened)
  const project = projects.find(({ id }) => id === opened)
  const isFirstRun = shownProjects(projects, threads).length === 0 && !thread && !project
  const toExport = threads.find(({ id }) => id === exported)

  const deleteProject = async ({ id, name, path }: Project) =>
    (await window.bridge.confirmDelete(name, path)) &&
    (await call((client) => client('DeleteProject', { projectId: id })))

  const renameProject = (projectId: ProjectId, name: string) =>
    void call((client) => client('RenameProject', { projectId, name }))

  const openFolder = async ({ path }: Project) => setError(await window.bridge.openFolder(path))

  return (
    <div className="flex h-full" data-bare={(!sidebar || isFirstRun) && settings === null}>
      <Farewells />
      {accounts.map((account) => (
        <UsageRefresh
          key={account.id}
          account={account}
          working={threads.filter((thread) => thread.account === account.id && isActive(thread.state)).length}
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
            onArchiveThread={archiveThread}
            onExportThread={setExported}
            onDeleteThread={deleteThread}
            onDeleteProject={deleteProject}
          />
        )
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={`min-h-0 flex-1 ${terminal && tall && settings === null && place ? 'hidden' : 'flex'}`}>
          <main
            className={`flex min-w-0 flex-1 flex-col ${panel !== null && settings === null && place ? (wide ? 'hidden' : 'max-[1100px]:hidden') : ''}`}
          >
            {settings !== null ? (
              <Settings section={settings} accounts={accounts} grants={grants} call={call} />
            ) : thread && rival ? (
              <CompareView sides={[thread, rival]} threads={threads} />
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
                onDisallow={(rule) => void call((client) => client('DisallowCommand', { projectId: project.id, rule }))}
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
                projects={projects}
                onOpen={(id, panel) => {
                  if (panel) setPanel(panel)
                  openThread(id)
                }}
                onPin={pinThread}
                onArchive={archiveThread}
                onExport={setExported}
              />
            )}
          </main>
          {settings === null && place && <Panel place={place} />}
        </div>
        {/* Not in `main`, which a panel can hide. */}
        {error !== null && (
          <div role="alert" className="flex items-start gap-3 border-t border-line bg-panel px-5 py-2 text-bad">
            <span className="flex-1">{error}</span>
            <button type="button" onClick={() => setError(null)}>
              Dismiss
            </button>
          </div>
        )}
        {settings === null && place && terminal && <TerminalPanel place={place} />}
      </div>
      {settings === null && place && <QuickOpen place={place} />}
      {place && <PullRequestInbox place={place} onChoose={() => setSettings(null)} />}
      {settings === null && place && <TerminalCommands place={place} />}
      <TicketCommands />
      <DayReport onOpen={openThread} />
      <BringIn onOpen={() => setSettings(null)} />
      {palette && <CommandPalette onOpen={show} onClose={() => setPalette(false)} />}
      {toExport && <ExportChat thread={toExport} onClose={() => setExported(null)} />}
      {ticketing && anyProject && (
        <StartTickets
          project={anyProject}
          projects={ticketed}
          accounts={accounts}
          threads={threads}
          onOpen={openThread}
          onClose={() => setTicketing(false)}
        />
      )}
      {helping && <Shortcuts onClose={() => setHelping(false)} />}
      {searching && (
        <ChatSearch
          onOpen={(threadId: ThreadId, itemId: ItemId) => {
            setTarget({ threadId, itemId })
            setCompared(null)
            openThread(threadId)
          }}
          onClose={() => setSearching(false)}
        />
      )}
    </div>
  )
}
