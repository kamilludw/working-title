import { useAtom, useAtomValue } from '@effect/atom-react'
import { Effect, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import { lastBranch } from '../shared/rpc/worktrees.ts'
import { ticketAddressFrom, ticketIn, ticketUrl } from '../shared/ticket.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import { useAppCommands } from './commands.ts'
import { folderAtom } from './files/state.ts'
import { holds } from './projectRows.ts'
import { openedThreadAtom, placeAtom, placeOf, saved } from './ui.ts'
import { SavedInput } from './WorktreeList.tsx'
import { headAtom } from './worktrees.ts'

const watchedAtom = Backend.runtime
  .atom(Stream.unwrap(Backend.use((client) => Effect.succeed(client('WatchTicketAddresses', undefined)))))
  .pipe(Atom.keepAlive)
const NONE: Readonly<Record<string, string>> = {}
/** By project, where its tickets are. */
export const ticketAddressesAtom = Atom.make((get) => AsyncResult.getOrElse(get(watchedAtom), () => NONE))
/** Where the tickets of the project are that is open. */
export const useTicketAddress = (): string | undefined =>
  useAtomValue(ticketAddressesAtom)[useAtomValue(placeAtom)?.projectId ?? '']
/** The address that the ones used in a project have in common, for the user to take. */
const suggestedAtom = Atom.family((projectId: ProjectId) => saved<string | null>(`ticket-address-${projectId}`, null))
export const suggestAddressAtom = Atom.writable(
  () => null,
  (context, { lines, projectId }: { readonly projectId: ProjectId; readonly lines: ReadonlyArray<string> }) => {
    const address = lines.map(ticketAddressFrom).find((found) => found !== null)
    if (address) context.set(suggestedAtom(projectId), address)
  },
)

/** The ticket a chat is for, by its branch or else its title. Null as well when nobody knows where tickets are. */
const ticketAtom = Atom.family((threadId: ThreadId | null) =>
  Atom.make((get) => {
    const workspace = get(workspaceAtom)
    const thread = AsyncResult.isSuccess(workspace) && workspace.value.threads.find(({ id }) => id === threadId)
    if (!thread) return null
    const address = get(ticketAddressesAtom)[thread.projectId]
    if (address === undefined) return null
    const head = get(headAtom(get(folderAtom(placeOf(thread.projectId, thread.id)))))
    const branch = lastBranch(head, thread.worktree?.branch)
    const key = (branch === null ? null : ticketIn(branch)) ?? ticketIn(thread.title)
    const url = key === null ? null : ticketUrl(address, key)
    return key === null || url === null ? null : { key, url }
  }),
)

const Chip = (props: { readonly url: string; readonly ticket: string; readonly tabIndex?: number | undefined }) => (
  <a
    href={props.url}
    target="_blank"
    rel="noreferrer"
    title="Open the ticket"
    tabIndex={props.tabIndex}
    className="shrink-0 rounded-full border border-line px-2 text-xs leading-4.5 whitespace-nowrap text-muted hover:text-text"
  >
    {props.ticket}
  </a>
)

/** The key of the first text that has one, as a link to the ticket. Nothing when the project has no address for them. */
export const TicketLink = (props: {
  readonly projectId: ProjectId
  readonly texts: ReadonlyArray<string | null>
  readonly tabIndex?: number
}) => {
  const address = useAtomValue(ticketAddressesAtom)[props.projectId]
  const key = props.texts.map((text) => text && ticketIn(text)).find(Boolean)
  const url = address && key ? ticketUrl(address, key) : null
  return key && url && <Chip url={url} ticket={key} tabIndex={props.tabIndex} />
}

export const ThreadTicket = ({ threadId }: { readonly threadId: ThreadId }) => {
  const ticket = useAtomValue(ticketAtom(threadId))
  return ticket && <Chip url={ticket.url} ticket={ticket.key} />
}

/** For ⌘K, while the opened chat has a ticket. */
export const TicketCommands = () => {
  const ticket = useAtomValue(ticketAtom(useAtomValue(openedThreadAtom)?.id ?? null))
  useAppCommands(
    ticket === null
      ? []
      : [
          { id: 'open-ticket', run: () => void window.open(ticket.url) },
          { id: 'copy-ticket', run: () => void window.bridge.copy(ticket.key) },
        ],
  )
  return null
}

/** Also an address to take. */
export const useHasTickets = (projectId: ProjectId) => {
  const suggested = useAtomValue(suggestedAtom(projectId))
  return holds(useAtomValue(watchedAtom), (addresses) => addresses[projectId] !== undefined || suggested !== null)
}
/** Where the tickets of a project are. */
export const TicketAddress = ({ projectId }: { readonly projectId: ProjectId }) => {
  const address = useAtomValue(ticketAddressesAtom)[projectId]
  const [suggested, setSuggested] = useAtom(suggestedAtom(projectId))
  const call = useCall()
  const save = (typed: string) => call((client) => client('SetTicketAddress', { projectId, address: typed }))
  return (
    <>
      <SavedInput
        label="Ticket address"
        placeholder="https://example.atlassian.net/browse/{{TICKET}}"
        value={address ?? ''}
        onSave={async (typed) => {
          // An address was emptied on purpose. Without one, only a refused text was taken back.
          if ((await save(typed)) && typed.trim() === '' && address !== undefined) setSuggested(null)
        }}
      />
      {address === undefined && suggested !== null && (
        <button
          type="button"
          className="mt-1 rounded text-left text-xs text-accent hover:underline"
          onClick={() => void save(suggested)}
        >
          Use {suggested}
        </button>
      )}
    </>
  )
}
