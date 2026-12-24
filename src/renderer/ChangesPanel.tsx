import { useAtom, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { AsyncResult, Atom } from 'effect/reactivity'
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { isActive, type Place, type ThreadId } from '../shared/domain.ts'
import { type ChangedFile, type Comparison, type Distance, endsInFiles, type Repository } from '../shared/rpc/git.ts'
import { BlockedBar, DivergedBar, UndoBar } from './BranchBars.tsx'
import { BranchMenu } from './BranchMenu.tsx'
import { workspaceAtom } from './backend.ts'
import { BRANCH_DOING, squashingAtom } from './branches.ts'
import { CommitActions } from './CommitActions.tsx'
import { ConflictView } from './ConflictView.tsx'
import { messageOf } from './call.ts'
import {
  amendAtom,
  type ChangesScope,
  changesAtoms,
  diffAtom,
  diffKey,
  messageAtom,
  NO_COMMENTS,
  openFilesAtom,
  openKey,
  reviewAtom,
  scopeAtom,
} from './changes.ts'
import { isUnused, sharing } from './chats.ts'
import { useAppCommands } from './commands.ts'
import { conflictsIn, shownConflictAtom } from './conflicts.ts'
import { DiffView, type Review } from './DiffView.tsx'
import { DraftButton, DraftFailure, useDraft } from './DraftButton.tsx'
import { commitDraftAtom } from './drafts.ts'
import { CommitList, CommitView, Stashes } from './History.tsx'
import { shownCommitAtom } from './history.ts'
import { Icon, IconButton } from './Icon.tsx'
import { isWritten, type ReviewComment, toMessage } from './review.ts'
import { Squash, SquashButton } from './Squash.tsx'
import { ConflictList, StoppedBar, UpdateBar } from './StoppedBar.tsx'
import { useSecondOpinion } from './secondOpinion.ts'
import { useGit, useHandToChat, useSlowAction } from './useGit.ts'
import { usePartActions } from './usePartActions.ts'

type Group = Repository['groups'][number]

const count = (number: number, one: string) => `${number.toLocaleString('en')} ${one}${number === 1 ? '' : 's'}`

/** Reads again when the window gets the focus and when an agent finishes a turn. Watching the files can miss things. */
const useFresh = (refresh: () => void) => {
  const latest = useRef(refresh)
  latest.current = refresh
  const workspace = useAtomValue(workspaceAtom)
  const working = AsyncResult.isSuccess(workspace)
    ? workspace.value.threads.filter(({ state }) => isActive(state)).length
    : 0
  const before = useRef(working)
  useEffect(() => {
    if (working < before.current) latest.current()
    before.current = working
  }, [working])
  useEffect(() => {
    const onFocus = () => latest.current()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [])
}

const STATUS: Record<ChangedFile['status'], { readonly letter: string; readonly color: string }> = {
  added: { letter: 'A', color: 'text-good' },
  modified: { letter: 'M', color: 'text-warn' },
  deleted: { letter: 'D', color: 'text-bad' },
  renamed: { letter: 'R', color: 'text-accent' },
  untracked: { letter: '?', color: 'text-good' },
  conflicted: { letter: '!', color: 'text-bad' },
}

const Lines = ({ added, removed }: NonNullable<ChangedFile['lines']>) => (
  <span className="mr-1 shrink-0 text-xs tabular-nums">
    {added > 0 && <span className="text-good">+{added.toLocaleString('en')}</span>}
    {removed > 0 && <span className="ml-1.5 text-bad">−{removed.toLocaleString('en')}</span>}
  </span>
)

const Note = ({ children }: { readonly children: ReactNode }) => (
  <p className="px-3 py-2 text-xs text-muted">{children}</p>
)

/** `commit` is null for the files as they are. */
const useReview = (threadId: ThreadId | null, path: string, commit: string | null): Review | null => {
  const atom = useMemo(() => (threadId === null ? Atom.make(NO_COMMENTS) : reviewAtom(threadId)), [threadId])
  const [all, setAll] = useAtom(atom as Atom.Writable<ReadonlyArray<ReviewComment>>)
  if (threadId === null) return null
  return {
    comments: all.filter((it) => it.path === path && (it.commit ?? null) === commit),
    // From what is there by then: several may change before the next render.
    add: (comment) =>
      setAll((now) => [
        ...now,
        { ...comment, path, ...(commit !== null && { commit }), id: crypto.randomUUID(), text: '' },
      ]),
    change: (id, change) => setAll((now) => now.map((it) => (it.id === id ? { ...it, ...change } : it))),
    remove: (id) =>
      setAll((now) => (now.length === 1 && now[0]?.id === id ? NO_COMMENTS : now.filter((it) => it.id !== id))),
  }
}

/** Only after a moment, so that what is there at once doesn't flicker. */
const Loading = () => {
  const [late, setLate] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), 300)
    return () => clearTimeout(timer)
  }, [])
  return <div role="status">{late && <Note>Loading…</Note>}</div>
}

