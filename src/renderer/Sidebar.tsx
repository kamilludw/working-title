import { type MouseEvent, useEffect, useRef, useState } from 'react'
import {
  NEW_THREAD,
  type Project,
  type ProjectId,
  type Thread,
  type ThreadId,
  type ThreadState,
} from '../shared/domain.ts'
import { Icon, IconButton } from './Icon.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { RenameInput } from './RenameInput.tsx'
import { MIN, ResizeHandle } from './ResizeHandle.tsx'

const STATUS: Record<ThreadState['_tag'], { readonly label: string; readonly className: string } | null> = {
  Idle: null,
  Starting: { label: 'Starting', className: 'bg-muted' },
  Running: { label: 'Working', className: 'bg-accent' },
  AwaitingApproval: { label: 'Needs you', className: 'bg-warn' },
  Failed: { label: 'Failed', className: 'bg-bad' },
}
/** A dot that takes its place even when there is nothing to say, so that the sidebar's width doesn't jump. */
const Status = ({ state }: { readonly state: ThreadState['_tag'] }) => {
  const status = STATUS[state]
  return (
    <span className={`size-2 shrink-0 rounded-full ${status?.className ?? ''}`} title={status?.label}>
      <span className="sr-only">{status?.label}</span>
    </span>
  )
}

const DeleteButton = (props: { readonly name: string; readonly onClick: (event: MouseEvent<HTMLElement>) => void }) => (
  <IconButton
    icon="trash"
    label={`Delete ${props.name}`}
    // The second half of a double click would hit whatever moved up to take its place.
    onClick={(event) => event.detail < 2 && props.onClick(event)}
  />
)

const RenameButton = (props: { readonly name: string; readonly onClick: () => void }) => (
  <IconButton
    icon="pencil"
    label={`Rename ${props.name}`}
    // Taking the focus from an open field would save and close it, and the click open it again.
    onMouseDown={(event) => event.preventDefault()}
    onClick={props.onClick}
  />
)

/** Whether the name is being edited, which the right-click menu and the rename button start. */
const useRename = (save: (name: string) => void) => {
  const [renaming, setRenaming] = useState(false)
  return {
    renaming,
    onStart: () => setRenaming(true),
    onContextMenu: async (event: MouseEvent) => {
      event.preventDefault()
      if ((await window.bridge.itemMenu()) === 'rename') setRenaming(true)
    },
    onDone: (name: string | null) => {
      setRenaming(false)
      if (name !== null) save(name)
    },
  }
}

const ThreadRow = (props: {
  readonly thread: Thread
  readonly selected: boolean
  readonly onSelect: () => void
  readonly onRename: (title: string) => void
  readonly onDelete: () => void
}) => {
  const { thread } = props
  const select = useRef<HTMLButtonElement>(null)
  const { renaming, onContextMenu, onDone, onStart } = useRename(props.onRename)
  return (
    <li
      data-selected={props.selected}
      className="flex items-center rounded hover:bg-line/60 data-[selected=true]:bg-line"
    >
      <div className="relative flex min-w-0 flex-1">
        <button
          ref={select}
          type="button"
          aria-current={props.selected}
          // Keeps its place while renaming, so that the sidebar's width stays the same.
          className={`flex w-full items-center gap-2 rounded py-1 pl-2 text-left ${renaming ? 'invisible' : ''}`}
          onClick={props.onSelect}
          onContextMenu={onContextMenu}
        >
          <ProviderIcon provider={thread.provider} />
          <span className="flex-1 truncate">{thread.title}</span>
          <Status state={thread.state._tag} />
        </button>
        {renaming && (
          <div className="absolute inset-0 flex items-center gap-2 pl-2">
            <ProviderIcon provider={thread.provider} />
            <RenameInput name={thread.title} focusAfter={select} onDone={onDone} />
          </div>
        )}
      </div>
      <RenameButton name={thread.title} onClick={onStart} />
      <DeleteButton
        name={thread.title}
        onClick={({ currentTarget }) => {
          // This button is about to go.
          currentTarget.closest('section')?.querySelector<HTMLElement>('[data-new-thread]')?.focus()
          props.onDelete()
        }}
      />
    </li>
  )
}

