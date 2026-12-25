import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type KeyboardEvent, useState } from 'react'
import {
  type Account,
  AccountId,
  accountLabel,
  type Permission,
  type Project,
  type ProjectId,
  type Settings,
  type Thread,
  type ThreadId,
  UNSET,
} from '../shared/domain.ts'
import { KNOWN, namesIn } from '../shared/placeholders.ts'
import type { Template } from '../shared/rpc/start.ts'
import { BRANCH_PATTERN, branchFor, type Ticket, ticketFrom } from '../shared/ticket.ts'
import { PermissionSelect } from './AgentPicker.tsx'
import { catalogsAtom } from './backend.ts'
import { useCall } from './call.ts'
import { isFinishKey } from './finishKey.ts'
import { ModelMenu } from './ModelMenu.tsx'
import { modelLists } from './modelLists.ts'
import { PlainSelect } from './PlainSelect.tsx'
import { aboutPlanning } from './permissions.ts'
import { Switch } from './Switch.tsx'
import { lastSelection } from './selection.ts'
import { resolve, withModel } from './settings.ts'
import { branchPatternAtom, templatesAtom } from './startAtoms.ts'
import { suggestAddressAtom } from './TicketLink.tsx'
import { messageFor, titleFor } from './tickets.ts'
import { draftsAtom, saved } from './ui.ts'
import { useModal } from './useModal.ts'
import { headAtom } from './worktrees.ts'

/** Kept when the window for it is closed halfway. */
const linesAtom = Atom.make('').pipe(Atom.keepAlive)
/** Kept too: the chats are still being made then. */
const busyAtom = Atom.make(false).pipe(Atom.keepAlive)
const NO_PROBLEMS: ReadonlyArray<string> = []
const problemsAtom = Atom.make(NO_PROBLEMS).pipe(Atom.keepAlive)
/** The one used last. */
const templateAtom = saved<Template['id'] | null>('ticket-template', null)

