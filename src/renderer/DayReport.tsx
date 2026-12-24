import { useAtomValue } from '@effect/atom-react'
import { Option } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type ReactNode, useEffect, useState } from 'react'
import type { ProjectId, ThreadId } from '../shared/domain.ts'
import { addDays, byTicket, lastWorkingDay, spanOf, type TicketWork, toStandUp, withoutKey } from '../shared/report.ts'
import type { ProjectWork, Span, WorkedOn } from '../shared/rpc/report.ts'
import { ticketUrl } from '../shared/ticket.ts'
import { newTokens, tokens, worth } from './amounts.ts'
import { Backend, workspaceAtom } from './backend.ts'
import { CopyButton } from './CopyButton.tsx'
import { useAppCommands } from './commands.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { TicketLink, ticketAddressesAtom } from './TicketLink.tsx'
import { useModal } from './useModal.ts'

const spanIn = (key: string): Span => {
  const [from = 0, to = 0] = key.split(' ').map(Number)
  return { from, to }
}
// By text, as equal days must share an atom.
const workAtom = Atom.family((key: string) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadWork', spanIn(key)))),
)
const workedOnAtom = Atom.family((key: string) =>
  Backend.runtime.atom(Backend.use((client) => client('ReadWorkedOn', spanIn(key)))),
)

const dates = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'long' })
const weekdays = new Intl.DateTimeFormat('en-GB', { weekday: 'long' })
const NO_WORK: ReadonlyArray<ProjectWork> = []
const NOTHING_FOUND: ReadonlyArray<WorkedOn> = []

const Line = ({
  children,
  icon,
  name,
}: {
  readonly icon: IconName
  readonly name: string
  readonly children: ReactNode
}) => (
  <li className="flex items-baseline gap-2">
    <Icon name={icon} className="translate-y-0.5 text-muted" />
    <span className="sr-only">{name}</span>
    <span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
  </li>
)

const Ticket = (props: {
  readonly projectId: ProjectId
  readonly work: TicketWork
  readonly onOpen: (id: ThreadId) => void
}) => {
  const { chats, commits, pullRequests, ticket } = props.work
  const isLinked = useAtomValue(ticketAddressesAtom)[props.projectId] !== undefined
  return (
    <li className="space-y-0.5">
      {ticket !== null && (
        <h4 className="text-xs">
          {isLinked ? (
            <TicketLink projectId={props.projectId} texts={[ticket]} />
          ) : (
            <span className="text-muted">{ticket}</span>
          )}
        </h4>
      )}
      <ul className="space-y-0.5">
        {commits.map(({ commit, subject }) => (
          <Line key={commit} icon="commit" name="Commit">
            {withoutKey(subject, ticket)}
          </Line>
        ))}
        {pullRequests.map(({ number, title, url, what }) => (
          <Line key={number} icon="pullRequest" name="Pull request">
            <a href={url} target="_blank" rel="noreferrer" className="hover:underline">
              {withoutKey(title, ticket)} <span className="text-muted">#{number}</span>
            </a>{' '}
            <span className="text-muted">{what.join(', ')}</span>
          </Line>
        ))}
        {chats.map(({ threadId, title }) => (
          <Line key={threadId} icon="chat" name="Chat">
            <button type="button" className="text-left hover:underline" onClick={() => props.onOpen(threadId)}>
              {withoutKey(title, ticket)}
            </button>
          </Line>
        ))}
      </ul>
    </li>
  )
}

