import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Cause } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  type Account,
  accountLabel,
  type HostedProvider,
  PROVIDER_NAMES,
  type Project,
  type ProjectContext,
  SCRATCH,
  type Thread,
  UNSET,
} from '../shared/domain.ts'
import { count } from '../shared/markdown.ts'
import { npmCiIn } from '../shared/npmCi.ts'
import { isUsedIn } from '../shared/secondOpinion.ts'
import { About } from './About.tsx'
import { Elsewhere } from './BringIn.tsx'
import { catalogsAtom, claudesMemoryAtom, memoryAtom, modelsAtom, projectContextAtom } from './backend.ts'
import { CheckCommand, useHasCheck } from './Care.tsx'
import { IconButton } from './Icon.tsx'
import { usable } from './modelLists.ts'
import { NeverRules, useHasNeverRules } from './NeverRun.tsx'
import { PortsSwitch, useHasPorts } from './Ports.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { PanelButtons } from './panels.tsx'
import { type Holds, nothingYet, withFilled } from './projectRows.ts'
import { RenameInput } from './RenameInput.tsx'
import { Schedules, useHasSchedules } from './Schedules.tsx'
import { aboutClaudes, MemoryNotes, useHasMemory } from './SharedContext.tsx'
import { resolve } from './settings.ts'
import { Templates, useHasTemplates } from './Templates.tsx'
import { TicketAddress, useHasTickets } from './TicketLink.tsx'
import { ChooseFolder } from './WherePicker.tsx'
import { BranchPattern, SetupCommand, useHasBranchPattern, useHasSetup, WorktreeList } from './WorktreeList.tsx'
import { headAtom, setupAtom } from './worktrees.ts'

/** Rows that can hold nothing, in the order of the page. */
type Optional =
  | 'Branches'
  | 'Setup'
  | 'Ports'
  | 'Templates'
  | 'Schedules'
  | 'Check'
  | 'Tickets'
  | 'Instructions'
  | 'Skills'
  | 'MCP servers'
  | 'Memory'
  | 'Commands'
  | 'Never run'
type Always = 'Directory' | 'Agents' | 'Worktrees' | 'Elsewhere' | 'Context' | 'Nothing yet'

/** What each of them holds. */
const useRows = (project: Project, isRepo: boolean, isAllowed: boolean): ReadonlyMap<Optional, Holds> => {
  const { id } = project
  const context = useAtomValue(projectContextAtom(id))
  // What is wrong with it has a row of its own.
  const given = (names: (context: ProjectContext) => ReadonlyArray<string>) =>
    AsyncResult.isSuccess(context) ? names(context.value).length > 0 : null
  const git = { branches: useHasBranchPattern(id), setup: useHasSetup(id), ports: useHasPorts(id) }
  const tickets = useHasTickets(id)
  return new Map([
    ['Branches', isRepo ? git.branches : null],
    ['Setup', isRepo ? git.setup : null],
    ['Ports', isRepo ? git.ports : null],
    ['Templates', useHasTemplates(id)],
    ['Schedules', useHasSchedules(id)],
    ['Check', useHasCheck(id)],
    ['Tickets', id === SCRATCH ? null : tickets],
    ['Instructions', given(({ instructions }) => instructions)],
    ['Skills', given(({ skills }) => skills)],
    ['MCP servers', given(({ mcpServers }) => mcpServers)],
    ['Memory', useHasMemory(id)],
    ['Commands', isAllowed],
    ['Never run', useHasNeverRules(id)],
  ])
}

const ShownContext = createContext<ReadonlySet<Optional>>(new Set())
const Row = (
  props: { readonly about: string; readonly children: ReactNode } & (
    | { readonly name: Always }
    | { readonly name: Optional; readonly optional: true }
  ),
) => {
  const shown = useContext(ShownContext)
  if ('optional' in props && !shown.has(props.name)) return null
  return (
    <div
      data-name={props.name}
      tabIndex={-1}
      className="flex items-baseline gap-4 border-t border-line py-3 first:border-t-0"
    >
      <dt className="w-28 shrink-0 text-muted">{props.name}</dt>
      <dd className="min-w-0 flex-1 wrap-anywhere">
        {props.children}
        <About>{props.about}</About>
      </dd>
    </div>
  )
}