const ticketsIn = (text: string) =>
  [
    ...new Set(
      text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ].map((line) => ({ line, ticket: ticketFrom(line) }))

/** Makes a chat for each ticket, with a worktree and a first message of its own. */
export const StartTickets = (props: {
  readonly projects: ReadonlyArray<Project>
  readonly project: Project
  readonly accounts: ReadonlyArray<Account>
  /** Newest first. */
  readonly threads: ReadonlyArray<Thread>
  readonly onOpen: (id: ThreadId) => void
  readonly onClose: () => void
}) => {
  const { accounts, projects, threads } = props
  const { close, dialog } = useModal(props.onClose)
  const call = useCall()
  const setDraft = useAtomSet(draftsAtom)
  const suggestAddress = useAtomSet(suggestAddressAtom)
  const [lines, setLines] = useAtom(linesAtom)
  const [projectId, setProjectId] = useState<ProjectId>(props.project.id)
  const [chosen, setChosen] = useState<{ readonly account: Account; readonly settings: Settings } | null>(null)
  /** Null until it is chosen here: full access never comes from another chat. */
  const [allowed, setAllowed] = useState<Permission | null>(null)
  const [planning, setPlanning] = useState(false)
  const [templateId, setTemplateId] = useAtom(templateAtom)
  const [busy, setBusy] = useAtom(busyAtom)
  const [problems, setProblems] = useAtom(problemsAtom)

  const project = projects.find(({ id }) => id === projectId) ?? props.project
  const inGit = useAtomValue(headAtom(project.path))?._tag !== 'NoRepo'
  const pattern = AsyncResult.getOrElse(useAtomValue(branchPatternAtom(project.id)), () => null) ?? BRANCH_PATTERN
  const catalogs = useAtomValue(catalogsAtom(project.id))
  const templates = useAtomValue(templatesAtom).filter((it) => it.projectId === null || it.projectId === project.id)
  const template = templates.find(({ id }) => id === templateId)?.text ?? null
  const hasBlanks = namesIn(template ?? '').some((name) => !KNOWN.some((known) => known === name))

  // As the newest chat has it, here or else anywhere.
  const latest = [...threads.filter((thread) => thread.projectId === project.id), ...threads]
    .map(({ account: id, permission, settings }) => ({
      ...{ permission, settings },
      account: accounts.find((it) => it.id === id),
    }))
    .find(({ account }) => account !== undefined)
  const account = chosen?.account ?? latest?.account ?? accounts.find(({ id }) => id === AccountId.make('claude'))
  const settings = chosen?.settings ?? { ...(latest?.settings ?? UNSET), speed: null, ultracode: null }
  const permission = allowed ?? (latest && latest.permission !== 'full' ? latest.permission : 'ask')
  const provider = account?.provider ?? 'claude'
  const catalog = account && catalogs.get(account.id)
  const now =
    account && catalog && AsyncResult.isSuccess(catalog) ? resolve(catalog.value, settings, account.provider) : null

  const tickets = ticketsIn(lines)
  const branchOf = (ticket: Ticket) => (inGit ? branchFor(pattern, ticket) : '')

  const start = async (send: boolean) => {
    if (busy || !account || tickets.length === 0 || (send && hasBlanks)) return
    setBusy(true)
    suggestAddress({ projectId: project.id, lines: tickets.map(({ line }) => line) })
    const made: Array<ThreadId> = []
    const failed: Array<{ readonly line: string; readonly why: string }> = []
    await call((client) =>
      Effect.gen(function* () {
        const clipboard = namesIn(template ?? '').includes('clipboard')
          ? yield* Effect.promise(() => window.bridge.readClipboard())
          : ''
        const issues = yield* Effect.forEach(
          tickets,
          ({ ticket: { issue: url } }) =>
            url === null ? Effect.succeed(null) : client('ReadIssue', { projectId: project.id, url }),
          { concurrency: 4 },
        )
        for (const [index, { line, ticket: written }] of tickets.entries()) {
          const issue = issues[index] ?? null
          const ticket = { ...written, words: written.words || (issue?.title ?? '') }
          const branch = branchOf(ticket)
          const text = messageFor(ticket, issue, template, { branch, clipboard, selection: lastSelection() })
          yield* client('StartThread', {
            projectId: project.id,
            accountId: account.id,
            ...{ settings, permission, planning },
            title: titleFor(ticket),
            branch,
            text: send ? text : null,
          }).pipe(
            Effect.match({
              onSuccess: (id) => {
                made.push(id)
                if (!send) setDraft({ id, message: { text, images: [] } })
              },
              onFailure: ({ message }) => failed.push({ line, why: message }),
            }),
          )
        }
      }),
    )
    setBusy(false)
    // Only what is left to do.
    const left = tickets.slice(made.length + failed.length)
    setLines([...failed, ...left].map(({ line }) => line).join('\n'))
    setProblems(failed.map(({ line, why }) => (tickets.length === 1 ? why : `${line}: ${why}`)))
    const [first] = made
    // Closed meanwhile, the user has moved on.
    if (failed.length + left.length > 0 || !close()) return
    if (first) props.onOpen(first)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isFinishKey(event) || event.repeat) return
    event.preventDefault()
    void start(true)
  }
  const many = tickets.length > 1
  const BUTTON = 'rounded-lg px-4 py-1.5 disabled:opacity-40'
  return (
    <dialog
      {...dialog}
      aria-label="Start from a ticket"
      className="mx-auto mt-[12vh] w-[min(40rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
      // A click beside it.
      onPointerDown={(event) => event.target === event.currentTarget && close()}
    >
      <form
        className="space-y-3 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          void start(true)
        }}
      >
        <textarea
          autoFocus
          aria-label="Tickets"
          placeholder="Ticket key, issue address or a few words. One per line."
          spellCheck={false}
          readOnly={busy}
          className="field-sizing-content max-h-[30vh] min-h-16 w-full resize-none rounded border border-line bg-bg px-3 py-2"
          value={lines}
          onChange={({ target }) => setLines(target.value)}
          onKeyDown={onKeyDown}
        />
        {inGit && tickets.length > 0 && (
          <ul aria-label="Branches" className="max-h-24 overflow-y-auto font-mono text-xs text-muted">
            {tickets.map(({ line, ticket }) => (
              <li key={line} className="truncate">
                {branchOf(ticket)}
                {ticket.issue !== null && ticket.words === '' && '-…'}
              </li>
            ))}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
          <PlainSelect
            aria-label="Project"
            disabled={busy}
            value={project.id}
            onChange={({ target }) =>
              setProjectId(projects.find(({ id }) => id === target.value)?.id ?? props.project.id)
            }
          >
            {projects.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </PlainSelect>
          <PlainSelect
            aria-label="Template"
            disabled={busy}
            value={template === null ? '' : (templateId ?? '')}
            onChange={({ target }) => setTemplateId(templates.find(({ id }) => id === target.value)?.id ?? null)}
          >
            <option value="">No template</option>
            {templates.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </PlainSelect>
          {account && (
            <ModelMenu
              provider={account.provider}
              account={account.id}
              current={now?.shown.model ?? settings.model}
              label={now?.model?.name ?? settings.model ?? accountLabel(account, accounts)}
              disabled={busy}
              lists={modelLists(accounts, catalogs, account.id)}
              onPick={(next, model) => {
                const base = next.id === account.id ? (now?.shown ?? settings) : UNSET
                setChosen({ account: next, settings: withModel(base, model) })
              }}
            />
          )}
          <Switch
            label="Plan first"
            title={aboutPlanning(provider, permission)}
            checked={planning}
            disabled={busy}
            onChange={setPlanning}
          />
          <PermissionSelect provider={provider} permission={permission} disabled={busy} onChange={setAllowed} />
        </div>
        {problems.length > 0 && (
          <div role="alert" className="text-xs text-bad">
            {problems.map((problem) => (
              <p key={problem}>{problem}</p>
            ))}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button
            type="button"
            disabled={busy || tickets.length === 0}
            className={`${BUTTON} border border-line hover:bg-line/60`}
            title="Without sending the first message"
            onClick={() => void start(false)}
          >
            {many ? `Make ${tickets.length} chats` : 'Make chat'}
          </button>
          <button
            type="submit"
            disabled={busy || tickets.length === 0 || hasBlanks}
            className={`${BUTTON} bg-accent text-bg`}
            title={hasBlanks ? 'The template has blanks to fill in first' : 'Send the first message (⌘⏎)'}
          >
            {busy ? 'Starting…' : many ? `Start ${tickets.length}` : 'Start'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
