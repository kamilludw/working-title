import { useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause, Effect, Exit } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useCallback, useEffect, useRef, useState } from 'react'
import { isActive, type Project, type ProjectId, type ThreadId, type Workspace } from '../shared/domain.ts'
import { type Call, callAtom, workspaceAtom } from './backend.ts'
import { ProjectView } from './ProjectView.tsx'
import { Settings, type SettingsSection, SettingsSidebar } from './Settings.tsx'
import { Sidebar } from './Sidebar.tsx'
import { ThreadView } from './ThreadView.tsx'
import { UsageRefresh } from './Usage.tsx'

export const App = () => {
  const workspace = useAtomValue(workspaceAtom)
  const runCall = useAtomSet(callAtom, { mode: 'promiseExit' })
  const [opened, setOpened] = useState<ThreadId | ProjectId | null>(null)
  /** Shown instead of the threads, unless null. */
  const [settings, setSettings] = useState<SettingsSection | null>(null)
  const drafts = useRef(new Map<ThreadId, string>())
  const [error, setError] = useState<string | null>(null)

  /** Resolves to true when the request succeeded; otherwise shows why it didn't. */
  const call = useCallback(
    async (request: Call) => {
      const exit = await runCall(request)
      setError(Exit.isFailure(exit) ? (Cause.prettyErrors(exit.cause)[0]?.message ?? 'Something went wrong.') : null)
      return Exit.isSuccess(exit)
    },
    [runCall],
  )

  // Whatever section is open already is fine.
  useEffect(() => window.bridge.onOpenSettings(() => setSettings((section) => section ?? 'codex')), [])

  if (AsyncResult.isFailure(workspace))
    return <p className="p-10 text-bad">Lost the connection to the background process. Restart the app.</p>
  if (!AsyncResult.isSuccess(workspace)) return null
  const { accounts, grants, projects, threads }: Workspace = workspace.value
  const thread = threads.find(({ id }) => id === opened)
  const project = projects.find(({ id }) => id === opened)

  const addProject = async () => {
    const path = await window.bridge.pickFolder()
    if (path !== null) await call((client) => client('AddProject', { path }))
  }
  const createThread = (projectId: ProjectId) =>
    call((client) =>
      client('CreateThread', { projectId }).pipe(Effect.tap((created) => Effect.sync(() => setOpened(created.id)))),
    )
  const deleteProject = async ({ id, name, path }: Project) =>
    (await window.bridge.confirmDelete(name, path)) &&
    (await call((client) => client('DeleteProject', { projectId: id })))

  const renameProject = (projectId: ProjectId, name: string) =>
    void call((client) => client('RenameProject', { projectId, name }))

  const openFolder = async ({ path }: Project) => setError(await window.bridge.openFolder(path))

  return (
    <div className="flex h-full">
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
      )}
      <main className="flex min-w-0 flex-1 flex-col">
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
          <ThreadView key={thread.id} thread={thread} accounts={accounts} call={call} drafts={drafts.current} />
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
    </div>
  )
}
