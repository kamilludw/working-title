import { RegistryContext, useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect, Result } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { type KeyboardEvent, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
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
import type { TicketPlace } from '../shared/rpc/worktrees.ts'
import { BRANCH_PATTERN, branchFor, type Ticket, ticketFrom, ticketIn } from '../shared/ticket.ts'
import { PermissionSelect } from './AgentPicker.tsx'
import { type Call, catalogsAtom, refreshModels } from './backend.ts'
import { errorAtom, useCall } from './call.ts'
import { withKeys } from './commands.ts'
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
interface Choices {
  /** Null for the one that is open. */
  readonly projectId: ProjectId | null
  readonly agent: { readonly account: Account; readonly settings: Settings } | null
  /** Null until it is chosen here: full access never comes from another chat. */
  readonly allowed: Permission | null
  readonly planning: boolean
  /** The lines that get a branch of their own all the same. */
  readonly apart: ReadonlySet<string>
}
const NO_CHOICES: Choices = { projectId: null, agent: null, allowed: null, planning: false, apart: new Set() }
/** What was chosen for the lines, kept as long as they are. */
const choicesAtom = Atom.make(NO_CHOICES).pipe(Atom.keepAlive)
/** The one used last. */
const templateAtom = saved<Template['id'] | null>('ticket-template', null)

/** Where work on a ticket has begun, by project and key. Null for nowhere. */
type Places = ReadonlyMap<string, TicketPlace | null>

const ticketsIn = (text: string) =>
  [
    ...new Set(
      text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ].map((line) => ({ line, ticket: ticketFrom(line) }))

/** The branch that a line gets: the one that its ticket has, or `own`, a new one. */
const TicketBranch = (props: {
  readonly place: TicketPlace | null
  /** The project's folder. */
  readonly main: string
  readonly own: string
  readonly isApart: boolean
  /** One that works there. */
  readonly chat: Thread | undefined
  readonly disabled: boolean
  readonly onApart: () => void
  readonly onOpen: (id: ThreadId) => void
}) => {
  const { chat, isApart, main, own, place } = props
  if (!place) return <span className="truncate">{own}</span>
  const kind = place.path === null ? 'branch' : place.path === main ? 'project folder' : 'worktree'
  return (
    <>
      {isApart || !chat ? (
        <span className="truncate">{isApart ? own : place.branch}</span>
      ) : (
        <button
          type="button"
          disabled={props.disabled}
          className="truncate rounded text-accent hover:underline"
          title={`Open “${chat.title}”, which works there`}
          onClick={() => props.onOpen(chat.id)}
        >
          {place.branch}
        </button>
      )}
      {!isApart && <span className="shrink-0">· {kind}</span>}
      {place.branch !== own && (
        <button
          type="button"
          disabled={props.disabled}
          aria-pressed={isApart}
          className="shrink-0 rounded hover:text-text aria-pressed:text-text"
          onClick={props.onApart}
        >
          New branch
        </button>
      )}
    </>
  )
}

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
  const setError = useAtomSet(errorAtom)
  const setDraft = useAtomSet(draftsAtom)
  const suggestAddress = useAtomSet(suggestAddressAtom)
  const [lines, setLines] = useAtom(linesAtom)
  const [choices, setChoices] = useAtom(choicesAtom)
  const { allowed, apart, planning } = choices
  const choose = (chosen: Partial<Choices>) => setChoices((before) => ({ ...before, ...chosen }))
  useLayoutEffect(() => {
    if (lines.trim() === '') setChoices(NO_CHOICES)
    // This has to be chosen each time.
    else if (allowed === 'full') choose({ allowed: null })
  }, [])
  /** Whether the lines are still those from an earlier opening. */
  const isKept = useRef(lines.trim() !== '')
  const dropKept = () => {
    if (isKept.current) setChoices(NO_CHOICES)
    isKept.current = false
  }
  const [templateId, setTemplateId] = useAtom(templateAtom)
  const [busy, setBusy] = useAtom(busyAtom)
  const [problems, setProblems] = useAtom(problemsAtom)
  const [places, setPlaces] = useState<Places>(new Map())

  const project = projects.find(({ id }) => id === choices.projectId) ?? props.project
  const inGit = useAtomValue(headAtom(project.path))?._tag !== 'NoRepo'
  const pattern = AsyncResult.getOrElse(useAtomValue(branchPatternAtom(project.id)), () => null) ?? BRANCH_PATTERN
  const registry = useContext(RegistryContext)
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
  // It may have been removed since.
  const chosen = accounts.some(({ id }) => id === choices.agent?.account.id) ? choices.agent : null
  const account = chosen?.account ?? latest?.account ?? accounts.find(({ id }) => id === AccountId.make('claude'))
  const settings = chosen?.settings ?? { ...(latest?.settings ?? UNSET), speed: null, ultracode: null }
  const permission = allowed ?? (latest && latest.permission !== 'full' ? latest.permission : 'ask')
  const provider = account?.provider ?? 'claude'
  const catalog = account && catalogs.get(account.id)
  const now =
    account && catalog && AsyncResult.isSuccess(catalog) ? resolve(catalog.value, settings, account.provider) : null

  const tickets = ticketsIn(lines)
  const many = tickets.length > 1
  /** As with Ask both: without worktrees, agents that don't ask would undo each other's work. */
  const isClash = many && !inGit && !planning && permission !== 'ask'
  const branchOf = (ticket: Ticket) => (inGit ? branchFor(pattern, ticket) : '')

  /** Of an issue it is only a number, which other branches have too. */
  const keyOf = ({ issue, key }: Ticket) => (inGit && issue === null && key !== null ? ticketIn(key) : null)
  const unknown = [...new Set(tickets.flatMap(({ ticket }) => keyOf(ticket) ?? []))].filter(
    (key) => !places.has(`${project.id} ${key}`),
  )
  const lookUp = (client: Parameters<Call>[0], keys: ReadonlyArray<string>) =>
    client('FindTickets', { projectId: project.id, keys }).pipe(
      Effect.map((found) => {
        const all = keys.map((key) => [`${project.id} ${key}`, found.find((it) => it.key === key) ?? null] as const)
        setPlaces((before) => new Map([...before, ...all]))
        return new Map([...places, ...all])
      }),
    )
  const asking = unknown.join(' ')
  useEffect(() => {
    if (asking === '' || busy) return
    const timer = setTimeout(() => void call((client) => lookUp(client, asking.split(' '))), 200)
    return () => clearTimeout(timer)
  }, [project.id, asking, busy])
  /** Two chats would share the place of one ticket, or of a branch that names both, so only the first line gets it. */
  const placeOf = (known: Places, ticket: Ticket) => {
    const foundFor = (it: Ticket) => known.get(`${project.id} ${keyOf(it)}`) ?? null
    const place = foundFor(ticket)
    const first = tickets.find((other) => foundFor(other.ticket)?.branch === place?.branch)
    return first?.ticket === ticket ? place : null
  }

  const start = async (send: boolean) => {
    if (busy || !account || tickets.length === 0 || (send && (hasBlanks || isClash))) return
    setBusy(true)
    suggestAddress({ projectId: project.id, lines: tickets.map(({ line }) => line) })
    const made: Array<ThreadId> = []
    const failed: Array<{ readonly line: string; readonly why: string }> = []
    const isDone = await call((client) =>
      Effect.gen(function* () {
        const clipboard = namesIn(template ?? '').includes('clipboard')
          ? yield* Effect.promise(() => window.bridge.readClipboard())
          : ''
        const issues = yield* Effect.forEach(
          tickets,
          ({ ticket: { issue: url } }) =>
            url === null
              ? Effect.succeed(Result.succeed(null))
              : Effect.result(client('ReadIssue', { projectId: project.id, url })),
          { concurrency: 4 },
        )
        // Whoever types fast hasn't seen them yet.
        const known = unknown.length === 0 ? places : yield* lookUp(client, unknown)
        for (const [index, { line, ticket: written }] of tickets.entries()) {
          const read = issues[index]
          if (read && Result.isFailure(read)) {
            failed.push({ line, why: read.failure.message })
            continue
          }
          const issue = read?.success ?? null
          const ticket = { ...written, words: written.words || (issue?.title ?? '') }
          const place = apart.has(line) ? null : placeOf(known, written)
          const branch = place?.branch ?? branchOf(ticket)
          const text = messageFor(ticket, issue, template, { branch, clipboard, selection: lastSelection() })
          yield* client('StartThread', {
            projectId: project.id,
            accountId: account.id,
            ...{ settings, permission, planning },
            title: titleFor(ticket),
            branch,
            ...(place && place.path !== null && { path: place.path }),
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
    setPlaces(new Map())
    // Only what is left to do.
    const left = tickets.slice(made.length + failed.length)
    setLines([...failed, ...left].map(({ line }) => line).join('\n'))
    if (failed.length + left.length === 0) setChoices(NO_CHOICES)
    setProblems(failed.map(({ line, why }) => (tickets.length === 1 ? why : `${line}: ${why}`)))
    // Closed meanwhile, the window can't say it. When all of it failed, `call` has.
    if (isDone && failed.length > 0 && !dialog.ref.current) {
      const all = failed.map(({ line, why }) => `${line}: ${why}`)
      setError([`Not started, but kept under ${withKeys('Start from a ticket', 'tickets')}:`, ...all].join('\n'))
    }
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
  const BUTTON = 'rounded-lg px-4 py-1.5 disabled:opacity-40'
  return (
    <dialog
      {...dialog}
      aria-label="Start from a ticket"
      className="mx-auto mt-[12vh] w-[min(40rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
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
          // Typing or pasting over all of them never leaves the box empty.
          onBeforeInput={({ currentTarget: { selectionEnd, selectionStart, value } }) => {
            if (selectionStart === 0 && selectionEnd === value.length) dropKept()
          }}
          onChange={({ target }) => {
            setLines(target.value)
            if (target.value.trim() === '') dropKept()
            // They are meant for this one, whichever is open later.
            else choose({ projectId: project.id })
          }}
          onKeyDown={onKeyDown}
        />
        {inGit && tickets.length > 0 && (
          <ul aria-label="Branches" className="max-h-24 overflow-y-auto font-mono text-xs text-muted">
            {tickets.map(({ line, ticket }) => {
              const place = placeOf(places, ticket)
              return (
                <li key={line} className="flex gap-2">
                  <TicketBranch
                    place={place}
                    main={project.path}
                    own={`${branchOf(ticket)}${ticket.issue !== null && ticket.words === '' ? '-…' : ''}`}
                    isApart={apart.has(line)}
                    chat={threads.find(
                      ({ archived, worktree }) => !archived && worktree !== null && worktree.path === place?.path,
                    )}
                    disabled={busy}
                    onApart={() => choose({ apart: apart.symmetricDifference(new Set([line])) })}
                    onOpen={(id) => {
                      if (close()) props.onOpen(id)
                    }}
                  />
                </li>
              )
            })}
          </ul>
        )}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs text-muted">
          <PlainSelect
            aria-label="Project"
            disabled={busy}
            value={project.id}
            onChange={({ target }) => choose({ projectId: projects.find(({ id }) => id === target.value)?.id ?? null })}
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
              onOpen={() => refreshModels(registry, project.id, catalogs)}
              onPick={(next, model) => {
                const base = next.id === account.id ? (now?.shown ?? settings) : UNSET
                choose({ agent: { account: next, settings: withModel(base, model) } })
              }}
            />
          )}
          <Switch
            label="Plan first"
            title={aboutPlanning(provider, permission)}
            checked={planning}
            disabled={busy}
            onChange={(planning) => choose({ planning })}
          />
          <PermissionSelect
            provider={provider}
            permission={permission}
            disabled={busy}
            onChange={(allowed) => choose({ allowed })}
          />
        </div>
        {isClash && (
          <p role="status" className="text-xs text-warn">
            No worktrees here: all would change the same folder. Choose Ask first or Plan first.
          </p>
        )}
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
            disabled={busy || tickets.length === 0 || hasBlanks || isClash}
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