const Sheet = (props: { readonly onOpen: (id: ThreadId) => void; readonly onClose: () => void }) => {
  const { close, dialog } = useModal(props.onClose)
  const [today] = useState(() => addDays(new Date(), 0))
  const [day, setDay] = useState(today)
  /** Whether it begins with the working day before. */
  const [longer, setLonger] = useState(false)
  const before = lastWorkingDay(day)
  const { from, to } = spanOf(day, longer ? before : day)
  const local = useAtomValue(workAtom(`${from} ${to}`))
  const gitHub = useAtomValue(workedOnAtom(`${from} ${to}`))
  const workspace = useAtomValue(workspaceAtom)
  const addresses = useAtomValue(ticketAddressesAtom)

  const work = Option.getOrNull(AsyncResult.value(local))
  const workedOn = Option.getOrNull(AsyncResult.value(gitHub))
  const all = work?.projects ?? NO_WORK
  const found = workedOn?.found ?? NOTHING_FOUND
  const known = AsyncResult.isSuccess(workspace) ? workspace.value.projects : []
  const projects = known.flatMap(({ id, name }) => {
    const own = all.find(({ projectId }) => projectId === id)
    const pullRequests = found.filter(({ projectId }) => projectId === id)
    if (!own && pullRequests.length === 0) return []
    return [{ id, name, used: own?.tokens ?? null, tickets: byTicket(own ?? { commits: [], chats: [] }, pullRequests) }]
  })
  const isToday = day.getTime() === today.getTime()
  const name = isToday ? 'Today' : day.getTime() === addDays(today, -1).getTime() ? 'Yesterday' : dates.format(day)
  const title = longer ? `${dates.format(before)} – ${dates.format(day)}` : dates.format(day)
  const markdown = toStandUp(
    title,
    projects
      .filter(({ tickets }) => tickets.length > 0)
      .map(({ id, ...project }) => ({ ...project, urlOf: (ticket) => ticketUrl(addresses[id] ?? '', ticket) })),
  )
  const go = (days: number) => (days < 0 || !isToday) && setDay(addDays(day, days))
  useEffect(() => {
    const onKeyDown = ({ altKey, ctrlKey, key, metaKey }: KeyboardEvent) => {
      if (altKey || ctrlKey || metaKey) return
      if (key === 'ArrowLeft') go(-1)
      if (key === 'ArrowRight') go(1)
    }
    // Not on the dialog: nothing in it has the focus once the button for the day after is off.
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [day])
  const problems = [
    ...(work?.problems ?? []),
    ...(workedOn?.problems ?? []),
    ...(AsyncResult.isFailure(local) || AsyncResult.isFailure(gitHub) ? ['Not everything could be read.'] : []),
  ]
  return (
    <dialog
      {...dialog}
      aria-label="What I did"
      className="mx-auto mt-[12vh] w-[min(40rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <div className="flex max-h-[76vh] flex-col">
        <header className="flex shrink-0 items-center gap-1 border-b border-line py-2 pr-2 pl-4">
          <h2 className="flex-1 font-semibold">What I did</h2>
          <button
            type="button"
            aria-pressed={longer}
            className="mr-1 rounded px-2 py-0.5 text-xs text-muted hover:text-text aria-pressed:bg-line aria-pressed:text-text"
            onClick={() => setLonger(!longer)}
          >
            Since {weekdays.format(before)}
          </button>
          <IconButton icon="arrowLeft" label="The day before" onClick={() => go(-1)} />
          <span className="min-w-24 text-center text-xs" title={title} aria-live="polite">
            {name}
          </span>
          <IconButton icon="arrowRight" label="The day after" disabled={isToday} onClick={() => go(1)} />
          <CopyButton label="Copy" text={markdown} />
        </header>
        <div className="min-h-32 space-y-5 overflow-y-auto px-4 py-3">
          {projects.map(({ id, name, tickets, used }) => (
            <section key={id} aria-label={name} className="space-y-2">
              <div className="flex items-baseline gap-2">
                <h3 className="min-w-0 flex-1 truncate font-semibold">{name}</h3>
                {used && (
                  <span className="shrink-0 text-xs text-muted">
                    {tokens(newTokens(used))} tokens{used.cost !== null && `, ${worth(used.cost)}`}
                  </span>
                )}
              </div>
              <ul className="space-y-2">
                {tickets.map((work) => (
                  <Ticket
                    key={work.ticket}
                    projectId={id}
                    work={work}
                    onOpen={(threadId) => {
                      close()
                      props.onOpen(threadId)
                    }}
                  />
                ))}
              </ul>
            </section>
          ))}
          {projects.length === 0 && work !== null && workedOn !== null && <p className="text-muted">Nothing.</p>}
          {(AsyncResult.isInitial(local) || AsyncResult.isInitial(gitHub)) && (
            <p role="status" className="text-xs text-muted">
              {AsyncResult.isInitial(local) ? 'Looking…' : 'Asking GitHub…'}
            </p>
          )}
          {problems.map((problem) => (
            <p key={problem} className="text-xs text-muted">
              {problem}
            </p>
          ))}
        </div>
      </div>
    </dialog>
  )
}

/** What the user did on a day, for a stand-up or a time sheet. */
export const DayReport = (props: { readonly onOpen: (id: ThreadId) => void }) => {
  const [open, setOpen] = useState(false)
  useAppCommands([{ id: 'day-report', title: 'What I did', run: () => setOpen(true) }])
  return open && <Sheet onOpen={props.onOpen} onClose={() => setOpen(false)} />
}
