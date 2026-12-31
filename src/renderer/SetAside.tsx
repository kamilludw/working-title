import { RegistryContext, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext, useEffect, useRef, useState } from 'react'
import { type ProjectId, type ThreadId, withoutExtras } from '../shared/domain.ts'
import type { SetAside } from '../shared/rpc/setAside.ts'
import { BRANCH_PATTERN, suggestBranch } from '../shared/ticket.ts'
import { setAsideAtom, workspaceAtom } from './backend.ts'
import { CopyButton } from './CopyButton.tsx'
import { useCall } from './call.ts'
import { Icon, IconButton } from './Icon.tsx'
import { draftsAtom, placeOf } from './ui.ts'
import { useModal } from './useModal.ts'
import { makingsAtom } from './worktrees.ts'

/** What puts a chat away. */
type Away = 'Archive' | 'Finish' | 'Merge'
/** What is shown of a chat. `next`: what the user is about to do with it, which waits for the answer. */
interface Shown {
  readonly threadId: ThreadId
  readonly all: ReadonlyArray<SetAside>
  readonly next: { readonly label: Away; readonly answer: (goesOn: boolean) => void } | null
}
const shownAtom = Atom.make<Shown | null>(null).pipe(Atom.keepAlive)

const useAllOf = () => {
  const registry = useContext(RegistryContext)
  return (threadId: ThreadId) =>
    AsyncResult.getOrElse(registry.get(setAsideAtom), () => []).filter((aside) => aside.threadId === threadId)
}

/** Shows what was set aside in a chat. Null when nothing is. */
export const useShowSetAside = (threadId: ThreadId | null) => {
  const set = useAtomSet(shownAtom)
  const all = AsyncResult.getOrElse(useAtomValue(setAsideAtom), () => []).filter((it) => it.threadId === threadId)
  return threadId === null || all.length === 0 ? null : () => set({ threadId, all, next: null })
}

/** Before a chat is put away: shows what the user has yet to see of it, once. Whether to go on. */
export const useSeeSetAside = () => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const allOf = useAllOf()
  return async (threadId: ThreadId, label: Away) => {
    const all = allOf(threadId).filter(({ isShown }) => !isShown)
    if (all.length === 0) return true
    const titles = all.map(({ title }) => title)
    void call((client) => client('NoteSetAsideShown', { threadId, titles }))
    return new Promise<boolean>((answer) => registry.set(shownAtom, { threadId, all, next: { label, answer } }))
  }
}

const BUTTON = 'rounded border border-line px-3 py-1 hover:bg-line/60'

const Row = (props: {
  readonly aside: SetAside
  /** Null without a project for it. */
  readonly onStart: (() => Promise<boolean>) | null
  readonly onDrop: () => void
}) => {
  const { onStart } = props
  const { text, title } = props.aside
  const [open, setOpen] = useState(false)
  const [start, setStart] = useState<'open' | 'busy' | 'done'>('open')
  const run = async (begin: () => Promise<boolean>) => {
    setStart('busy')
    setStart((await begin()) ? 'done' : 'open')
  }
  return (
    <li>
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 rounded text-left"
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" className={`text-muted transition-transform ${open ? 'rotate-90' : ''}`} />
          <span className={open ? 'min-w-0 wrap-anywhere' : 'min-w-0 truncate'} title={title}>
            {title}
          </span>
        </button>
        {start === 'done' ? (
          <span className="px-2 text-xs text-muted">Started</span>
        ) : (
          onStart && (
            <button
              type="button"
              aria-label={`Start: ${title}`}
              aria-disabled={start === 'busy'}
              title="Makes a chat for it, with this in the message box"
              className="rounded border border-line px-2 py-0.5 text-xs hover:bg-line/60 aria-disabled:opacity-50"
              onClick={start === 'busy' ? undefined : () => void run(onStart)}
            >
              Start
            </button>
          )
        )}
        <CopyButton label={`Copy: ${title}`} text={text} />
        <IconButton icon="trash" label={`Delete: ${title}`} disabled={start !== 'open'} onClick={props.onDrop} />
      </div>
      {open && <p className="max-h-48 overflow-y-auto pl-4.5 wrap-anywhere whitespace-pre-wrap text-muted">{text}</p>}
    </li>
  )
}