const Group = (props: { readonly name?: string; readonly children: ReactNode }) => (
  // Only its rows know whether they are there.
  <section aria-label={props.name} className="hidden has-[dt]:block">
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
  readonly onDisallowReviewer: (provider: HostedProvider) => void
}) => {
  const { accounts, project, threads } = props
  const [renaming, setRenaming] = useState(false)
  const pencil = useRef<HTMLButtonElement>(null)
  const catalogs = useAtomValue(catalogsAtom(project.id))
  const context = useAtomValue(projectContextAtom(project.id))
  const head = useAtomValue(headAtom(project.path))
  const setup = AsyncResult.getOrElse(useAtomValue(setupAtom(project.id)), () => null)
  const claudes = AsyncResult.getOrElse(useAtomValue(claudesMemoryAtom(project.id)), () => null)
  const registry = useContext(RegistryContext)
  const isGone = head?._tag === 'Gone'
  // What could not be read meanwhile.
  useEffect(() => {
    if (!isGone) return
    return () => {
      for (const { id } of accounts) registry.refresh(modelsAtom({ projectId: project.id, accountId: id }))
      registry.refresh(projectContextAtom(project.id))
      registry.refresh(memoryAtom(project.id))
      registry.refresh(claudesMemoryAtom(project.id))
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
  /** Where the user works with that agent themselves it is never asked for, so there is nothing to take back. */
  const reviewers = (project.reviewers ?? []).filter((it) => !isUsedIn({ accounts, threads }, project.id, it))
  const isAllowed = project.allowed.length > 0 || reviewers.length > 0
  const rows = useRows(project, isRepo, isAllowed)
  /** Those that held something since the page was opened, or were asked for. None goes under somebody's hands. */
  const [before, setShown] = useState<ReadonlySet<Optional>>(new Set())
  const shown = withFilled(before, rows)
  if (shown !== before) setShown(shown)
  const empty = nothingYet(shown, rows)
  const page = useRef<HTMLDivElement>(null)
  const open = (name: Optional) => {
    flushSync(() => setShown(new Set([...shown, name])))
    const row = page.current?.querySelector<HTMLElement>(`[data-name="${name}"]`)
    const field = row?.querySelector<HTMLElement>('input, button') ?? row
    field?.focus({ preventScroll: true })
    row?.scrollIntoView({ block: 'center' })
  }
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
        <div ref={page} className="mx-auto max-w-3xl px-5 py-2">
          <ShownContext value={shown}>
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
            {isRepo && (
              <Group name="Git">
                <Row
                  name="Worktrees"
                  about="Copies of the project for chats that work on something at the same time, each on a branch of its own. Once a day the switch clears away merged ones that nothing and nobody has used for a week, and archives their chats. Branches stay."
                >
                  <WorktreeList project={project} />
                </Row>
                <Row
                  optional
                  name="Branches"
                  about="How the branch is named when you start from a ticket. {{TICKET}} is its key, {{ticket}} the key in small letters, and {{slug}} a few words of what it is about, such as fix-login."
                >
                  <BranchPattern projectId={project.id} />
                </Row>
                <Row
                  optional
                  name="Setup"
                  about={`Runs once in every worktree that Hearthside makes, so that it is ready to work in. Not for code from a fork.${
                    setup !== null && npmCiIn(setup) ? ' npm ci only fetches what changed since the last one.' : ''
                  }`}
                >
                  <SetupCommand projectId={project.id} />
                </Row>
                <Row
                  optional
                  name="Ports"
                  about="Gives every worktree its own port numbers, in PORT and HEARTHSIDE_PORT, so that several dev servers can run at once."
                >
                  <PortsSwitch projectId={project.id} />
                </Row>
              </Group>
            )}
            <Group name="Chats">
              <Row
                optional
                name="Templates"
                about="Messages that you send often in this project. Start a message with / to choose one."
              >
                <Templates projectId={project.id} />
              </Row>
              <Row
                optional
                name="Schedules"
                about="Chats that start by themselves on the days you choose, once, or when plan is left over. One missed by less than 12 hours starts when the app does."
              >
                <Schedules projectId={project.id} accounts={accounts} />
              </Row>
              <Row
                optional
                name="Check"
                about="Runs after every turn in which an agent changed files, and shows in the chat whether it passed. Each chat can send failures back to its agent."
              >
                <CheckCommand projectId={project.id} />
              </Row>
              {project.id !== SCRATCH && (
                <Row
                  optional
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
            <Group name="What agents know">
              {AsyncResult.isSuccess(context) && (
                <>
                  <Row optional name="Instructions" about="Files that agents read at the start of every chat here.">
                    {list(context.value.instructions.map(short))}
                  </Row>
                  <Row
                    optional
                    name="Skills"
                    about="Ways of working that agents can look up here. Start a message with / to choose one."
                  >
                    {list(context.value.skills)}
                  </Row>
                  <Row
                    optional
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
                optional
                name="Memory"
                about={`What agents wrote down about this project for later chats. Claude and Codex share it, and you can change it.${aboutClaudes(claudes)}`}
              >
                <MemoryNotes projectId={project.id} />
              </Row>
            </Group>
            <Group name="What agents may do">
              <Row
                optional
                name="Commands"
                about="You add one with “Always allow” when an agent asks. The bin makes agents ask again."
              >
                {!isAllowed ? (
                  <span className="text-muted">
                    With Ask first, agents ask before they run one that changes something.
                  </span>
                ) : (
                  <>
                    {project.allowed.length > 0 && (
                      <p className="text-muted">
                        Agents run these without asking. They may still ask because of what follows: another task, an
                        option such as --reset, or a path outside the project.
                      </p>
                    )}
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
                      {reviewers.map((provider) => (
                        <li key={provider} className="flex items-center gap-2">
                          <span className="min-w-0 flex-1">{PROVIDER_NAMES[provider]} may review the changes</span>
                          <IconButton
                            icon="trash"
                            label={`Ask again before ${PROVIDER_NAMES[provider]} reviews`}
                            onClick={() => props.onDisallowReviewer(provider)}
                          />
                        </li>
                      ))}
                    </ul>
                  </>
                )}
              </Row>
              <Row
                optional
                name="Never run"
                about="Agents are refused these without asking you, also with Full access. Right-click a command in a chat to add it. It goes by names: another spelling, such as -f for --force, still runs, and so does what a script, npx or uv run starts."
              >
                <NeverRules projectId={project.id} />
              </Row>
            </Group>
            {empty.length > 0 && (
              <div className="mt-5">
                <Group>
                  <Row name="Nothing yet" about="Click one to see what it is for.">
                    <span className="flex flex-wrap gap-x-4">
                      {empty.map((name) => (
                        <button
                          key={name}
                          type="button"
                          className="rounded text-muted hover:text-text"
                          onClick={() => open(name)}
                        >
                          {name}
                        </button>
                      ))}
                    </span>
                  </Row>
                </Group>
              </div>
            )}
          </ShownContext>
        </div>
      </div>
    </section>
  )
}