const ProjectHeader = (props: {
  readonly project: Project
  readonly open: boolean
  readonly needsYou: boolean
  readonly onToggle: () => void
  readonly onCreateThread: () => void
  readonly onOpenFolder: () => void
  readonly onRename: (name: string) => void
  readonly onDelete: (event: MouseEvent<HTMLElement>) => void
}) => {
  const { open, project } = props
  const toggle = useRef<HTMLButtonElement>(null)
  const { renaming, onContextMenu, onDone, onStart } = useRename(props.onRename)
  return (
    <header className="flex items-center pb-1">
      <h2 className="relative flex min-w-0 flex-1 font-semibold" title={project.path}>
        <button
          ref={toggle}
          type="button"
          aria-expanded={open}
          className={`flex w-full items-center gap-2 rounded px-2 text-left ${renaming ? 'invisible' : ''}`}
          onClick={props.onToggle}
          onContextMenu={onContextMenu}
        >
          <Icon name="chevron" className={`text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className="flex-1 truncate">{project.name}</span>
          <Status state={props.needsYou ? 'AwaitingApproval' : 'Idle'} />
        </button>
        {renaming && (
          <div className="absolute inset-0 flex">
            <RenameInput name={project.name} focusAfter={toggle} onDone={onDone} />
          </div>
        )}
      </h2>
      <IconButton icon="plus" label={`New thread in ${project.name}`} data-new-thread onClick={props.onCreateThread} />
      <IconButton icon="folder" label={`Open the folder of ${project.name}`} onClick={props.onOpenFolder} />
      <RenameButton name={project.name} onClick={onStart} />
      <DeleteButton name={project.name} onClick={props.onDelete} />
    </header>
  )
}

const WIDTH = 'sidebar-width'
const COLLAPSED = 'collapsed-projects'
const loadCollapsed = (): ReadonlyArray<string> => JSON.parse(localStorage.getItem(COLLAPSED) ?? '[]')

export const Sidebar = (props: {
  readonly projects: ReadonlyArray<Project>
  readonly threads: ReadonlyArray<Thread>
  readonly selected: ThreadId | null
  readonly onSelect: (id: ThreadId) => void
  readonly onAddProject: () => void
  readonly onCreateThread: (id: ProjectId) => void
  readonly onOpenFolder: (project: Project) => void
  readonly onRenameThread: (id: ThreadId, title: string) => void
  readonly onRenameProject: (id: ProjectId, name: string) => void
  readonly onDeleteThread: (id: ThreadId) => void
  /** Resolves to whether it was deleted. */
  readonly onDeleteProject: (project: Project) => Promise<boolean>
}) => {
  const [collapsed, setCollapsed] = useState(loadCollapsed)
  const [width, setWidth] = useState(() => Number(localStorage.getItem(WIDTH)) || MIN)
  const resize = (next: number) => {
    setWidth(next)
    localStorage.setItem(WIDTH, String(next))
  }
  const names = useRef(new Map<string, string>())
  // A shorter name fits the sidebar to its names again, whatever width the user dragged it to before.
  useEffect(() => {
    const before = names.current
    names.current = new Map<string, string>([
      ...props.projects.map(({ id, name }) => [id, name] as const),
      ...props.threads.map(({ id, title }) => [id, title] as const),
    ])
    const shorter = [...names.current].some(([id, name]) => {
      const old = before.get(id) ?? NEW_THREAD
      return old !== NEW_THREAD && name.length < old.length
    })
    if (shorter) resize(MIN)
  })
  const addProject = useRef<HTMLButtonElement>(null)
  const collapse = (id: ProjectId, value: boolean) => {
    const next = [...collapsed.filter((other) => other !== id), ...(value ? [id] : [])]
    setCollapsed(next)
    localStorage.setItem(COLLAPSED, JSON.stringify(next))
  }
  return (
    <nav
      aria-label="Threads"
      className="relative flex w-max max-w-[40vw] shrink-0 flex-col border-r border-line bg-panel"
      // As wide as the user made it, or as its longest name needs.
      style={{ minWidth: `min(${width}px, 40vw)` }}
      // Deleting moves the focus, so a key held down too long would press the next button.
      onKeyDown={(event) => event.repeat && event.key === 'Enter' && event.preventDefault()}
    >
      <div className="drag h-11 shrink-0" />
      <div className="relative flex-1 overflow-y-auto px-2">
        {props.projects.map((project) => {
          const threads = props.threads.filter((thread) => thread.projectId === project.id)
          const open = !collapsed.includes(project.id)
          return (
            <section key={project.id} aria-label={project.name}>
              <ProjectHeader
                project={project}
                open={open}
                needsYou={!open && threads.some((thread) => thread.state._tag === 'AwaitingApproval')}
                onToggle={() => collapse(project.id, open)}
                onCreateThread={() => {
                  collapse(project.id, false)
                  props.onCreateThread(project.id)
                }}
                onOpenFolder={() => props.onOpenFolder(project)}
                onRename={(name) => props.onRenameProject(project.id, name)}
                onDelete={async ({ currentTarget }) => {
                  if (!(await props.onDeleteProject(project))) return
                  // Unless the user has already moved on.
                  const { activeElement, body } = document
                  if (activeElement === body || activeElement === currentTarget) addProject.current?.focus()
                }}
              />
              {open && (
                <ul>
                  {threads.map((thread) => (
                    <ThreadRow
                      key={thread.id}
                      thread={thread}
                      selected={thread.id === props.selected}
                      onSelect={() => props.onSelect(thread.id)}
                      onRename={(title) => props.onRenameThread(thread.id, title)}
                      onDelete={() => props.onDeleteThread(thread.id)}
                    />
                  ))}
                </ul>
              )}
            </section>
          )
        })}
      </div>
      <button
        ref={addProject}
        type="button"
        className="m-2 rounded border border-line px-3 py-1.5 hover:bg-line/60"
        onClick={props.onAddProject}
      >
        Add project
      </button>
      <ResizeHandle width={width} onResize={resize} />
    </nav>
  )
}
