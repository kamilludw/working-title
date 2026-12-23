import { useAtom, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { isActive, type Project, type ProjectId, type Workspace } from '../shared/domain.ts'
import { workspaceAtom } from './backend.ts'
import { CommandPalette } from './CommandPalette.tsx'
import { errorAtom, useCall } from './call.ts'
import { useAppCommands, useShortcuts } from './commands.ts'
import { ProjectView } from './ProjectView.tsx'
import { Panel } from './panels.tsx'
import { Settings, type SettingsSection, SettingsSidebar } from './Settings.tsx'
import { Sidebar } from './Sidebar.tsx'
import { TerminalPanel } from './TerminalPanel.tsx'
import { ThreadView } from './ThreadView.tsx'
import { TerminalCommands } from './terminal/TerminalCommands.tsx'
import { UsageRefresh } from './Usage.tsx'
import { openedAtom, panelAtom, placeAtom, sidebarAtom, terminalAtom, terminalTallAtom, wideAtom } from './ui.ts'

export const App = () => {
  const workspace = useAtomValue(workspaceAtom)
  const call = useCall()
  const [opened, setOpened] = useAtom(openedAtom)
  /** Shown instead of the threads, unless null. */
  const [settings, setSettings] = useState<SettingsSection | null>(null)
  const [palette, setPalette] = useState(false)
  const [error, setError] = useAtom(errorAtom)
  const place = useAtomValue(placeAtom)
  const panel = useAtomValue(panelAtom)
  const wide = useAtomValue(wideAtom)
  const terminal = useAtomValue(terminalAtom)
  const tall = useAtomValue(terminalTallAtom)
  const [sidebar, setSidebar] = useAtom(sidebarAtom)

  // Whatever section is open already is fine.
  useEffect(() => window.bridge.onOpenSettings(() => setSettings((section) => section ?? 'codex')), [])

  const addProject = async () => {
    const path = await window.bridge.pickFolder()
    if (path !== null) await call((client) => client('AddProject', { path }))
  }
  const createThread = (projectId: ProjectId) =>
    call((client) =>
      client('CreateThread', { projectId }).pipe(
        Effect.tap((created) =>
          Effect.sync(() => {
            setSettings(null)
            setOpened(created.id)
          }),
        ),
      ),
    )

  useShortcuts()
  useAppCommands([
    { id: 'palette', title: 'Commands and chats', keys: '⌘K', hidden: true, run: () => setPalette(true) },
    {
      id: 'sidebar',
      title: sidebar ? 'Hide the sidebar' : 'Show the sidebar',
      keys: '⌘B',
      run: () => setSidebar(!sidebar),
    },
    { id: 'settings', title: 'Settings', keys: '⌘,', run: () => setSettings('codex') },
    ...(place
      ? [{ id: 'new-thread', title: 'New chat', keys: '⌘N', run: () => void createThread(place.projectId) }]
      : []),
    { id: 'add-project', title: 'Add project', keys: '⌘⇧O', run: () => void addProject() },
  ])

  if (AsyncResult.isFailure(workspace))
    return <p className="p-10 text-bad">Lost the connection to the background process. Restart the app.</p>
  if (!AsyncResult.isSuccess(workspace)) return null
  const { accounts, grants, projects, threads }: Workspace = workspace.value
  const thread = threads.find(({ id }) => id === opened)
  const project = projects.find(({ id }) => id === opened)

  const deleteProject = async ({ id, name, path }: Project) =>
    (await window.bridge.confirmDelete(name, path)) &&
    (await call((client) => client('DeleteProject', { projectId: id })))

  const renameProject = (projectId: ProjectId, name: string) =>
    void call((client) => client('RenameProject', { projectId, name }))

  const openFolder = async ({ path }: Project) => setError(await window.bridge.openFolder(path))

  return (
    <div className="flex h-full" data-bare={!sidebar && settings === null}>
      {accounts.map((account) => (
        <UsageRefresh
          key={account.id}
          account={account}
          working={threads.some((thread) => thread.account === account.id && isActive(thread.state))}
        />
      ))}
      {settings !== null ? (
        <SettingsSidebar section={settings} onSelect={setSettings} onBack={() => setSettings(null)} />
      ) : (
        sidebar && (
          <Sidebar
            accounts={accounts}
            projects={projects}
            threads={threads}
            selected={opened}
            onSelect={setOpened}
            onSelectProject={setOpened}
            onOpenSettings={(account) => setSettings(account?.provider ?? 'codex')}
            onAddProject={addProject}
            onCreateThread={createThread}
            onOpenFolder={openFolder}
            onRenameThread={(threadId, title) => void call((client) => client('RenameThread', { threadId, title }))}
            onRenameProject={renameProject}
            onDeleteThread={(threadId) => void call((client) => client('DeleteThread', { threadId }))}
            onDeleteProject={deleteProject}
          />
        )
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className={`min-h-0 flex-1 ${terminal && tall && settings === null && place ? 'hidden' : 'flex'}`}>
          <main
            className={`flex min-w-0 flex-1 flex-col ${panel !== null && settings === null && place ? (wide ? 'hidden' : 'max-[1100px]:hidden') : ''}`}
          >
            {error !== null && (
              <div role="alert" className="flex items-start gap-3 border-b border-line bg-panel px-5 py-2 text-bad">
                <span className="flex-1">{error}</span>
                <button type="button" onClick={() => setError(null)}>
                  Dismiss
                </button>
              </div>
            )}
            {settings !== null ? (
              <Settings section={settings} accounts={accounts} grants={grants} call={call} />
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
              />
            ) : (
              <div className="drag grid flex-1 place-items-center text-muted">
                {projects.length === 0 ? 'Add a project folder to start.' : 'Pick a thread, or start a new one.'}
              </div>
            )}
          </main>
          {settings === null && place && <Panel place={place} />}
        </div>
        {settings === null && place && terminal && <TerminalPanel place={place} />}
      </div>
      {settings === null && place && <TerminalCommands place={place} />}
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
    </div>
  )
}
