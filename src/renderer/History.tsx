import { RegistryContext, useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause, Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { type ReactNode, useContext, useEffect, useRef } from 'react'
import type { Place } from '../shared/domain.ts'
import type { ChangedGroup, Commit, Repository } from '../shared/rpc/git.ts'
import type { LoggedCommit, Ref, Stash } from '../shared/rpc/history.ts'
import { age, dateOf } from './ages.ts'
import { workspaceAtom } from './backend.ts'
import { CopyButton } from './CopyButton.tsx'
import { messageOf } from './call.ts'
import { useFileActions } from './files/useFileActions.ts'
import {
  commitAtom,
  commitsAtom,
  commitsKey,
  historyOfAtom,
  type ShownCommit,
  shownCommitAtom,
  stashesAtom,
  stashesOpenAtom,
  useShowCommit,
  writersAtom,
} from './history.ts'
import { Icon, IconButton } from './Icon.tsx'
import { nowAtom } from './now.ts'
import { comparedAtom } from './startAtoms.ts'
import { openedAtom, revealAtom, targetAtom } from './ui.ts'
import { useSlowAction } from './useGit.ts'
import { nameOf } from './worktrees.ts'

const Note = ({ children }: { readonly children: ReactNode }) => (
  <p role="status" className="p-5 text-center text-muted">
    {children}
  </p>
)

const Refs = ({ refs }: { readonly refs: ReadonlyArray<Ref> }) =>
  refs.map(({ kind, name }) => (
    <span
      key={`${kind} ${name}`}
      title={name}
      className={`max-w-32 shrink-0 truncate rounded border border-line px-1 text-[11px] leading-4 ${kind === 'tag' ? 'text-warn' : kind === 'branch' ? 'text-accent' : 'text-muted'}`}
    >
      {name}
    </span>
  ))

const Unpushed = () => (
  <span role="img" aria-label="Not pushed" title="Not pushed" className="shrink-0 text-warn">
    <Icon name="arrowUp" />
  </span>
)

const Age = ({ at }: { readonly at: number }) => age(at, useAtomValue(nowAtom))

const CommitRow = ({ commit: it, onShow }: { readonly commit: LoggedCommit; readonly onShow: () => void }) => (
  <li>
    <button
      type="button"
      data-row
      data-main
      className="block w-full px-3 py-1.5 text-left hover:bg-panel"
      onClick={onShow}
    >
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate" title={it.subject}>
          {it.subject || 'No message'}
        </span>
        <Refs refs={it.refs} />
        {it.unpushed && <Unpushed />}
      </span>
      <span className="flex gap-2 text-xs text-muted">
        <span className="font-mono">{it.commit.slice(0, 7)}</span>
        <span className="min-w-0 flex-1 truncate">{it.author}</span>
        <span className="shrink-0" title={dateOf(it.at)}>
          <Age at={it.at} />
        </span>
      </span>
    </button>
  </li>
)

/** The commits of the branch, or those that changed one file. */
export const CommitList = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const [path, setPath] = useAtom(historyOfAtom(place))
  const [result, pull] = useAtom(commitsAtom(commitsKey(place, path, repository)))
  const show = useShowCommit(place)
  const end = useRef<HTMLLIElement>(null)
  const last = useRef<{ readonly path: string | null; readonly items: ReadonlyArray<LoggedCommit> } | null>(null)
  if (last.current?.path !== path) last.current = null
  const value = Option.getOrNull(AsyncResult.value(result))
  const failure = AsyncResult.isFailure(result) ? result.cause : null
  const hasMore = value !== null && !value.done && failure === null
  // The old list stays until the new one is as long, so that the user stays where they are in it. Git can fail before.
  const isShorter = value !== null && !value.done && value.items.length < (last.current?.items.length ?? 0)
  if (value && !isShorter) last.current = { path, items: value.items }
  const items = last.current?.items ?? null

  useEffect(() => {
    if (!hasMore || result.waiting || !end.current) return
    if (isShorter) return pull()
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && pull(), {
      root: end.current.closest('[data-scroller]'),
      rootMargin: '1000px',
    })
    observer.observe(end.current)
    return () => observer.disconnect()
  }, [hasMore, isShorter, result, pull])

  const isEmpty = failure !== null && (Cause.squash(failure) as { _tag?: string })._tag === 'NoSuchElementError'
  return (
    <>
      {path !== null && (
        <div className="sticky top-0 z-10 flex h-8 items-center gap-2 border-b border-line bg-bg pr-3 pl-3">
          <Icon name="history" className="text-muted" />
          <span className="min-w-0 flex-1 truncate text-xs" title={path}>
            {path}
          </span>
          <IconButton icon="close" label="Show all commits" title="Show all commits" onClick={() => setPath(null)} />
        </div>
      )}
      {items && (
        <ul aria-label="Commits">
          {items.map((commit) => (
            <CommitRow
              key={commit.commit}
              commit={commit}
              onShow={() =>
                show(commit.commit, path === null || commit.path === null ? null : { path, earlier: commit.path })
              }
            />
          ))}
          {hasMore && (
            <li ref={end} className="h-8">
              <span className="sr-only">Loading…</span>
            </li>
          )}
        </ul>
      )}
      {repository.commit === null || isEmpty ? (
        <Note>No commits</Note>
      ) : failure ? (
        <Note>{messageOf(failure)}</Note>
      ) : (
        items === null && <Note>Reading the history…</Note>
      )}
    </>
  )
}

