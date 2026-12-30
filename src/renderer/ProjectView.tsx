import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { type Account, accountLabel, type Project, SCRATCH, type Thread, UNSET } from '../shared/domain.ts'
import { count } from '../shared/markdown.ts'
import { About } from './About.tsx'
import { Elsewhere } from './BringIn.tsx'
import { catalogsAtom, claudeNotesAtom, memoryAtom, modelsAtom, projectContextAtom } from './backend.ts'
import { CheckCommand } from './Care.tsx'
import { IconButton } from './Icon.tsx'
import { usable } from './modelLists.ts'
import { NeverRules } from './NeverRun.tsx'
import { PortsSwitch } from './Ports.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { RenameInput } from './RenameInput.tsx'
import { Schedules } from './Schedules.tsx'
import { MemoryNotes } from './SharedContext.tsx'
import { resolve } from './settings.ts'
import { Templates } from './Templates.tsx'
import { TicketAddress } from './TicketLink.tsx'
import { ChooseFolder } from './WherePicker.tsx'
import { BranchPattern, SetupCommand, WorktreeList } from './WorktreeList.tsx'
import { headAtom } from './worktrees.ts'

const Row = (props: { readonly name: string; readonly about: string; readonly children: ReactNode }) => (
  <div className="flex items-baseline gap-4 border-t border-line py-3 first:border-t-0">
    <dt className="w-28 shrink-0 text-muted">{props.name}</dt>
    <dd className="min-w-0 flex-1 wrap-anywhere">
      {props.children}
      <About>{props.about}</About>
    </dd>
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
  const registry = useContext(RegistryContext)
  const isGone = head?._tag === 'Gone'
  // What could not be read meanwhile.
  useEffect(() => {
    if (!isGone) return
    return () => {
      for (const { id } of accounts) registry.refresh(modelsAtom({ projectId: project.id, accountId: id }))
      registry.refresh(projectContextAtom(project.id))
      registry.refresh(memoryAtom(project.id))
      registry.refresh(claudeNotesAtom(project.id))
    }
  }, [isGone])

  /** The model a new thread would get when the user has never picked one. */
  const modelOf = ({ id, provider }: Account) => {
    const result = catalogs.get(id)
    if (!result || AsyncResult.isInitial(result)) return 'Loading…'
    if (AsyncResult.isFailure(result)) return Cause.prettyErrors(result.cause)[0]?.message ?? 'Not available'
    const { model, shown } = resolve(result.value, UNSET, provider)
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
            savesOnLeaving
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
            <Row
              name="Directory"
              about={
                project.id === SCRATCH
                  ? 'Where chats without a project work. It is part of the app, so it can’t be changed or deleted.'
                  : 'Where the project is on this Mac. If you move it, choose its new place here. Deleting the project here leaves the folder alone.'
              }
            >
              <span className="flex items-center gap-2">
                <span className="min-w-0">{project.path}</span>
                {!isGone && <IconButton icon="folder" label="Open the folder" onClick={props.onOpenFolder} />}
              </span>
              {isGone && project.id !== SCRATCH && (
                <p className="flex gap-3 text-warn">
                  This folder is gone.
                  <ChooseFolder projectId={project.id} />
                </p>
              )}
            </Row>
            <Row
              name="Agents"
              about="Who can work here, with the default model of each. A new chat starts with the agent and model of your latest one."
            >
              <ul className="space-y-1">
                {usable(accounts, catalogs, threads.find(({ provider }) => provider === 'local')?.account)
                  .toSorted((a, b) => a.provider.localeCompare(b.provider))
                  .map((account) => (
                    <li key={account.id} className="flex items-center gap-2">
                      <span aria-hidden>
                        <ProviderIcon provider={account.provider} />
                      </span>
                      <span className="shrink-0">{accountLabel(account, accounts)}</span>
                      <span className="min-w-0 flex-1 truncate text-muted">{modelOf(account)}</span>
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
                <Row name="Instructions" about="Files that agents read at the start of every chat here.">
                  {list(context.value.instructions.map(short))}
                </Row>
                <Row
                  name="Skills"
                  about="Ways of working that agents can look up here. Start a message with / to choose one."
                >
                  {list(context.value.skills)}
                </Row>
                <Row
                  name="MCP servers"
                  about="Tools from outside: those you gave all agents in Settings → Shared context, and those in the project’s .mcp.json, unless you turned them off in Claude. Claude and Codex may have more from their own settings."
                >
                  {list(context.value.mcpServers)}
                </Row>
              </>
            )}
            {AsyncResult.isFailure(context) && (
              <Row name="Context" about="What agents are given in this project.">
                <span className="text-bad">{Cause.prettyErrors(context.cause)[0]?.message}</span>
              </Row>
            )}
            <Row
              name="Memory"
              about="What agents wrote down about this project for later chats. Claude and Codex share it, and you can change it."
            >
              <MemoryNotes projectId={project.id} />
            </Row>
          </Group>
          <Group name="What agents may do">
            <Row
              name="Commands"
              about="You add one with “Always allow” when an agent asks to run it. The bin makes agents ask again."
            >
              {project.allowed.length === 0 ? (
                <span className="text-muted">
                  With Ask first, agents ask before they run one that changes something.
                </span>
              ) : (
                <>
                  <p className="text-muted">
                    Agents run these without asking. They may still ask because of what follows: another task, an option
                    such as --reset, or a path outside the project.
                  </p>
                  <ul data-keep>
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
            <Row
              name="Never run"
              about="Agents are refused these without asking you, also with Full access. Right-click a command in a chat to add it. It goes by names: another spelling, such as -f for --force, still runs, and so does what a script, npx or uv run starts."
            >
              <NeverRules projectId={project.id} />
            </Row>
          </Group>
          <Group name="Chats">
            <Row
              name="Templates"
              about="Messages that you send often in this project. Start a message with / to choose one."
            >
              <Templates projectId={project.id} />
            </Row>
            <Row
              name="Schedules"
              about="Chats that start by themselves on the days you choose, or once. One missed by less than 12 hours starts when the app does."
            >
              <Schedules projectId={project.id} accounts={accounts} />
            </Row>
            <Row
              name="Check"
              about="Runs after every turn in which an agent changed files, and shows in the chat whether it passed. Each chat can send failures back to its agent."
            >
              <CheckCommand projectId={project.id} />
            </Row>
            {project.id !== SCRATCH && (
              <Row
                name="Tickets"
                about="Where your tickets are, with {{TICKET}} for the key. Then keys such as ABC-12 become links in what agents write, and next to chats and pull requests."
              >
                <TicketAddress projectId={project.id} />
              </Row>
            )}
            <Row
              name="Elsewhere"
              about="Conversations that you had with Claude or Codex in this folder outside the app. Bring one in to go on with it here."
            >
              <Elsewhere project={project} />
            </Row>
          </Group>
          {isRepo && (
            <Group name="Git">
              <Row
                name="Worktrees"
                about="Copies of the project for chats that work on something at the same time, each on a branch of its own."
              >
                <WorktreeList project={project} />
              </Row>
              <Row
                name="Branches"
                about="How the branch is named when you start from a ticket. {{TICKET}} is its key, {{ticket}} the key in small letters, and {{slug}} a few words of what it is about, such as fix-login."
              >
                <BranchPattern projectId={project.id} />
              </Row>
              <Row
                name="Setup"
                about="Runs once in every worktree that Hearthside makes, so that it is ready to work in. Not for code from a fork."
              >
                <SetupCommand projectId={project.id} />
              </Row>
              <Row
                name="Ports"
                about="Gives every worktree its own port numbers, in PORT and HEARTHSIDE_PORT, so that several dev servers can run at once."
              >
                <PortsSwitch projectId={project.id} />
              </Row>
            </Group>
          )}
        </div>
      </div>
    </section>
  )
}