const SetAsideDialog = ({ shown }: { readonly shown: Shown }) => {
  const { next, threadId } = shown
  const setShown = useAtomSet(shownAtom)
  const { close, dialog } = useModal(() => {
    next?.answer(false)
    setShown((now) => (now === shown ? null : now))
  })
  const registry = useContext(RegistryContext)
  const call = useCall()
  const setDraft = useAtomSet(draftsAtom)
  const workspace = useAtomValue(workspaceAtom)
  const { projects, threads } = AsyncResult.isSuccess(workspace) ? workspace.value : { projects: [], threads: [] }
  const thread = threads.find(({ id }) => id === threadId)
  const [all, setAll] = useState(shown.all)
  const last = useRef<HTMLButtonElement>(null)
  // Not a start by the ⏎ that opened this.
  useEffect(() => last.current?.focus(), [])
  if (!thread) return null
  const start = async (projectId: ProjectId, { text, title }: SetAside) => {
    const { account: accountId, permission, settings } = thread
    const isStarted = await call((client) =>
      Effect.gen(function* () {
        const pattern = (yield* client('ReadBranchPattern', { projectId })) ?? BRANCH_PATTERN
        // There are none outside git, where the chat needs none either.
        const branches = yield* Effect.orElseSucceed(
          client('ListBranches', { place: placeOf(projectId, null) }),
          () => [],
        )
        const taken = [
          ...branches.map(({ name }) => name.replace(/^origin\//, '')),
          ...(registry.get(makingsAtom) ?? []).map(({ branch }) => branch),
        ]
        const id = yield* client('StartThread', {
          ...{ projectId, accountId, title, planning: false, text: null },
          settings: withoutExtras(settings),
          // As for every new chat, full access is the user's to give.
          permission: permission === 'full' ? 'ask' : permission,
          branch:
            suggestBranch(pattern, [title], taken) ||
            // One for tickets alone gives nothing for most titles.
            suggestBranch(`${pattern}-{{slug}}`, [title, 'set aside'], taken),
        })
        setDraft({ id, message: { text, images: [] } })
        yield* client('DropSetAside', { threadId, title, text })
      }),
    )
    // Its button is gone.
    if (isStarted && !document.activeElement?.closest('dialog button')) last.current?.focus()
    return isStarted
  }
  const drop = ({ text, title }: SetAside) => {
    void call((client) => client('DropSetAside', { threadId, title, text }))
    setAll((all) => all.filter((it) => it.title !== title))
    last.current?.focus()
  }
  return (
    <dialog
      {...dialog}
      aria-label="Set aside"
      className="mx-auto mt-[12vh] w-[min(36rem,90vw)] rounded-xl border border-line bg-panel p-0 text-text shadow-2xl backdrop:bg-black/20"
    >
      <div className="space-y-4 p-4">
        <h2 className="truncate font-semibold">Set aside in “{thread.title}”</h2>
        <ul className="max-h-[50vh] space-y-2 overflow-y-auto empty:hidden">
          {all.map((aside) => {
            const project = projects.find(({ id }) => id === aside.projectId)
            return (
              <Row
                key={aside.title}
                aside={aside}
                onStart={project ? () => start(project.id, aside) : null}
                onDrop={() => drop(aside)}
              />
            )
          })}
        </ul>
        <div className="flex justify-end gap-2">
          <button ref={next ? undefined : last} type="button" className={BUTTON} onClick={close}>
            {next ? 'Cancel' : 'Close'}
          </button>
          {next && (
            <button
              ref={last}
              type="button"
              className="rounded bg-accent px-3 py-1 text-bg"
              onClick={() => {
                next.answer(true)
                close()
              }}
            >
              {next.label}
            </button>
          )}
        </div>
      </div>
    </dialog>
  )
}

/** What agents noticed beside their task, or left unfinished. */
export const SetAsides = () => {
  const shown = useAtomValue(shownAtom)
  return shown && <SetAsideDialog key={shown.threadId} shown={shown} />
}