const FileDiff = ({
  place,
  comparison,
  file,
}: {
  readonly place: Place
  readonly comparison: Comparison
  readonly file: ChangedFile
}) => {
  const { from, path, submodule } = file
  const atom = diffAtom(diffKey(place, { comparison, from, path, submodule }))
  const result = useAtomValue(atom)
  useFresh(useAtomRefresh(atom))
  const review = useReview(place.threadId, path, comparison._tag === 'InCommit' ? comparison.commit : null)
  const { actions, ref } = usePartActions(place, comparison, file, AsyncResult.isSuccess(result) ? result.value : null)
  if (AsyncResult.isFailure(result)) return <Note>{messageOf(result.cause)}</Note>
  if (!AsyncResult.isSuccess(result)) return <Loading />
  const diff = result.value
  if (diff._tag === 'Binary') return <Note>Binary file</Note>
  if (diff._tag === 'TooLarge') return <Note>Larger than 1 MB</Note>
  if (diff._tag === 'Submodule')
    return <pre className="overflow-x-auto px-3 py-2 font-mono text-xs">{diff.log.trim() || 'No new commit'}</pre>
  const { after, before } = diff
  if (before === null && after === null) return <Note>No longer there</Note>
  const sameLines = before?.replace(/\r/g, '') === after?.replace(/\r/g, '')
  if (sameLines && before !== after) return <Note>Only line endings changed</Note>
  if ((before ?? '') === (after ?? ''))
    return <Note>{before === null || after === null ? 'Empty file' : 'Same content'}</Note>
  return (
    <div ref={ref}>
      <DiffView
        path={path}
        before={before}
        after={after}
        review={review}
        isFile={endsInFiles(comparison)}
        actions={actions}
      />
    </div>
  )
}

const FileRow = memo(
  ({
    place,
    comparison,
    file,
    open,
    busy,
  }: {
    readonly place: Place
    readonly comparison: Comparison
    readonly file: ChangedFile
    readonly open: boolean
    /** While git is at something else, which can take minutes. */
    readonly busy: boolean
  }) => {
    const git = useGit(place)
    const setOpen = useAtomSet(openFilesAtom(place))
    const { from, lines, path, status, submodule } = file
    const { color, letter } = STATUS[status]
    const slash = path.lastIndexOf('/') + 1
    const paths = from === null ? [path] : [from, path]
    const toggle = () =>
      setOpen((now) => {
        const next = new Set(now)
        if (!next.delete(openKey(comparison, path))) next.add(openKey(comparison, path))
        return next
      })
    const untracked = status === 'untracked'
    // Of a file that `git add --intent-to-add` announced, git has nothing to go back to.
    const discardable = !submodule && !['conflicted', 'added', 'renamed'].includes(status)
    const discard = async () => {
      // Loses nothing.
      if (status === 'deleted') return git({ _tag: 'Undelete', path })
      if (!(await window.bridge.confirmDiscard(path, untracked))) return
      await git({ _tag: untracked ? 'Trash' : 'Restore', path })
    }
    return (
      <li>
        <div
          data-row
          className={`flex h-7 items-center pr-3 hover:bg-panel ${open ? 'sticky top-0 z-10 border-b border-line bg-bg' : ''}`}
        >
          <button
            type="button"
            data-main
            aria-expanded={open}
            title={`${status[0]?.toUpperCase()}${status.slice(1)}: ${from === null ? '' : `${from} → `}${path}`}
            className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left"
            onClick={toggle}
          >
            <Icon name="chevron" className={`text-muted ${open ? 'rotate-90' : ''}`} />
            <span className={`w-3 shrink-0 text-center font-mono text-xs font-semibold ${color}`}>{letter}</span>
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className="max-w-full shrink-0 truncate">{path.slice(slash)}</span>
              <span className="truncate text-xs text-muted">{path.slice(0, Math.max(0, slash - 1))}</span>
            </span>
            {lines && <Lines {...lines} />}
          </button>
          {comparison._tag === 'Unstaged' && discardable && (
            <IconButton
              icon={untracked ? 'trash' : 'undo'}
              label={`${untracked ? 'Move to Trash' : 'Discard'} ${path}`}
              title={untracked ? 'Move to Trash' : 'Discard'}
              disabled={busy}
              onClick={discard}
            />
          )}
          {comparison._tag === 'Unstaged' && (
            <IconButton
              icon="plus"
              label={`Stage ${path}`}
              title={status === 'conflicted' ? 'Solved: stage' : 'Stage'}
              disabled={busy}
              onClick={() => void git({ _tag: 'Stage', paths })}
            />
          )}
          {comparison._tag === 'Staged' && (
            <IconButton
              icon="minus"
              label={`Unstage ${path}`}
              title="Unstage"
              disabled={busy}
              onClick={() => void git({ _tag: 'Unstage', paths })}
            />
          )}
        </div>
        {open && (
          <div className="border-b border-line">
            <FileDiff place={place} comparison={comparison} file={file} />
          </div>
        )}
      </li>
    )
  },
  // Every time the list is read, all its files are new objects.
  (a, b) =>
    a.place === b.place &&
    a.open === b.open &&
    a.busy === b.busy &&
    JSON.stringify([a.comparison, a.file]) === JSON.stringify([b.comparison, b.file]),
)

