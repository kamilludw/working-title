import { useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useRef, useState } from 'react'
import { type Account, accountLabel, type Project, SCRATCH, type Thread, UNSET } from '../shared/domain.ts'
import { Elsewhere } from './BringIn.tsx'
import { catalogsAtom, projectContextAtom } from './backend.ts'
import { CheckCommand } from './Care.tsx'
import { IconButton } from './Icon.tsx'
import { PortsSwitch } from './Ports.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { AgentsSwitch } from './preview/AgentsSwitch.tsx'
import { RenameInput } from './RenameInput.tsx'
import { Schedules } from './Schedules.tsx'
import { MemoryNotes } from './SharedContext.tsx'
import { resolve } from './settings.ts'
import { Templates } from './Templates.tsx'
import { TicketAddress } from './TicketLink.tsx'
import { BranchPattern, SetupCommand, WorktreeList } from './WorktreeList.tsx'
import { headAtom } from './worktrees.ts'

const count = (number: number, one: string) => `${number} ${one}${number === 1 ? '' : 's'}`

const Row = (props: { readonly name: string; readonly children: ReactNode }) => (
  <div className="flex items-baseline gap-4 border-t border-line py-3 first:border-t-0">
    <dt className="w-28 shrink-0 text-muted">{props.name}</dt>
    <dd className="min-w-0 flex-1 wrap-anywhere">{props.children}</dd>
  </div>
)

const Group = (props: { readonly name?: string; readonly children: ReactNode }) => (
  <section aria-label={props.name}>
    {props.name && <h2 className="mt-5 mb-1 text-sm font-semibold">{props.name}</h2>}
    <dl>{props.children}</dl>
  </section>
)

export const ProjectView = (props: {
  readonly project: Project
  readonly accounts: ReadonlyArray<Account>
  readonly threads: ReadonlyArray<Thread>
  readonly onRename: (name: string) => void
  readonly onOpenFolder: () => void
  readonly onDisallow: (rule: string) => void
}) => {
  const { accounts, project, threads } = props
  const [renaming, setRenaming] = useState(false)
  const pencil = useRef<HTMLButtonElement>(null)
  const catalogs = useAtomValue(catalogsAtom(project.id))
  const context = useAtomValue(projectContextAtom(project.id))
  const head = useAtomValue(headAtom(project.path))

  /** The model a new thread would get when the user has never picked one. */
  const modelOf = (id: Account['id']) => {
    const result = catalogs.get(id)
    if (!result || AsyncResult.isInitial(result)) return 'Loading…'
    if (AsyncResult.isFailure(result)) return Cause.prettyErrors(result.cause)[0]?.message ?? 'Not available'
    const { model, shown } = resolve(result.value, UNSET)
    return model?.name ?? shown.model ?? ''
  }
  const isRepo = head?._tag === 'Branch' || head?._tag === 'Detached'
  const list = (names: ReadonlyArray<string>) => (names.length === 0 ? 'None' : names.join(', '))
  const short = (path: string) => (path.startsWith(`${project.path}/`) ? path.slice(project.path.length + 1) : path)
  return (
    <section aria-label={project.name} className="flex min-h-0 flex-1 flex-col">
      <header className="drag flex h-11 shrink-0 items-center gap-2 border-b border-line px-5">
        {renaming ? (
          <RenameInput
            name={project.name}
            focusAfter={pencil}
            onDone={(name) => {
              setRenaming(false)
              if (name !== null) props.onRename(name)
            }}
          />
        ) : (
          <>
            <h1 className="truncate font-semibold">{project.name}</h1>
            {project.id !== SCRATCH && (
              <IconButton ref={pencil} icon="pencil" label="Rename" onClick={() => setRenaming(true)} />
            )}
          </>
        )}
        <PanelButtons />
      </header>
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto max-w-3xl px-5 py-2">
          <Group>
            <Row name="Directory">
              <span className="flex items-center gap-2">
                <span className="min-w-0">{project.path}</span>
                <IconButton icon="folder" label="Open the folder" onClick={props.onOpenFolder} />
              </span>
            </Row>
            <Row name="Agents">
              <ul className="space-y-1">
                {accounts
                  .toSorted((a, b) => a.provider.localeCompare(b.provider))
                  .map((account) => (
                    <li key={account.id} className="flex items-center gap-2">
                      <span aria-hidden>
                        <ProviderIcon provider={account.provider} />
                      </span>
                      <span className="shrink-0">{accountLabel(account, accounts)}</span>
                      <span className="min-w-0 flex-1 truncate text-muted">{modelOf(account.id)}</span>
                      <span className="shrink-0 text-muted">
                        {count(threads.filter((thread) => thread.account === account.id).length, 'chat')}
                      </span>
                    </li>
                  ))}
              </ul>
            </Row>
          </Group>
          <Group name="What agents know">
            {AsyncResult.isSuccess(context) && (
              <>
                <Row name="Instructions">{list(context.value.instructions.map(short))}</Row>
                <Row name="Skills">{list(context.value.skills)}</Row>
                <Row name="MCP servers">{list(context.value.mcpServers)}</Row>
              </>
            )}
            {AsyncResult.isFailure(context) && (
              <Row name="Context">
                <span className="text-bad">{Cause.prettyErrors(context.cause)[0]?.message}</span>
              </Row>
            )}
            <Row name="Memory">
              <MemoryNotes projectId={project.id} />
            </Row>
          </Group>
          <Group name="What agents may do">
            <Row name="Commands">
              {project.allowed.length === 0 ? (
                <span className="text-muted">Agents ask before they run one that changes something.</span>
              ) : (
                <>
                  <p className="text-muted">Agents run these without asking, whatever follows them.</p>
                  <ul>
                    {project.allowed.map((rule) => (
                      <li key={rule} className="flex items-center gap-2">
                        <code className="min-w-0 flex-1">{rule}</code>
                        <IconButton
                          icon="trash"
                          label={`Ask again for ${rule}`}
                          onClick={() => props.onDisallow(rule)}
                        />
                      </li>
                    ))}
                  </ul>
                </>
              )}
            </Row>
            <Row name="Preview">
              <AgentsSwitch projectId={project.id} />
            </Row>
          </Group>
          <Group name="Chats">
            <Row name="Templates">
              <Templates projectId={project.id} />
            </Row>
            <Row name="Schedules">
              <Schedules projectId={project.id} accounts={accounts} />
            </Row>
            <Row name="Check">
              <CheckCommand projectId={project.id} />
            </Row>
            {project.id !== SCRATCH && (
              <Row name="Tickets">
                <TicketAddress projectId={project.id} />
              </Row>
            )}
            <Row name="Elsewhere">
              <Elsewhere project={project} />
            </Row>
          </Group>
          {isRepo && (
            <Group name="Git">
              <Row name="Worktrees">
                <WorktreeList project={project} threads={threads} />
              </Row>
              <Row name="Branches">
                <BranchPattern projectId={project.id} />
              </Row>
              <Row name="Setup">
                <SetupCommand projectId={project.id} />
              </Row>
              <Row name="Ports">
                <PortsSwitch projectId={project.id} />
              </Row>
            </Group>
          )}
        </div>
      </div>
    </section>
  )
}