/** Brings a stash back or drops it. */
const StashActions = ({ place, stash }: { readonly place: Place; readonly stash: ShownCommit & { name: string } }) => {
  const { busy: waiting, run } = useSlowAction(place)
  const setShown = useAtomSet(shownCommitAtom(place))
  const { commit, name } = stash
  const unstash = (drop: boolean) => {
    setShown(null)
    run({ _tag: 'Unstash', commit, drop })
  }
  const drop = async () => {
    if (!(await window.bridge.confirmDropStash(name))) return
    setShown(null)
    run({ _tag: 'DropStash', commit })
  }
  return (
    <span className="flex shrink-0">
      <IconButton
        icon="apply"
        label={`Apply ${name}`}
        title="Apply, and keep the stash"
        disabled={waiting}
        onClick={() => unstash(false)}
      />
      <IconButton
        icon="unarchive"
        label={`Pop ${name}`}
        title="Pop: apply, and drop the stash"
        disabled={waiting}
        onClick={() => unstash(true)}
      />
      <IconButton icon="trash" label={`Drop ${name}`} title="Drop…" disabled={waiting} onClick={drop} />
    </span>
  )
}

const labelOf = ({ branch, name }: Stash) => name ?? `Unnamed, from ${branch}`

/** What was put away, in any worktree of the repo. Nothing when that is nothing. */
export const Stashes = ({ place }: { readonly place: Place }) => {
  const result = useAtomValue(stashesAtom(place))
  const [open, setOpen] = useAtom(stashesOpenAtom)
  const setShown = useAtomSet(shownCommitAtom(place))
  const stashes = Option.getOrElse(AsyncResult.value(result), (): ReadonlyArray<Stash> => [])
  if (stashes.length === 0) return null
  return (
    <section aria-label="Stashes" className="border-t border-line">
      <button
        type="button"
        data-row
        aria-expanded={open}
        className="flex h-8 w-full items-center gap-2 px-3 text-xs hover:bg-panel"
        onClick={() => setOpen(!open)}
      >
        <Icon name="chevron" className={`text-muted ${open ? 'rotate-90' : ''}`} />
        <span className="font-semibold">Stashes</span>
        <span className="text-muted">{stashes.length}</span>
      </button>
      {open && (
        <ul>
          {stashes.map((stash) => (
            <li key={stash.commit} data-row className="flex h-7 items-center pr-3 hover:bg-panel">
              <button
                type="button"
                className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left"
                title={`${labelOf(stash)}\n${stash.branch}, ${dateOf(stash.at)}`}
                onClick={() => setShown({ commit: stash.commit, isStash: true })}
              >
                <span className={`min-w-0 flex-1 truncate ${stash.name === null ? 'text-muted' : ''}`}>
                  {labelOf(stash)}
                </span>
                <span className="mr-1 shrink-0 text-xs text-muted">
                  <Age at={stash.at} />
                </span>
              </button>
              <StashActions place={place} stash={{ commit: stash.commit, isStash: true, name: labelOf(stash) }} />
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

/** Leads to the chats that wrote a commit. Nothing when none is known. */
const Writers = ({ place, commit }: { readonly place: Place; readonly commit: Commit }) => {
  const registry = useContext(RegistryContext)
  const workspace = useAtomValue(workspaceAtom)
  const writers = Option.getOrNull(AsyncResult.value(useAtomValue(writersAtom({ place, commit }))))
  const threads = AsyncResult.isSuccess(workspace) ? workspace.value.threads : []
  const chats = writers?.flatMap((target) => {
    const thread = threads.find(({ id }) => id === target.threadId)
    return thread ? [{ target, title: thread.title }] : []
  })
  if (!chats || chats.length === 0) return null
  return (
    <div className="flex items-baseline gap-2 text-xs text-muted">
      <Icon name="chat" className="translate-y-0.5" />
      <span className="sr-only">Written in</span>
      <span className="min-w-0 flex-1">
        {chats.map(({ target, title }) => (
          <button
            key={target.threadId}
            type="button"
            title={`Written in “${title}”`}
            className="block max-w-full truncate hover:text-text"
            onClick={() => {
              registry.set(revealAtom, undefined)
              registry.set(comparedAtom, null)
              registry.set(targetAtom, target)
              registry.set(openedAtom, target.threadId)
            }}
          >
            {title}
          </button>
        ))}
      </span>
    </div>
  )
}

/** What a commit or stash says, and its files. */
export const CommitView = ({
  place,
  shown,
  actions,
  children,
}: {
  readonly place: Place
  readonly shown: ShownCommit
  /** For a commit, next to its name. */
  readonly actions: ReactNode
  readonly children: (group: ChangedGroup, name: string) => ReactNode
}) => {
  const setShown = useAtomSet(shownCommitAtom(place))
  const path = useAtomValue(historyOfAtom(place))
  const { file } = shown
  const { compare } = useFileActions(place)
  const result = useAtomValue(commitAtom(place, shown))
  const files = useRef<HTMLDivElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  // What was picked is hidden meanwhile, and the keyboard has to go on from somewhere.
  useEffect(() => {
    const picked = document.activeElement
    backButton.current?.focus()
    return () => {
      if (picked instanceof HTMLElement) picked.focus({ preventScroll: true })
    }
  }, [])
  const details = AsyncResult.isSuccess(result) ? result.value : null
  // The file it was opened for can be the last of many.
  useEffect(() => {
    if (details) files.current?.querySelector('[aria-expanded="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [details])
  const back = shown.isStash ? 'Changes' : path === null ? 'History' : `History of ${nameOf(path)}`
  const [subject = '', ...rest] = details?.message.split('\n') ?? []
  const body = rest.join('\n').trim()
  const name = subject.replace(/^(WIP on|On) .*?: /, '')
  return (
    <>
      <div className="flex h-8 items-center border-b border-line px-3 text-xs">
        <button
          ref={backButton}
          type="button"
          className="flex min-w-0 items-center gap-1 text-muted hover:text-text"
          onClick={() => setShown(null)}
        >
          <Icon name="chevron" className="rotate-180" />
          <span className="truncate">{back}</span>
        </button>
      </div>
      {AsyncResult.isFailure(result) && <Note>{messageOf(result.cause)}</Note>}
      {details && (
        <article aria-label={shown.isStash ? 'Stash' : 'Commit'}>
          <div className="space-y-1.5 border-b border-line px-3 py-2.5">
            <div className="flex items-start gap-1">
              <h3 className="min-w-0 flex-1 font-semibold wrap-anywhere">
                {(shown.isStash ? name : subject) || 'No message'}
              </h3>
              {shown.isStash ? <StashActions place={place} stash={{ ...shown, name }} /> : actions}
            </div>
            {body !== '' && <p className="text-[13px] wrap-anywhere whitespace-pre-wrap">{body}</p>}
            <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
              <span title={details.email}>{details.author}</span>
              <span title={dateOf(details.at)}>
                <Age at={details.at} />
              </span>
              <span className="flex items-center">
                <span className="font-mono">{details.commit.slice(0, 7)}</span>
                <CopyButton label="Copy the hash" text={details.commit} />
                {file && (
                  <IconButton
                    icon="columns"
                    label={`Compare with ${nameOf(file.path)} now`}
                    title="Compare with the file now"
                    onClick={() => compare(file.path, { _tag: 'InCommit', commit: details.commit, path: file.earlier })}
                  />
                )}
                {details.url !== null && (
                  <IconButton
                    icon="external"
                    label="Open on GitHub"
                    title="Open on GitHub"
                    onClick={() => window.open(details.url ?? undefined)}
                  />
                )}
              </span>
              <Refs refs={details.refs} />
              {details.unpushed && <Unpushed />}
            </div>
            {!shown.isStash && <Writers place={place} commit={details.commit} />}
          </div>
          <div ref={files}>
            {details.groups.map((group) => {
              const { comparison } = group
              const isNew = shown.isStash && comparison._tag === 'InCommit' && comparison.parent === null
              return children(group, isNew ? 'New files' : 'Changes')
            })}
            {details.groups.length === 0 && <Note>No changes</Note>}
          </div>
        </article>
      )}
    </>
  )
}