const ROW_HEIGHT = 28
const ROWS_AT_ONCE = 100
/** A part of a long list that is only made when it comes near. */
const Rows = ({
  files,
  first,
  ...of
}: {
  readonly files: ReadonlyArray<ChangedFile>
  readonly first: boolean
  readonly place: Place
  readonly comparison: Comparison
  readonly opened: ReadonlySet<string>
  readonly busy: boolean
}) => {
  const [near, setNear] = useState(first)
  const placeholder = useRef<HTMLLIElement>(null)
  useEffect(() => {
    if (near || !placeholder.current) return
    const observer = new IntersectionObserver(([entry]) => entry?.isIntersecting && setNear(true), {
      root: placeholder.current.closest('[data-scroller]'),
      rootMargin: '1000px',
    })
    observer.observe(placeholder.current)
    return () => observer.disconnect()
  }, [near])
  const { busy, comparison, opened, place } = of
  if (!near) return <li ref={placeholder} aria-hidden="true" style={{ height: files.length * ROW_HEIGHT }} />
  return files.map((file) => (
    <FileRow
      key={file.path}
      place={place}
      comparison={comparison}
      file={file}
      open={opened.has(openKey(comparison, file.path))}
      busy={busy}
    />
  ))
}

/** How much a group is, and what stages or unstages all of it. */
const Summary = ({ place, group }: { readonly place: Place; readonly group: Group }) => {
  const git = useGit(place)
  const { busy } = useSlowAction(place)
  const { comparison, files, unlisted } = group
  const added = files.reduce((sum, { lines }) => sum + (lines?.added ?? 0), 0)
  const removed = files.reduce((sum, { lines }) => sum + (lines?.removed ?? 0), 0)
  return (
    <>
      <span className="shrink-0 text-xs text-muted">{count(files.length + unlisted, 'file')}</span>
      <Lines added={added} removed={removed} />
      {comparison._tag === 'Unstaged' && (
        <IconButton
          icon="plus"
          label="Stage all"
          title="Stage all"
          disabled={busy}
          onClick={() => void git({ _tag: 'Stage', paths: null })}
        />
      )}
      {comparison._tag === 'Staged' && (
        <IconButton
          icon="minus"
          label="Unstage all"
          title="Unstage all"
          disabled={busy}
          onClick={() =>
            void git({
              _tag: 'Unstage',
              paths: files.flatMap(({ from, path }) => (from === null ? [path] : [from, path])),
            })
          }
        />
      )}
    </>
  )
}

