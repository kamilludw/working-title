import {
  PROVIDER_NAMES,
  type Project,
  type ProjectId,
  Provider,
  type Thread,
  type ThreadId,
  type ThreadState,
} from '../shared/domain.ts'

const STATUS: Record<ThreadState['_tag'], { readonly label: string; readonly className: string } | null> = {
  Idle: null,
  Starting: { label: 'Starting', className: 'text-muted' },
  Running: { label: 'Working', className: 'text-accent' },
  AwaitingApproval: { label: 'Needs you', className: 'text-warn' },
  Failed: { label: 'Failed', className: 'text-bad' },
}

export const Sidebar = (props: {
  readonly projects: ReadonlyArray<Project>
  readonly threads: ReadonlyArray<Thread>
  readonly selected: ThreadId | null
  readonly onSelect: (id: ThreadId) => void
  readonly onAddProject: () => void
  readonly onCreateThread: (id: ProjectId, provider: Provider) => void
}) => (
  <nav aria-label="Threads" className="flex w-60 shrink-0 flex-col border-r border-line bg-panel">
    <div className="drag h-11 shrink-0" />
    <div className="flex-1 space-y-5 overflow-y-auto px-2">
      {props.projects.map((project) => (
        <section key={project.id} aria-label={project.name}>
          <header className="flex items-center gap-2 px-2 pb-1">
            <h2 className="flex-1 truncate font-semibold" title={project.path}>
              {project.name}
            </h2>
            {Provider.literals.map((provider) => (
              <button
                key={provider}
                type="button"
                className="rounded px-1 text-xs text-muted hover:text-text"
                aria-label={`New ${PROVIDER_NAMES[provider]} thread in ${project.name}`}
                onClick={() => props.onCreateThread(project.id, provider)}
              >
                + {PROVIDER_NAMES[provider]}
              </button>
            ))}
          </header>
          <ul>
            {props.threads
              .filter((thread) => thread.projectId === project.id)
              .map((thread) => {
                const status = STATUS[thread.state._tag]
                return (
                  <li key={thread.id}>
                    <button
                      type="button"
                      aria-current={thread.id === props.selected}
                      className="flex w-full items-baseline gap-2 rounded px-2 py-1 text-left hover:bg-line/60 aria-[current=true]:bg-line"
                      onClick={() => props.onSelect(thread.id)}
                    >
                      <span className="flex-1 truncate">{thread.title}</span>
                      {status && <span className={`shrink-0 text-xs ${status.className}`}>{status.label}</span>}
                    </button>
                  </li>
                )
              })}
          </ul>
        </section>
      ))}
    </div>
    <button
      type="button"
      className="m-2 rounded border border-line px-3 py-1.5 hover:bg-line/60"
      onClick={props.onAddProject}
    >
      Add project
    </button>
  </nav>
)
