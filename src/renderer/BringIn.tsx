import { RegistryContext, useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext, useState } from 'react'
import { type Account, type AccountId, accountLabel, type Project, type ProjectId } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import type { Conversation } from '../shared/rpc/bringIn.ts'
import { age, dateOf } from './ages.ts'
import { askToOpen } from './areas.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { messageOf, useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { best } from './fuzzy.ts'
import { Palette } from './Palette.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'
import { openedAtom, openedProjectAtom, revealChatAtom, targetAtom } from './ui.ts'

/** How many the project page shows. */
const FEW = 5
const LINK = 'rounded text-muted hover:text-text disabled:opacity-50 disabled:hover:text-muted'

export interface Kept extends Conversation {
  readonly account: Account
}

const conversationsAtom = Atom.family((of: { readonly projectId: ProjectId; readonly accountId: AccountId }) =>
  Backend.query('ListConversations', of),
)
/** What the agents have from elsewhere for a project. They are only asked while something shows it. */
const keptAtom = Atom.family((projectId: ProjectId) =>
  Atom.make((get) => {
    const workspace = get(workspaceAtom)
    const accounts = AsyncResult.isSuccess(workspace) ? workspace.value.accounts : []
    const hosted = accounts.filter(({ provider }) => provider !== 'local')
    const answers = hosted.map((account) => {
      const result = get(conversationsAtom({ projectId, accountId: account.id }))
      return { account, result }
    })
    return {
      accounts,
      isLoading: answers.some(({ result }) => AsyncResult.isInitial(result)),
      problems: answers.flatMap(({ account, result }) =>
        AsyncResult.isFailure(result) ? [`${accountLabel(account, accounts)}: ${messageOf(result.cause)}`] : [],
      ),
      conversations: answers
        .flatMap(
          ({ account, result }): ReadonlyArray<Kept> =>
            AsyncResult.isSuccess(result) ? result.value.map((one) => ({ ...one, account })) : [],
        )
        .toSorted((a, b) => b.at - a.at),
    }
  }),
)

type State =
  | { readonly _tag: 'Closed' }
  | { readonly _tag: 'Choosing'; readonly project: Project }
  | { readonly _tag: 'Bringing'; readonly title: string }
const CLOSED: State = { _tag: 'Closed' }
const stateAtom = Atom.make<State>(CLOSED).pipe(Atom.keepAlive)

/** The folder it was in, and whose it is when that isn't clear from the icon. */
export const detailOf = ({ account, cwd, removed }: Kept, project: Project, accounts: ReadonlyArray<Account>) => {
  const label = accountLabel(account, accounts)
  const folder = cwd.split('/').at(-1)
  return [
    folder !== project.path.split('/').at(-1) && folder,
    removed && 'removed',
    label.includes('·') && account.name,
  ]
    .filter(Boolean)
    .join(' · ')
}

/** Why one that is here already is offered again. Not in the detail, for which a long title leaves no room. */
export const asideOf = ({ wentOn }: Kept, when: string) => (wentOn ? `went on since · ${when}` : when)

/** What it was found by: all that was typed, and the words of that which were said there. */
interface Sought {
  readonly query: string
  readonly words: ReadonlyArray<string>
}
export const useBringIn = () => {
  const call = useCall()
  const registry = useContext(RegistryContext)
  const setState = useAtomSet(stateAtom)
  return async (projectId: ProjectId, { account, at, id, title }: Kept, sought?: Sought) => {
    setState({ _tag: 'Bringing', title })
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    await call((client) =>
      client('BringIn', { projectId, accountId: account.id, id, at, words: sought?.words ?? [] }).pipe(
        Effect.tap(({ itemId, thread: { id: threadId } }) =>
          // Or nothing would say that it is there.
          mayOpen()
            ? Effect.sync(() => {
                registry.set(targetAtom, itemId && sought ? { threadId, itemId, query: sought.query } : null)
                registry.set(openedAtom, threadId)
                registry.set(revealChatAtom, undefined)
              })
            : client('MarkUnread', { threadId }),
        ),
      ),
    )
    // It is kept for a moment, and would still offer this one.
    registry.refresh(conversationsAtom({ projectId, accountId: account.id }))
    setState(CLOSED)
  }
}

/** Brings in several, one after the other. None opens, and one that fails holds none of the others back. */
const useBringInAll = () => {
  const call = useCall()
  const registry = useContext(RegistryContext)
  const setState = useAtomSet(stateAtom)
  return async (projectId: ProjectId, all: ReadonlyArray<Kept>) => {
    await call((client) =>
      Effect.forEach(all, ({ account, at, id, title }) =>
        Effect.suspend(() => {
          setState({ _tag: 'Bringing', title })
          return client('BringIn', { projectId, accountId: account.id, id, at, words: [] })
        }).pipe(
          Effect.flatMap(({ thread }) => client('MarkUnread', { threadId: thread.id })),
          Effect.as(''),
          Effect.catch(({ message }) => Effect.succeed(`“${title}”: ${message}`)),
        ),
      ).pipe(
        Effect.map((problems) => problems.filter((problem) => problem !== '').join(' ')),
        Effect.flatMap((problems) =>
          problems === '' ? Effect.void : Effect.fail(new Rejected({ message: `Not brought in: ${problems}` })),
        ),
      ),
    )
    for (const accountId of new Set(all.map(({ account }) => account.id)))
      registry.refresh(conversationsAtom({ projectId, accountId }))
    setState(CLOSED)
  }
}