const GROUP_NAMES: Record<Comparison['_tag'], string> = {
  Staged: 'Staged',
  Unstaged: 'Not staged',
  SinceBase: 'Whole branch',
  SinceMessage: 'Last turn',
  InCommit: 'Changes',
}
const Files = ({
  place,
  group,
  heading,
  name = GROUP_NAMES[group.comparison._tag],
}: {
  readonly place: Place
  readonly group: Group
  readonly heading: boolean
  readonly name?: string
}) => {
  const opened = useAtomValue(openFilesAtom(place))
  const { busy } = useSlowAction(place)
  const { comparison, files, unlisted } = group
  const parts = Array.from({ length: Math.ceil(files.length / ROWS_AT_ONCE) }, (_, part) =>
    files.slice(part * ROWS_AT_ONCE, (part + 1) * ROWS_AT_ONCE),
  )
  return (
    <section aria-label={name}>
      {heading && (
        <div className="flex h-8 items-center gap-2 border-t border-line pr-3 pl-3 first:border-t-0">
          <h3 className="flex-1 text-xs font-semibold">{name}</h3>
          <Summary place={place} group={group} />
        </div>
      )}
      <ul>
        {parts.map((part, index) => (
          <Rows
            key={index}
            files={part}
            first={index === 0}
            place={place}
            comparison={comparison}
            opened={opened}
            busy={busy}
          />
        ))}
      </ul>
      {unlisted > 0 && <Note>And {count(unlisted, 'more file')}</Note>}
    </section>
  )
}

const DistanceText = ({ distance: { ahead, behind, from } }: { readonly distance: Distance }) => (
  <span
    role="img"
    aria-label={`${ahead} ahead, ${behind} behind ${from}`}
    title={`${ahead} ahead, ${behind} behind ${from}`}
    className="shrink-0 text-xs text-muted tabular-nums"
  >
    ↑{ahead} ↓{behind}
  </span>
)

const DOING = {
  Commit: 'Committing',
  Push: 'Pushing',
  Pull: 'Pulling',
  Fetch: 'Fetching',
  Stash: 'Stashing',
  Unstash: 'Applying',
  DropStash: 'Dropping',
  Update: 'Updating',
  Continue: 'Continuing',
  Abort: 'Aborting',
  ...BRANCH_DOING,
} as const

/** What git says while it works, and why it failed. */
const Progress = ({ place }: { readonly place: Place }) => {
  const { busy, result, run } = useSlowAction(place)
  const output = useRef<HTMLPreElement>(null)
  const failure =
    !busy && AsyncResult.isFailure(result) && !AsyncResult.isInterrupted(result) ? messageOf(result.cause) : null
  const said = failure ?? (AsyncResult.isSuccess(result) ? result.value.said.trim() : '')
  useEffect(() => {
    output.current?.scrollTo({ top: output.current.scrollHeight })
  }, [said])
  if (!busy && failure === null) return null
  return (
    <section aria-label="Git" className="border-t border-line px-3 py-2">
      <div className="flex items-center gap-2">
        <p role="status" className={`flex-1 ${failure === null ? 'text-muted' : 'text-bad'}`}>
          {failure === null
            ? `${AsyncResult.isSuccess(result) ? DOING[result.value.action] : 'Starting'}…`
            : 'Git refused'}
        </p>
        {busy ? (
          <button
            type="button"
            className="rounded border border-line px-2 text-xs leading-6 hover:bg-panel"
            onClick={() => run(Atom.Interrupt)}
          >
            Stop
          </button>
        ) : (
          <IconButton icon="close" label="Dismiss" onClick={() => run(Atom.Reset)} />
        )}
      </div>
      {said !== '' && (
        <pre ref={output} className="mt-1 max-h-40 overflow-y-auto font-mono text-xs wrap-anywhere whitespace-pre-wrap">
          {said}
        </pre>
      )}
    </section>
  )
}

const CommitBox = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const [message, setMessage] = useAtom(messageAtom(place))
  const [amend, setAmend] = useAtom(amendAtom(place))
  const { busy, run } = useSlowAction(place)
  const { groups, upstream } = repository
  const staged = groups.find(({ comparison }) => comparison._tag === 'Staged')
  const taken = staged ?? groups[0]
  const files = taken ? taken.files.length + taken.unlisted : 0
  const conflicts = groups.some((group) => group.files.some(({ status }) => status === 'conflicted'))
  const all = staged === undefined && files > 0
  const { dismiss, drafted, failure, stop, write, writing } = useDraft(commitDraftAtom(place))
  const blocked = busy || writing || conflicts || message.trim() === '' || (files === 0 && !amend)
  const commit = () => {
    if (blocked) return
    run({ _tag: 'Commit', message, amend: amend?.commit ?? null, all })
  }
  const toggle = () => {
    // The old message is there to change, but never in place of a new one.
    if (!amend && message.trim() === '') setMessage(repository.message)
    if (amend && message === amend.message) setMessage('')
    setAmend(amend ? null : { commit: repository.commit, message: repository.message })
  }
  const pushed = upstream !== null && upstream.ahead === 0
  return (
    <form
      aria-label="Commit"
      className="border-t border-line p-3"
      onSubmit={(event) => {
        event.preventDefault()
        commit()
      }}
    >
      <div className="flex items-start rounded-lg border border-line bg-panel has-focus-visible:outline-2 has-focus-visible:outline-accent">
        <textarea
          aria-label="Commit message"
          placeholder={writing ? 'Writing…' : 'Commit message'}
          // Not disabled, which would lose the focus.
          readOnly={busy || writing}
          className="field-sizing-content max-h-40 min-h-8.5 min-w-0 flex-1 resize-none bg-transparent py-1.5 pl-3 outline-none read-only:text-muted"
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return
            event.preventDefault()
            if (!event.repeat) commit()
          }}
        />
        <span className="p-1">
          <DraftButton
            command="Write commit message"
            writing={writing}
            disabled={busy || conflicts || (files === 0 && !amend)}
            onWrite={() => write({ amend: amend?.commit ?? null, all })}
            onStop={stop}
            onBack={
              drafted && drafted.before.trim() !== '' && drafted.written === message
                ? () => setMessage(drafted.before)
                : null
            }
          />
        </span>
      </div>
      <DraftFailure failure={failure} onDismiss={dismiss} />
      <div className="mt-1.5 flex items-center gap-2">
        <label className={`flex items-center gap-1.5 text-xs ${amend && pushed ? 'text-warn' : 'text-muted'}`}>
          <input
            type="checkbox"
            className="accent-accent"
            checked={amend !== null}
            disabled={busy || writing || repository.commit === null}
            onChange={toggle}
          />
          {amend && pushed ? 'Amend a pushed commit' : 'Amend'}
        </label>
        <button
          type="button"
          disabled={busy || writing || conflicts || files === 0 || amend !== null}
          title="Stash all changes, with the message as its name"
          className="ml-auto rounded-lg border border-line px-3 py-1 hover:bg-panel disabled:opacity-40"
          onClick={() => run({ _tag: 'Stash', name: message })}
        >
          Stash
        </button>
        <button
          type="submit"
          disabled={blocked}
          title={conflicts ? 'Solve and stage the conflicts first' : 'Commit ⌘⏎'}
          className="rounded-lg bg-accent px-3 py-1 text-bg disabled:opacity-40"
        >
          {amend ? 'Amend' : 'Commit'}
          {files > 0 && ` ${staged ? '' : 'all '}${files.toLocaleString('en')}`}
        </button>
      </div>
    </form>
  )
}

/** The comments that wait for the agent. */
const ReviewBar = ({ threadId, prefix }: { readonly threadId: ThreadId; readonly prefix: string }) => {
  const [all, setAll] = useAtom(reviewAtom(threadId))
  const hand = useHandToChat(threadId)
  const written = all.filter(isWritten)
  if (written.length === 0) return null
  const send = () => {
    hand(toMessage(written, prefix))
    setAll(NO_COMMENTS)
  }
  return (
    <div className="flex items-center gap-2 border-t border-line px-3 py-2">
      <span className="flex-1 text-xs text-muted">{count(written.length, 'comment')}</span>
      <button type="button" className="rounded border border-line px-2 py-0.5 text-xs hover:bg-panel" onClick={send}>
        Send to chat
      </button>
    </div>
  )
}

const SCOPES: Record<ChangesScope, { readonly name: string; readonly about?: string }> = {
  uncommitted: { name: 'Uncommitted' },
  turn: { name: 'Last turn', about: 'Since the newest message, also what you pulled or changed yourself' },
  branch: { name: 'Whole branch' },
  history: { name: 'History' },
}