const NONE: ReadonlySet<string> = new Set()
const keyOf = ({ account, id }: Kept) => `${account.id}/${id}`
const Chooser = (props: {
  readonly project: Project
  readonly onChoose: (conversations: ReadonlyArray<Kept>) => void
  readonly onClose: () => void
}) => {
  const { project } = props
  const { accounts, conversations, isLoading, problems } = useAtomValue(keptAtom(project.id))
  const [ids, setIds] = useState(NONE)
  const ticked = conversations.filter((one) => ids.has(keyOf(one)))
  return (
    <Palette
      label="Bring in a conversation"
      placeholder={`Find a conversation about ${project.name}`}
      choicesFor={(query) =>
        best(conversations, query, ({ title }) => title, 50).map((one) => ({
          id: keyOf(one),
          title: one.title,
          detail: detailOf(one, project, accounts),
          icon: <ProviderIcon provider={one.account.provider} />,
          aside: asideOf(one, age(one.at)),
          run: () => props.onChoose([one]),
        }))
      }
      ticks={{
        ids,
        onTick: (id) => setIds((ids) => ids.symmetricDifference(new Set([id]))),
        label: `Bring in ${ticked.length}`,
        run: () => props.onChoose(ticked),
      }}
      note={isLoading ? 'Asking the agents…' : problems.length > 0 ? problems.join(' ') : null}
      onClose={props.onClose}
    />
  )
}

/** Goes on here with a conversation from a terminal or an agent's own app. */
export const BringIn = (props: { readonly onOpen: () => void }) => {
  const project = useAtomValue(openedProjectAtom)
  const [state, setState] = useAtom(stateAtom)
  const bringIn = useBringIn()
  const bringInAll = useBringInAll()
  useAppCommands(
    project
      ? [
          {
            id: 'bring-in' as const,
            run: () => setState((now) => (now._tag === 'Bringing' ? now : { _tag: 'Choosing', project })),
          },
        ]
      : [],
  )
  if (state._tag === 'Closed') return null
  if (state._tag === 'Bringing')
    return (
      <p
        role="status"
        className="fixed bottom-4 left-1/2 max-w-[min(30rem,90vw)] -translate-x-1/2 truncate rounded-lg border border-line bg-panel px-3 py-1.5 shadow-2xl"
      >
        Bringing in “{state.title}”…
      </p>
    )
  return (
    <Chooser
      project={state.project}
      onChoose={(chosen) => {
        const [one, ...others] = chosen
        if (others.length > 0) return void bringInAll(state.project.id, chosen)
        if (!one) return
        props.onOpen()
        void bringIn(state.project.id, one)
      }}
      onClose={() => setState((now) => (now._tag === 'Choosing' ? CLOSED : now))}
    />
  )
}

const Conversations = ({ project }: { readonly project: Project }) => {
  const { accounts, conversations, isLoading, problems } = useAtomValue(keptAtom(project.id))
  const [state, setState] = useAtom(stateAtom)
  const bringIn = useBringIn()
  return (
    <>
      <ul>
        {conversations.slice(0, FEW).map((one) => (
          <li key={keyOf(one)}>
            <button
              type="button"
              disabled={state._tag === 'Bringing'}
              title={`Bring in “${one.title}”`}
              className="-mx-2 flex w-[calc(100%+1rem)] items-center gap-2 rounded px-2 py-0.5 text-left hover:bg-panel disabled:opacity-50"
              onClick={() => void bringIn(project.id, one)}
            >
              <ProviderIcon provider={one.account.provider} />
              <span className="truncate">{one.title}</span>
              <span className="min-w-0 flex-1 truncate text-muted">{detailOf(one, project, accounts)}</span>
              <time dateTime={new Date(one.at).toISOString()} title={dateOf(one.at)} className="shrink-0 text-muted">
                {asideOf(one, age(one.at))}
              </time>
            </button>
          </li>
        ))}
      </ul>
      {problems.map((problem) => (
        <p key={problem} className="text-muted">
          {problem}
        </p>
      ))}
      {isLoading ? (
        <p className="text-muted">Asking the agents…</p>
      ) : conversations.length > FEW ? (
        <button type="button" className={LINK} onClick={() => setState({ _tag: 'Choosing', project })}>
          Show more
        </button>
      ) : (
        conversations.length + problems.length === 0 && <span className="text-muted">None</span>
      )}
    </>
  )
}

/** For the page of a project. Asks nothing until it is opened: that can start an agent. */
export const Elsewhere = ({ project }: { readonly project: Project }) => {
  const [open, setOpen] = useState(false)
  return open ? (
    <Conversations project={project} />
  ) : (
    <button
      type="button"
      className="rounded border border-line px-2 py-0.5 hover:bg-panel"
      onClick={() => setOpen(true)}
    >
      Show conversations
    </button>
  )
}