const withoutConflicts = (groups: ReadonlyArray<Group>) =>
  groups
    .map((group) => ({ ...group, files: group.files.filter(({ status }) => status !== 'conflicted') }))
    .filter(({ files }) => files.length > 0)

/** Says so when what is shown may not all be this chat's work. */
const OthersHere = ({ place }: { readonly place: Place }) => {
  const workspace = useAtomValue(workspaceAtom)
  if (!AsyncResult.isSuccess(workspace) || place.threadId === null) return null
  const { threads } = workspace.value
  return sharing(threads, place.threadId).some((it) => !it.archived && !isUnused(it)) ? (
    <Note>Other chats may have changed files here too</Note>
  ) : null
}

const ChangeList = ({
  place,
  repository,
  scope,
}: {
  readonly place: Place
  readonly repository: Repository
  readonly scope: ChangesScope
}) => {
  const { base } = repository
  const conflicts = scope === 'uncommitted' ? conflictsIn(repository) : []
  const groups = conflicts.length > 0 ? withoutConflicts(repository.groups) : repository.groups
  return (
    <>
      <ConflictList place={place} paths={conflicts} />
      {groups.map((group) => (
        <Files
          key={group.comparison._tag}
          place={place}
          group={group}
          heading={groups.length > 1 || conflicts.length > 0}
        />
      ))}
      {groups.length + conflicts.length === 0 && (
        <p className="p-5 text-center text-muted">
          {scope === 'branch' && base === null
            ? 'Nothing to compare with'
            : scope === 'turn' && !repository.turnKept
              ? 'Nothing was kept for this message'
              : 'No changes'}
        </p>
      )}
      {scope === 'turn' && groups.length > 0 && <OthersHere place={place} />}
      {scope === 'uncommitted' && <Stashes place={place} />}
    </>
  )
}

/** Has the other agent review what is shown. */
const SecondOpinion = ({ place, base }: { readonly place: Place; readonly base: string | null }) => {
  const opinion = useSecondOpinion(place, base)
  const label = `Review with ${opinion?.name}`
  useAppCommands(opinion ? [{ id: 'second-opinion', title: label, run: () => void opinion.ask() }] : [])
  if (!opinion) return null
  return <IconButton icon="review" label={label} title={label} onClick={() => void opinion.ask()} />
}

const RepositoryView = ({
  place,
  repository,
  scope,
  setScope,
}: {
  readonly place: Place
  readonly repository: Repository
  readonly scope: ChangesScope
  readonly setScope: (scope: ChangesScope) => void
}) => {
  const { base, branch, commit, groups, prefix, stopped, upstream } = repository
  const { busy, run } = useSlowAction(place)
  const picked = useAtomValue(shownCommitAtom(place))
  const shown = picked && scope === (picked.isStash ? 'uncommitted' : 'history') ? picked : null
  const isSquashing = useAtomValue(squashingAtom(place)) !== null && scope === 'history' && !shown && !stopped
  const [only] = groups
  const conflicts = conflictsIn(repository)
  const wanted = useAtomValue(shownConflictAtom(place))
  const conflict =
    scope === 'uncommitted' && stopped && wanted !== null && conflicts.includes(wanted)
      ? { path: wanted, sides: stopped }
      : null
  const sync = [
    { title: 'Fetch', icon: 'refresh', disabled: busy, action: { _tag: 'Fetch' } },
    { title: 'Pull', icon: 'arrowDown', disabled: busy || upstream === null, action: { _tag: 'Pull' } },
    {
      title: 'Push',
      icon: 'arrowUp',
      disabled: busy || branch === null || commit === null || upstream?.ahead === 0,
      action: { _tag: 'Push' },
    },
  ] as const
  useAppCommands(
    sync.flatMap(({ action, disabled, title }) =>
      disabled ? [] : [{ id: `git-${title}` as const, run: () => run(action) }],
    ),
  )
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 pr-3 pl-3">
        <BranchMenu place={place} repository={repository} />
        {upstream && <DistanceText distance={upstream} />}
        <div className="ml-auto flex shrink-0">
          {sync.map(({ action, disabled, icon, title }) => (
            <IconButton
              key={title}
              icon={icon}
              label={title}
              title={title}
              disabled={disabled}
              onClick={() => run(action)}
            />
          ))}
        </div>
      </div>
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 border-b border-line pr-3 pb-1.5 pl-3">
        <div role="toolbar" aria-label="Show" className="flex shrink-0 rounded-md bg-panel p-0.5 text-xs">
          {(Object.keys(SCOPES) as ReadonlyArray<ChangesScope>).map((id) => (
            <button
              key={id}
              type="button"
              title={SCOPES[id].about}
              // Without a chat there are no turns.
              hidden={id === 'turn' && place.threadId === null}
              aria-pressed={scope === id}
              className="rounded px-2 py-0.5 text-muted aria-pressed:bg-line aria-pressed:text-text"
              onClick={() => setScope(id)}
            >
              {SCOPES[id].name}
            </button>
          ))}
        </div>
        {scope === 'branch' && base && (
          <>
            <span className="truncate text-xs text-muted">{base.from}</span>
            <DistanceText distance={base} />
          </>
        )}
        {scope === 'history' && !shown && <SquashButton place={place} repository={repository} />}
        {only && scope !== 'history' && !shown && conflicts.length === 0 && (
          <span className="ml-auto flex items-center gap-2">
            {groups.length === 1 && <Summary place={place} group={only} />}
            {scope !== 'turn' && (
              <SecondOpinion place={place} base={scope === 'branch' ? (base?.from ?? null) : null} />
            )}
          </span>
        )}
      </div>
      {stopped ? (
        <StoppedBar place={place} stopped={stopped} repository={repository} />
      ) : (
        <>
          <UpdateBar place={place} repository={repository} />
          <DivergedBar place={place} repository={repository} />
        </>
      )}
      {conflict && (
        <ConflictView
          key={conflict.path}
          place={place}
          path={conflict.path}
          sides={conflict.sides}
          prefix={prefix}
          next={conflicts.find((path) => path !== conflict.path) ?? null}
        />
      )}
      {shown && !conflict && (
        <div key={shown.commit} data-scroller className="min-h-0 flex-1 overflow-y-auto">
          <CommitView
            place={place}
            shown={shown}
            actions={<CommitActions place={place} commit={shown.commit} repository={repository} />}
          >
            {(group, name) => <Files key={name} place={place} group={group} heading name={name} />}
          </CommitView>
        </div>
      )}
      {isSquashing && <Squash place={place} repository={repository} />}
      {/* Hidden and not gone, so that it is still where it was scrolled to. */}
      <div
        key={scope}
        data-scroller
        className={`min-h-0 flex-1 overflow-y-auto ${shown || conflict || isSquashing ? 'hidden' : ''}`}
      >
        {scope === 'history' ? (
          <CommitList place={place} repository={repository} />
        ) : (
          <ChangeList place={place} repository={repository} scope={scope} />
        )}
      </div>
      {place.threadId && <ReviewBar threadId={place.threadId} prefix={prefix} />}
      <UndoBar place={place} repository={repository} />
      <BlockedBar place={place} />
      <Progress place={place} />
      {scope === 'uncommitted' && !shown && !conflict && (stopped === null || stopped.kind === 'apply') && (
        <CommitBox place={place} repository={repository} />
      )}
    </>
  )
}

export const ChangesPanel = ({ place }: { readonly place: Place }) => {
  const [wanted, setScope] = useAtom(scopeAtom)
  const scope = wanted === 'turn' && place.threadId === null ? 'uncommitted' : wanted
  const atom = changesAtoms[scope](place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  useFresh(refresh)
  if (AsyncResult.isFailure(result))
    return (
      <div className="space-y-2 p-5">
        <p className="text-bad">{messageOf(result.cause)}</p>
        <button type="button" className="rounded border border-line px-3 py-1 hover:bg-panel" onClick={refresh}>
          Try again
        </button>
      </div>
    )
  if (!AsyncResult.isSuccess(result)) return <Loading />
  if (result.value._tag === 'NoRepository') return <p className="p-5 text-muted">Not a git repository</p>
  return (
    <RepositoryView
      key={`${place.projectId} ${place.threadId}`}
      place={place}
      repository={result.value}
      scope={scope}
      setScope={setScope}
    />
  )
}
