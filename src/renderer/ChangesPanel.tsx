import { RegistryContext, useAtom, useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import {
  createContext,
  memo,
  type ReactNode,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { isActive, type Place, type ThreadId } from '../shared/domain.ts'
import { failureAsText } from '../shared/failure.ts'
import type { Finding } from '../shared/findings.ts'
import { isLast } from '../shared/generated.ts'
import {
  type ChangedFile,
  Commit,
  type Comparison,
  type Diff,
  type DiffSize,
  type Distance,
  diffSizeOf,
  endsInFiles,
  type Picture,
  type Repository,
  type Shown,
} from '../shared/rpc/git.ts'
import { AlsoLine } from './AlsoLine.tsx'
import { askToOpen } from './areas.ts'
import { askHere } from './askFrom.ts'
import { Boundary, NotShown } from './Boundary.tsx'
import { BlockedBar, DivergedBar, UndoBar } from './BranchBars.tsx'
import { BranchMenu } from './BranchMenu.tsx'
import { workspaceAtom } from './backend.ts'
import { BRANCH_DOING, squashingAtom } from './branches.ts'
import { usePassed } from './Care.tsx'
import { CommitActions } from './CommitActions.tsx'
import { ConflictView } from './ConflictView.tsx'
import { messageOf } from './call.ts'
import {
  countIn,
  editable,
  hasKey,
  type ListedGroup,
  listWith,
  matching,
  needsFilter,
  nextFile,
  openKey,
  pathsOf,
  type Spot,
  type Sum,
  spotIn,
  sumsOf,
} from './changedFiles.ts'
import {
  amendAtom,
  askedFileAtom,
  type ChangesScope,
  commentCountsAtom,
  commentsAtom,
  diffAtom,
  diffKey,
  enteringAtom,
  filtersAtom,
  messageAtom,
  movedAtom,
  movedKey,
  NO_COMMENTS,
  openFilesAtom,
  reviewAtom,
  scopeAtom,
  slowActionAtom,
  spotsAtom,
  useChangesAtom,
} from './changes.ts'
import { isUnused, sharing } from './chats.ts'
import { isCommand, useAppCommands } from './commands.ts'
import { shownConflictAtom } from './conflicts.ts'
import { DiffView, type Note as Noted, type Review } from './DiffView.tsx'
import { DraftButton, DraftFailure, useDraft } from './DraftButton.tsx'
import { commitDraftAtom } from './drafts.ts'
import { FindingBox } from './FindingBox.tsx'
import { folderAtom, placeInAtom, theirsAtom, unsavedInAtom } from './files/state.ts'
import { within } from './files/tabs.ts'
import { useBuffers } from './files/useBuffers.ts'
import { isFinishKey } from './finishKey.ts'
import { CommitList, CommitView, Stashes } from './History.tsx'
import { sizeOf } from './healthReport.ts'
import { commitAtom, type ShownCommit, shownCommitAtom, stashesAtom } from './history.ts'
import { Icon, IconButton } from './Icon.tsx'
import { openFile } from './openFile.ts'
import { isWritten, placeOfLines, type ReviewComment, toMessage, whereIn } from './review.ts'
import { type FoundAt, pathsFor } from './reviewFindings.ts'
import { useAskAbout } from './SideQuestion.tsx'
import { Squash, SquashButton } from './Squash.tsx'
import { ConflictList, StoppedBar, UpdateBar } from './StoppedBar.tsx'
import { useSecondOpinion } from './secondOpinion.ts'
import { useSeen, useVersions } from './seenFiles.ts'
import type { Step } from './steps.ts'
import { commentId, type Tour, tourAtom, useDropComment, useTour } from './tour.ts'
import { openedAtom, panelAtom } from './ui.ts'
import { isSame, useGit, useHandToChat, useRunning, useSlowAction } from './useGit.ts'
import { usePartActions } from './usePartActions.ts'
import { nameOf } from './worktrees.ts'

type Group = Repository['groups'][number]

const count = (number: number, one: string) => `${number.toLocaleString('en')} ${one}${number === 1 ? '' : 's'}`

/**
 * Reads again when the window gets the focus, when an agent finishes a turn and when git refuses something. Watching the
 * files can miss things.
 */
const useFresh = (place: Place, refresh: () => void) => {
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
  const slow = useAtomValue(slowActionAtom(place))
  const refused = AsyncResult.isFailure(slow) && !slow.waiting
  const wasRefused = useRef(refused)
  useEffect(() => {
    if (refused && !wasRefused.current) latest.current()
    wasRefused.current = refused
  }, [refused])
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

const useReview = (
  threadId: ThreadId | null,
  path: string,
  prefix: string,
  comparison: Comparison,
  ids: Extract<Diff, { _tag: 'Text' }>['ids'] | null,
): Review | null => {
  // Null for the files as they are.
  const commit = comparison._tag === 'InCommit' ? comparison.commit : null
  const [all, setAll] = useAtom(commentsAtom(threadId))
  const drop = useDropComment(threadId)
  const askAbout = useAskAbout()
  const tour = useTour(threadId)
  if (threadId === null) return null
  // Its own box says the same.
  const shown = tour && commentId(tour.card, tour.at)
  return {
    comments: all.filter((it) => it.path === path && (it.commit ?? null) === commit && it.id !== shown),
    file: ids?.after ?? null,
    base: comparison._tag === 'SinceBase' ? (ids?.before ?? null) : null,
    // From what is there by then: several may change before the next render.
    add: (comment) =>
      setAll((now) => [
        ...now,
        {
          ...comment,
          path,
          ...(commit !== null && { commit }),
          madeOn: comparison._tag,
          file: (comment.removed ? ids?.before : ids?.after) ?? null,
          id: crypto.randomUUID(),
          text: '',
        },
      ]),
    ask: (about) =>
      askAbout(threadId, placeOfLines({ ...about, path, ...(commit !== null && { commit }) }, prefix), about.quote),
    change: (id, change) => setAll((now) => now.map((it) => (it.id === id ? { ...it, ...change } : it))),
    remove: drop,
  }
}

/** The finding that the user is at, when it is in this file. */
const useNote = (threadId: ThreadId | null, path: string, comparison: Comparison): Noted | null => {
  const tour = useTour(threadId)
  const finding = tour?.findings[tour.at]
  if (!tour || !finding || tour.where?.listed?.key !== openKey(comparison, path)) return null
  const id = commentId(tour.card, tour.at)
  const draw = (spot: FoundAt | null) => (
    <FindingBox key={id} tour={tour} path={path} spot={spot} madeOn={comparison._tag} />
  )
  return { id, about: finding, draw }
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

const PictureOf = ({ name, picture: { size, url } }: { readonly name: string; readonly picture: Picture }) => {
  const [pixels, setPixels] = useState('')
  return (
    <figure className="min-w-0 text-xs text-muted">
      <img
        src={url}
        alt={name}
        className="max-h-80 max-w-full"
        onLoad={({ currentTarget: { naturalHeight, naturalWidth } }) =>
          setPixels(`${naturalWidth} × ${naturalHeight}, `)
        }
      />
      <figcaption className="mt-1">
        {name}: {pixels}
        {sizeOf(size)}
      </figcaption>
    </figure>
  )
}
const Pictures = ({ after, before }: Extract<Diff, { _tag: 'Image' }>) => (
  <div className="flex items-start gap-3 px-3 py-2">
    {before && <PictureOf name={after ? 'Before' : 'Deleted'} picture={before} />}
    {after && <PictureOf name={before ? 'After' : 'New'} picture={after} />}
  </div>
)

/** What to show instead of lines of what changed, null when there are any. */
const withoutLines = (diff: Diff) => {
  switch (diff._tag) {
    case 'Image':
      return <Pictures {...diff} />
    case 'Binary':
      return <Note>Binary file</Note>
    case 'TooLarge':
      return <Note>Larger than 1 MB</Note>
    case 'Submodule':
      return <pre className="overflow-x-auto px-3 py-2 font-mono text-xs">{diff.log.trim() || 'No new commit'}</pre>
    case 'Text': {
      const { after, before } = diff
      if (before === null && after === null) return <Note>No longer there</Note>
      const sameLines = before?.replace(/\r/g, '') === after?.replace(/\r/g, '')
      if (sameLines && before !== after) return <Note>Only line endings changed</Note>
      if ((before ?? '') !== (after ?? '')) return null
      return <Note>{before === null || after === null ? 'Empty file' : 'Same content'}</Note>
    }
  }
}

/** Goes from a file, by its `openKey`, to the next one or the one before. */
const Stepping = createContext<(key: string, step: Step) => void>(() => {})

const FileDiff = ({
  place,
  comparison,
  file,
  prefix,
  local,
}: {
  readonly place: Place
  readonly comparison: Comparison
  readonly file: ChangedFile
  readonly prefix: string
  /** Its path in the editor, null when it can't be opened there. */
  readonly local: string | null
}) => {
  const { from, path, submodule } = file
  const folder = useAtomValue(folderAtom(place))
  const atom = diffAtom(diffKey(place, folder, { comparison, from, path, submodule }))
  const result = useAtomValue(atom)
  useFresh(place, useAtomRefresh(atom))
  const diff = Option.getOrNull(AsyncResult.value(result))
  // By its content: what moved is found later than the diff, and may still be about the one before.
  const ids = diff?._tag === 'Text' ? diff.ids : null
  const movedIn = Option.getOrNull(AsyncResult.value(useAtomValue(movedAtom(movedKey(place, folder, comparison)))))
  const moved = movedIn?.find(({ after, before }) => before === ids?.before && after === ids?.after) ?? null
  const review = useReview(place.threadId, path, prefix, comparison, ids)
  const note = useNote(place.threadId, path, comparison)
  const { actions, ref } = usePartActions(place, comparison, file, diff)
  const key = openKey(comparison, path)
  const leave = useContext(Stepping)
  const [wanted, setWanted] = useAtom(enteringAtom(place))
  const entering = wanted?.key === key ? wanted.step : null
  const problem = AsyncResult.isFailure(result) && <Note>{messageOf(result.cause)}</Note>
  const instead = diff ? withoutLines(diff) : problem || <Loading />
  const isPassed = entering !== null && instead !== null && !AsyncResult.isInitial(result)
  useEffect(() => {
    if (isPassed) leave(key, entering)
  }, [isPassed])
  if (diff?._tag !== 'Text' || instead !== null)
    return (
      <>
        {diff && problem}
        {instead}
        {note && !AsyncResult.isInitial(result) && note.draw(null)}
      </>
    )
  const { after, before } = diff
  return (
    <div ref={ref}>
      {problem}
      <DiffView
        path={path}
        before={before}
        after={after}
        review={review}
        moved={moved}
        isFile={endsInFiles(comparison)}
        actions={actions}
        // What is staged can have other lines than the file.
        onOpen={local === null ? null : (line) => openFile(place, local, endsInFiles(comparison) ? line : undefined)}
        note={note}
        steps={{ entering, onEntered: () => setWanted(null), onLeave: (step) => leave(key, step) }}
      />
    </div>
  )
}

const FileRow = memo(
  ({
    place,
    comparison,
    file,
    prefix,
    comments,
    open,
    seen,
    pending,
    busy,
  }: {
    readonly place: Place
    readonly comparison: Comparison
    readonly file: ChangedFile
    readonly prefix: string
    /** How many wait. */
    readonly comments: number
    readonly open: boolean
    /** Whether the user had these changes open before. */
    readonly seen: boolean
    /** While git does something with this file. */
    readonly pending: boolean
    /** While git is at something else, which can take minutes. */
    readonly busy: boolean
  }) => {
    const git = useGit(place)
    const setOpen = useAtomSet(openFilesAtom(place))
    const { from, lines, path, status, submodule } = file
    const { color, letter } = STATUS[status]
    const local = editable(comparison, file, prefix)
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
      <li data-file={openKey(comparison, path)}>
        <div
          data-row
          aria-busy={pending}
          className={`flex h-7 items-center pr-3 hover:bg-panel ${open ? 'sticky top-0 z-10 border-b border-line bg-bg' : ''}`}
        >
          <button
            type="button"
            data-main
            aria-expanded={open}
            title={`${status[0]?.toUpperCase()}${status.slice(1)}: ${from === null ? '' : `${from} → `}${path}${seen ? ' (seen)' : ''}`}
            className="flex h-full min-w-0 flex-1 items-center gap-2 pl-3 text-left"
            onClick={toggle}
          >
            <Icon name="chevron" className={`text-muted ${open ? 'rotate-90' : ''}`} />
            <span className={`w-3 shrink-0 text-center font-mono text-xs font-semibold ${color}`}>{letter}</span>
            <span className="flex min-w-0 flex-1 items-baseline gap-2">
              <span className={`max-w-full shrink-0 truncate ${seen ? 'text-muted' : ''}`}>{path.slice(slash)}</span>
              <span className="truncate text-xs text-muted">{path.slice(0, Math.max(0, slash - 1))}</span>
            </span>
            {comments > 0 && (
              <span
                title={count(comments, 'comment')}
                className="flex shrink-0 items-center gap-0.5 text-xs text-accent"
              >
                <Icon name="chat" />
                {comments}
              </span>
            )}
            {lines && <Lines {...lines} />}
          </button>
          {local && (
            <IconButton icon="files" label={`Open ${path}`} title="Open" onClick={() => openFile(place, local)} />
          )}
          {comparison._tag === 'Unstaged' && discardable && (
            <IconButton
              icon={untracked ? 'trash' : 'undo'}
              label={`${untracked ? 'Move to Trash' : 'Discard'} ${path}`}
              title={untracked ? 'Move to Trash' : 'Discard'}
              disabled={busy}
              pending={pending}
              onClick={discard}
            />
          )}
          {comparison._tag === 'Unstaged' && (
            <IconButton
              icon="plus"
              label={`Stage ${path}`}
              title={status === 'conflicted' ? 'Solved: stage' : 'Stage'}
              disabled={busy}
              pending={pending}
              onClick={() => void git({ _tag: 'Stage', paths })}
            />
          )}
          {comparison._tag === 'Staged' && (
            <IconButton
              icon="minus"
              label={`Unstage ${path}`}
              title="Unstage"
              disabled={busy}
              pending={pending}
              onClick={() => void git({ _tag: 'Unstage', paths })}
            />
          )}
        </div>
        {open && (
          <div className="border-b border-line">
            <FileDiff place={place} comparison={comparison} file={file} prefix={prefix} local={local} />
          </div>
        )}
      </li>
    )
  },
  // Every time the list is read, all its files are new objects.
  (a, b) =>
    a.place === b.place &&
    a.open === b.open &&
    a.seen === b.seen &&
    a.pending === b.pending &&
    a.busy === b.busy &&
    a.prefix === b.prefix &&
    a.comments === b.comments &&
    JSON.stringify([a.comparison, a.file]) === JSON.stringify([b.comparison, b.file]),
)

/** The `openKey` of the file that the list goes to, which has to be drawn for that. */
const Wanted = createContext<string | null>(null)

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
  readonly prefix: string
  readonly counts: Readonly<Record<string, number>>
  readonly opened: ReadonlySet<string>
  readonly seen: ReadonlySet<string>
  readonly pending: ReadonlySet<string>
  readonly busy: boolean
}) => {
  const { busy, comparison, counts, opened, pending, place, prefix, seen } = of
  const [near, setNear] = useState(first)
  const wanted = useContext(Wanted)
  if (!near && files.some(({ path }) => openKey(comparison, path) === wanted)) setNear(true)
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
  if (!near) return <li ref={placeholder} aria-hidden="true" style={{ height: files.length * ROW_HEIGHT }} />
  return files.map((file) => (
    <FileRow
      key={file.path}
      place={place}
      comparison={comparison}
      file={file}
      prefix={prefix}
      comments={countIn(counts, comparison, file.path)}
      open={opened.has(openKey(comparison, file.path))}
      seen={seen.has(file.path)}
      pending={pending.has(file.path)}
      busy={busy}
    />
  ))
}

const SumText = ({ sum, isFiltered }: { readonly sum: Sum; readonly isFiltered: boolean }) => (
  <>
    <span className="shrink-0 text-xs text-muted">
      {isFiltered && `${sum.files.length.toLocaleString('en')} of `}
      {count(sum.total, 'file')}
    </span>
    {sum.lines && <Lines {...sum.lines} />}
  </>
)

/** How much a group is, without what nobody wrote, and what stages or unstages all that is listed of it. */
const Summary = ({ place, group }: { readonly place: Place; readonly group: ListedGroup }) => {
  const git = useGit(place)
  const running = useRunning(place)
  const { busy } = useSlowAction(place)
  const { comparison, files, unfiltered } = group
  const { own } = sumsOf(group)
  const [stage, unstage] = [
    { _tag: 'Stage', paths: unfiltered ? pathsOf(files) : null },
    { _tag: 'Unstage', paths: pathsOf(files) },
  ] as const
  const which = unfiltered ? files.length.toLocaleString('en') : 'all'
  return (
    <>
      <SumText sum={own} isFiltered={unfiltered !== undefined} />
      {comparison._tag === 'Unstaged' && (
        <IconButton
          icon="plus"
          label={`Stage ${which}`}
          title={`Stage ${which}`}
          disabled={busy || files.length === 0}
          pending={running.length > 0 && running.some(isSame(stage))}
          onClick={() => void git(stage)}
        />
      )}
      {comparison._tag === 'Staged' && (
        <IconButton
          icon="minus"
          label={`Unstage ${which}`}
          title={`Unstage ${which}`}
          disabled={busy || files.length === 0}
          pending={running.length > 0 && running.some(isSame(unstage))}
          onClick={() => void git(unstage)}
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
const GENERATED = 'Lockfiles and generated'
/** The files of one comparison. */
const Files = ({
  place,
  group,
  prefix,
  heading,
  name = GROUP_NAMES[group.comparison._tag],
}: {
  readonly place: Place
  readonly group: ListedGroup
  readonly prefix: string
  readonly heading: boolean
  readonly name?: string
}) => {
  const opened = useAtomValue(openFilesAtom(place))
  const seen = useSeen(place, group)
  const commentCounts = useAtomValue(commentCountsAtom(place.threadId))
  const counts = useMemo(() => JSON.parse(commentCounts), [commentCounts])
  const running = useRunning(place)
  const isStaged = group.comparison._tag === 'Staged'
  /** The files that git does something with in this list. */
  const pending = useMemo(
    () =>
      new Set(
        running.flatMap((action) =>
          isStaged !== (action._tag === 'Unstage') ? [] : 'path' in action ? [action.path] : (action.paths ?? []),
        ),
      ),
    [running, isStaged],
  )
  const { busy } = useSlowAction(place)
  const { comparison, unfiltered, unlisted } = group
  const { generated } = sumsOf(group)
  const own = group.files.filter((file) => !isLast(file))
  const last = group.files.filter(isLast)
  const rowsOf = (files: ReadonlyArray<ChangedFile>) => (
    <ul>
      {Array.from({ length: Math.ceil(files.length / ROWS_AT_ONCE) }, (_, part) => (
        <Rows
          key={part}
          files={files.slice(part * ROWS_AT_ONCE, (part + 1) * ROWS_AT_ONCE)}
          first={part === 0}
          place={place}
          comparison={comparison}
          prefix={prefix}
          counts={counts}
          opened={opened}
          seen={seen}
          pending={pending}
          busy={busy}
        />
      ))}
    </ul>
  )
  return (
    <section aria-label={name}>
      {heading && (
        <div className="flex h-8 items-center gap-2 border-t border-line pr-3 pl-3 first:border-t-0">
          <h3 className="flex-1 text-xs font-semibold">{name}</h3>
          <Summary place={place} group={group} />
        </div>
      )}
      {own.length > 0 && rowsOf(own)}
      {/* The same place without a heading, or an open diff would be made anew when files of the other kind come or go. */}
      {last.length > 0 && (
        <section aria-label={generated ? GENERATED : undefined}>
          {generated && (
            <div className="flex h-8 items-center gap-2 border-t border-line pr-3 pl-3">
              <h4 className="flex-1 text-xs text-muted">{GENERATED}</h4>
              <SumText sum={generated} isFiltered={unfiltered !== undefined} />
            </div>
          )}
          {rowsOf(last)}
        </section>
      )}
      {unlisted > 0 && (
        <Note>
          And {count(unlisted, 'more file')}
          {unfiltered && ', not filtered'}
        </Note>
      )}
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

const SendFailure = ({ text, threadId }: { readonly text: string; readonly threadId: ThreadId }) => {
  const hand = useHandToChat()
  return (
    <button
      type="button"
      className="rounded border border-line px-2 text-xs leading-6 hover:bg-panel"
      onClick={() => hand(threadId, text)}
    >
      Send to chat
    </button>
  )
}

/** What git says while it works, and why it failed. */
const Progress = ({ place }: { readonly place: Place }) => {
  const { busy, dismiss, isStopping, result, stop } = useSlowAction(place)
  const output = useRef<HTMLPreElement>(null)
  const failure =
    !busy && AsyncResult.isFailure(result) && !AsyncResult.isInterrupted(result) ? messageOf(result.cause) : null
  const said = failure ?? (AsyncResult.isSuccess(result) ? result.value.said.trim() : '')
  // A failure keeps what came before it.
  const last = Option.getOrNull(AsyncResult.value(result))
  const hasOutput = last !== null && last.said.trim() !== ''
  useEffect(() => {
    output.current?.scrollTo({ top: output.current.scrollHeight })
  }, [said])
  if (!busy && failure === null) return null
  return (
    <section
      aria-label="Git"
      className={`flex flex-col border-t border-line px-3 py-2 ${said === '' ? 'shrink-0' : 'min-h-16'}`}
    >
      <div className="flex items-center gap-2">
        <p role="status" className={`flex-1 ${failure === null ? 'text-muted' : 'text-bad'}`}>
          {failure === null
            ? `${AsyncResult.isSuccess(result) ? DOING[result.value.action] : 'Starting'}…`
            : 'Git refused'}
        </p>
        {busy ? (
          <button
            type="button"
            className="rounded border border-line px-2 text-xs leading-6 hover:bg-panel disabled:opacity-40"
            disabled={isStopping}
            onClick={stop}
          >
            {isStopping ? 'Stopping…' : 'Stop'}
          </button>
        ) : (
          <>
            {failure !== null && hasOutput && place.threadId && (
              <SendFailure text={failureAsText(DOING[last.action], failure)} threadId={place.threadId} />
            )}
            <IconButton icon="close" label="Dismiss" onClick={dismiss} />
          </>
        )}
      </div>
      {said !== '' && (
        <pre
          ref={output}
          className="mt-1 max-h-40 min-h-0 overflow-y-auto font-mono text-xs wrap-anywhere whitespace-pre-wrap"
        >
          {said}
        </pre>
      )}
    </section>
  )
}

const NO_FILES = { comparison: { _tag: 'Unstaged' }, files: [] } as const

const Passed = ({ place }: { readonly place: Place }) => {
  const { command, refresh } = usePassed(place)
  useFresh(place, refresh)
  if (command === null) return null
  return (
    <p title={`${command}\nWhat git ignores may have changed`} className="mb-2 text-xs text-muted">
      Check passed on this code
    </p>
  )
}

/** What a commit or stash leaves out, as it is only in the editor. */
const Unsaved = ({ place }: { readonly place: Place }) => {
  const registry = useContext(RegistryContext)
  const folder = useAtomValue(folderAtom(place))
  const paths = useAtomValue(unsavedInAtom(folder))
  const { saveAsUser } = useBuffers(place)
  const saveAll = async () => {
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    await Promise.all(paths.map(saveAsUser))
    // Which text stays is asked in the file itself.
    const asking = paths.find((path) => registry.get(theirsAtom(within(folder, path))))
    if (asking !== undefined && mayOpen()) openFile(place, asking)
  }
  if (paths.length === 0) return null
  return (
    <div className="mb-2 flex items-center gap-2 text-xs text-warn">
      <p title={paths.join('\n')}>
        {count(paths.length, 'file')} {paths.length === 1 ? 'has' : 'have'} unsaved text
      </p>
      <button
        type="button"
        className="rounded border border-line px-2 py-0.5 text-text hover:bg-panel"
        onClick={({ currentTarget }) => {
          // The button goes when all is saved.
          currentTarget.form?.querySelector('textarea')?.focus()
          void saveAll()
        }}
      >
        Save
      </button>
    </div>
  )
}

const CommitBox = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const [message, setMessage] = useAtom(messageAtom(place))
  const [amend, setAmend] = useAtom(amendAtom(useAtomValue(placeInAtom(place))))
  const { busy, run } = useSlowAction(place)
  const { groups, upstream } = repository
  const staged = groups.find(({ comparison }) => comparison._tag === 'Staged')
  const taken = staged ?? groups[0]
  const files = taken ? taken.files.length + taken.unlisted : 0
  const conflicts = groups.some((group) => group.files.some(({ status }) => status === 'conflicted'))
  // Not everything into a commit that is there already: that is hard to take apart again.
  const all = staged === undefined && files > 0 && amend === null
  const rewords = amend !== null && staged === undefined
  const isSame = rewords && message.trim() === amend.message
  const opened = useAtomValue(openFilesAtom(place))
  const [versions, refreshVersions] = useVersions(place, taken ?? NO_FILES)
  useFresh(place, refreshVersions)
  const registry = useContext(RegistryContext)
  const folder = useAtomValue(folderAtom(place))
  /** So that nothing goes in that came after this was drawn. */
  const shown = ({ comparison, files, unlisted }: Group): Shown => ({
    paths: unlisted > 0 ? null : files.flatMap(({ from, path }) => (from === null ? [path] : [from, path])),
    open: files.flatMap(({ from, path, submodule }) => {
      const key = openKey(comparison, path)
      if (!opened.has(key)) return []
      const of = diffKey(place, folder, { comparison, from, path, submodule })
      const diff = Option.getOrNull(AsyncResult.value(registry.get(diffAtom(of))))
      // The diff may be older than what is known of the file by now, above all when reading it failed.
      const version = diff && 'version' in diff ? diff.version : versions[key]
      return version === undefined ? [] : [{ path, from, version }]
    }),
  })
  const { dismiss, drafted, failure, stop, write, writing } = useDraft(commitDraftAtom(place))
  const blocked = busy || writing || conflicts || message.trim() === '' || isSame || (files === 0 && !amend)
  const commit = () => {
    if (blocked) return
    run({ _tag: 'Commit', message, amend: amend?.commit ?? null, all: all && taken ? shown(taken) : null })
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
      {/* With only a part staged, or only the message changed, a commit would have other code. */}
      {groups.length < 2 && !rewords && <Passed place={place} />}
      <Unsaved place={place} />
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
            if (!isFinishKey(event)) return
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
          onClick={({ currentTarget }) => {
            // There is nothing left to stash afterwards, so it stays disabled.
            currentTarget.form?.querySelector('textarea')?.focus()
            run({ _tag: 'Stash', name: message })
          }}
        >
          Stash
        </button>
        <button
          type="submit"
          disabled={blocked}
          title={
            conflicts
              ? 'Solve and stage the conflicts first'
              : isSame
                ? 'Change the message, or stage what should go in'
                : `${amend ? 'Amend' : 'Commit'} ⌘⏎`
          }
          className="rounded-lg bg-accent px-3 py-1 text-bg disabled:opacity-40"
        >
          {rewords ? 'Amend message' : amend ? 'Amend' : 'Commit'}
          {files > 0 && !rewords && ` ${staged ? '' : 'all '}${files.toLocaleString('en')}`}
        </button>
      </div>
    </form>
  )
}

/** What each list of changes has, that of `scope` first, and what shows a file in one of them. */
const useLists = (place: Place, scope: ChangesScope) => {
  const results = [
    [scope, useAtomValue(useChangesAtom(place, scope))],
    ['uncommitted', useAtomValue(useChangesAtom(place, 'uncommitted'))],
    ['branch', useAtomValue(useChangesAtom(place, 'branch'))],
  ] as const
  const lists = results.flatMap(([scope, result]) => {
    const value = Option.getOrNull(AsyncResult.value(result))
    return scope !== 'history' && value?._tag === 'Repository' ? [{ scope, groups: listed(value, scope) }] : []
  })
  const setOpen = useAtomSet(openFilesAtom(place))
  const setShown = useAtomSet(shownCommitAtom(place))
  const setConflict = useAtomSet(shownConflictAtom(place))
  const setScope = useAtomSet(scopeAtom)
  const [filters, setFilters] = useAtom(filtersAtom(place))
  const show = (at: { readonly scope: ChangesScope; readonly key: string; readonly shown?: ShownCommit }) => {
    setOpen((now) => new Set(now).add(at.key))
    setShown(at.shown ?? null)
    setConflict(null)
    setScope(at.scope)
    const groups = lists.find(({ scope }) => scope === at.scope)?.groups ?? []
    if (!hasKey(matching(groups, filters[at.scope] ?? ''), at.key)) setFilters({ ...filters, [at.scope]: '' })
  }
  return { lists, isRead: results.every(([, result]) => !AsyncResult.isInitial(result)), show }
}

/** The comments, each with where it is shown, also when its file is in no list any more. */
const WaitingComments = ({
  place,
  scope,
  comments,
  onRemove,
}: {
  readonly place: Place
  readonly scope: ChangesScope
  readonly comments: ReadonlyArray<ReviewComment>
  readonly onRemove: (id: string) => void
}) => {
  const { lists, show } = useLists(place, scope)
  const stashes = Option.getOrNull(AsyncResult.value(useAtomValue(stashesAtom(place)))) ?? []
  const setAsked = useAtomSet(askedFileAtom(place))
  const placeOfComment = ({ commit, madeOn, path }: ReviewComment) => {
    if (commit === undefined) return listWith(path, lists, madeOn)
    const isStash = stashes.some((stash) => stash.commit === commit)
    const shown = { commit: Commit.make(commit), isStash }
    return { scope: isStash ? 'uncommitted' : 'history', key: `${commit} ${path}`, shown } as const
  }
  return (
    <ul aria-label="Comments" className="max-h-40 overflow-y-auto pb-1">
      {comments.map((comment) => {
        const { id, line, path, text } = comment
        const where = whereIn(comment, line)
        const at = placeOfComment(comment)
        const name = `${nameOf(path) || 'Your request'}${where}`
        const about = (
          <>
            <span className="max-w-1/2 shrink-0 truncate">{name}</span>
            <span className="truncate text-muted">{text.trim().split('\n')[0]}</span>
          </>
        )
        const look = {
          title: `${path}${where}\n${text.trim()}`.trim(),
          className: 'flex h-full min-w-0 flex-1 items-center gap-2',
        }
        return (
          <li key={id} data-row className="flex h-7 items-center pr-3 pl-8 text-xs hover:bg-panel">
            {at ? (
              <button
                type="button"
                data-main
                {...look}
                onClick={() => {
                  show(at)
                  setAsked(at.key)
                }}
              >
                {about}
              </button>
            ) : (
              <span {...look}>{about}</span>
            )}
            <IconButton icon="trash" label={`Delete comment on ${name}`} title="Delete" onClick={() => onRemove(id)} />
          </li>
        )
      })}
    </ul>
  )
}

/** The comments that wait for the agent. */
const ReviewBar = ({
  place,
  threadId,
  prefix,
  scope,
}: {
  readonly place: Place
  readonly threadId: ThreadId
  readonly prefix: string
  readonly scope: ChangesScope
}) => {
  const [open, setOpen] = useState(false)
  const [all, setAll] = useAtom(reviewAtom(threadId))
  const drop = useDropComment(threadId)
  const hand = useHandToChat()
  const written = all.filter(isWritten)
  if (written.length === 0) return null
  const send = () => {
    hand(threadId, toMessage(written, prefix))
    setAll(NO_COMMENTS)
  }
  return (
    <div className="border-t border-line">
      <div data-row className="flex items-center gap-2 px-3 py-2">
        <button
          type="button"
          aria-expanded={open}
          className="flex flex-1 items-center gap-2 text-left text-xs text-muted"
          onClick={() => setOpen(!open)}
        >
          <Icon name="chevron" className={open ? 'rotate-90' : ''} />
          {count(written.length, 'comment')}
        </button>
        <button
          type="button"
          data-send-review
          className="rounded border border-line px-2 py-0.5 text-xs hover:bg-panel"
          onClick={send}
        >
          Send to chat
        </button>
      </div>
      {open && <WaitingComments place={place} scope={scope} comments={written} onRemove={drop} />}
    </div>
  )
}

/**
 * Finds the file of the finding that the user is at, and shows it, also when it goes from one list to another. The finding
 * itself is here when no list has its file.
 */
const TourHere = (props: {
  readonly place: Place
  readonly tour: Tour
  readonly prefix: string
  readonly scope: ChangesScope
}) => {
  const { place, prefix, scope, tour } = props
  const setTour = useAtomSet(tourAtom)
  const folder = useAtomValue(folderAtom(place))
  const { isRead, lists, show } = useLists(place, scope)
  const { code, file, line } = tour.findings[tour.at] as Finding
  const isWhole = line === null && code.trim() === ''
  const { where } = tour
  /** Whether its list still has it. Another list than the one on screen is left alone, or the user couldn't leave it. */
  const isThere = (listed: NonNullable<Tour['where']>['listed']) =>
    listed !== null &&
    (listed.scope !== scope || !isRead || lists.some((list) => list.scope === scope && hasKey(list.groups, listed.key)))
  useEffect(() => {
    // One that seems to be outside may only be in a list that is a moment old.
    if (where !== null && (isWhole || isThere(where.listed))) return
    const paths = pathsFor(file, prefix, folder)
    // What was reviewed is most likely what is shown. The lines of the files as they are count, not of what is staged.
    const found = [lists.filter((list) => list.scope === scope), lists].flatMap((lists) =>
      paths.flatMap((path) => {
        const at = listWith(path, lists, 'Unstaged')
        return at ? [{ ...at, path }] : []
      }),
    )[0]
    if (!found && (where?.listed === null || !isRead)) return
    if (found && !isWhole) show(found)
    setTour({ ...tour, where: { listed: isWhole || !found ? null : found, path: found?.path ?? paths[0] ?? file } })
  })
  if (where?.listed !== null) return null
  const id = commentId(tour.card, tour.at)
  return (
    <div className="max-h-1/2 shrink-0 overflow-y-auto">
      <FindingBox key={id} tour={tour} path={where.path} spot={null} madeOn={null} />
    </div>
  )
}

const SCOPES: Record<ChangesScope, { readonly name: string; readonly about?: string }> = {
  uncommitted: { name: 'Uncommitted' },
  turn: {
    name: 'Last turn',
    about: 'Since the last message that led to changes, also what you pulled or changed yourself',
  },
  branch: { name: 'Whole branch' },
  history: { name: 'History' },
}

/** What is in the list of a scope. Files with conflicts that wait for the user are above it. */
const listed = (repository: Repository, scope: ChangesScope) =>
  scope !== 'uncommitted' || repository.conflicts.length === 0
    ? repository.groups
    : repository.groups
        .map((group) => ({ ...group, files: group.files.filter(({ status }) => status !== 'conflicted') }))
        .filter(({ files }) => files.length > 0)

/** Says so when what is shown may not all be this chat's work. */
const OthersHere = ({ place }: { readonly place: Place }) => {
  const workspace = useAtomValue(workspaceAtom)
  if (!AsyncResult.isSuccess(workspace) || place.threadId === null) return null
  return sharing(workspace.value, place.threadId).some((it) => !it.archived && !isUnused(it)) ? (
    <Note>Other chats may have changed files here too</Note>
  ) : null
}

/** What usually comes after a commit. */
const NotPushed = ({ place, repository }: { readonly place: Place; readonly repository: Repository }) => {
  const { base, branch, unpushed } = repository
  const { busy, run } = useSlowAction(place)
  const setPanel = useAtomSet(panelAtom)
  const isMain = base === null || base.from === branch || base.from.replace(/^[^/]+\//, '') === branch
  const look = 'rounded border border-line px-2 py-0.5 text-text hover:bg-panel disabled:opacity-40'
  return (
    <fieldset
      aria-label="Not pushed"
      className="flex flex-wrap items-center justify-center gap-2 p-5 text-xs text-muted"
    >
      <span className="mr-1">{count(unpushed ?? 0, 'commit')} not pushed</span>
      {branch !== null && (
        <button type="button" disabled={busy} className={look} onClick={() => run({ _tag: 'Push', branch })}>
          Push
        </button>
      )}
      {!isMain && (
        <button type="button" className={look} onClick={() => setPanel('pullRequest')}>
          Pull request…
        </button>
      )}
    </fieldset>
  )
}

const FileFilter = ({ value, onChange }: { readonly value: string; readonly onChange: (value: string) => void }) => (
  <div className="shrink-0 border-b border-line px-3 py-1.5">
    <input
      data-row
      aria-label="Filter files"
      placeholder="Filter files"
      className="w-full rounded border border-line bg-bg px-2 py-0.5"
      value={value}
      onChange={({ target }) => onChange(target.value)}
      onKeyDown={({ key, nativeEvent }) => key === 'Escape' && !nativeEvent.isComposing && onChange('')}
    />
  </div>
)

const ChangeList = ({
  place,
  repository,
  groups,
  scope,
}: {
  readonly place: Place
  readonly repository: Repository
  readonly groups: ReadonlyArray<ListedGroup>
  readonly scope: ChangesScope
}) => {
  const { base, stopped, unpushed } = repository
  const canPush = scope === 'uncommitted' && !stopped && !!unpushed
  const conflicts = scope === 'uncommitted' ? repository.conflicts : []
  return (
    <>
      <ConflictList place={place} paths={conflicts} />
      {groups.map((group) => (
        <Files
          key={group.comparison._tag}
          place={place}
          group={group}
          prefix={repository.prefix}
          heading={groups.length > 1 || conflicts.length > 0}
        />
      ))}
      {groups.length > 0 && groups.every(({ files }) => files.length === 0) && (
        <p className="p-5 text-center text-muted">No file matches.</p>
      )}
      {groups.length + conflicts.length === 0 &&
        (canPush ? (
          <NotPushed place={place} repository={repository} />
        ) : (
          <p className="p-5 text-center text-muted">
            {scope === 'branch' && base === null
              ? 'Nothing to compare with'
              : scope === 'turn' && repository.turn === null
                ? 'Nothing was kept for this message'
                : 'No changes'}
          </p>
        ))}
      {scope === 'turn' && groups.length > 0 && <OthersHere place={place} />}
      {scope === 'uncommitted' && <Stashes place={place} />}
    </>
  )
}

/** How long nothing moves before all diffs seem to be read. */
const SETTLING = 3_000

/** The files that are drawn in a list, with how far each begins above its top. */
const spotsOf = (list: HTMLElement): ReadonlyArray<Spot> => {
  const { top } = list.getBoundingClientRect()
  return [...list.querySelectorAll<HTMLElement>('[data-file]')].map((row) => ({
    key: row.dataset.file ?? '',
    offset: top - row.getBoundingClientRect().top,
  }))
}

/** What has files in it. It goes to one that is asked for. */
const Scroller = ({
  place,
  scope,
  groups,
  hidden = false,
  children,
}: {
  readonly place: Place
  /** Where to start from where the user left it. Null for a commit, which starts at the top. */
  readonly scope: ChangesScope | null
  readonly groups: ReadonlyArray<Group>
  readonly hidden?: boolean
  readonly children: ReactNode
}) => {
  const registry = useContext(RegistryContext)
  const scroller = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [aim, setAim] = useState<Spot | null>(() => (scope && registry.get(spotsAtom(place))[scope]) ?? null)
  // The first list can still be the one from before.
  const target = spotIn(groups, aim)
  const latest = useRef(target)
  latest.current = target
  /** Whether it is still on the way there. */
  const going = useRef(aim !== null)
  const isTouched = useRef(false)
  const setOpen = useAtomSet(openFilesAtom(place))
  const [entering, setEntering] = useAtom(enteringAtom(place))
  const tour = useTour(place.threadId)
  const enter = (key: string | null, step: Step) => {
    if (key !== null) setOpen((now) => new Set(now).add(key))
    setEntering(key === null ? null : { key, step })
  }
  const latestGroups = useRef(groups)
  latestGroups.current = groups
  /** Where the files are before this is drawn, from the one at the top on. */
  const seen = useRef<ReadonlyArray<Spot>>([])
  const drawn = scroller.current && scroller.current.scrollTop > 0 ? spotsOf(scroller.current) : []
  seen.current = drawn.slice(
    Math.max(
      0,
      drawn.findLastIndex(({ offset }) => offset >= 0),
    ),
  )
  // An agent that writes files above must not move what the user reads. Not every such change is one that Chromium
  // makes up for by itself.
  useLayoutEffect(() => {
    const list = scroller.current
    if (!list || going.current || seen.current.length === 0) return
    const now = new Map(spotsOf(list).map(({ key, offset }) => [key, offset]))
    const kept = seen.current.find(({ key }) => now.has(key))
    if (kept) list.scrollTop += kept.offset - (now.get(kept.key) ?? kept.offset)
  })
  const [leave] = useState(() => (key: string, step: Step) => enter(nextFile(latestGroups.current, key, step), step))
  const go = useRef(() => {})
  const stop = () => {
    going.current = false
    isTouched.current = true
  }
  useLayoutEffect(() => {
    const [list, inside] = [scroller.current, content.current]
    if (!list || !inside) return
    const rows = () => [...list.querySelectorAll<HTMLElement>('[data-file]')]
    const above = (row: HTMLElement) => list.getBoundingClientRect().top - row.getBoundingClientRect().top
    let settling: ReturnType<typeof setTimeout> | undefined
    go.current = () => {
      if (!going.current) return
      clearTimeout(settling)
      settling = setTimeout(() => {
        going.current = false
      }, SETTLING)
      const target = latest.current
      const row = target && rows().find((row) => row.dataset.file === target.key)
      if (row) list.scrollTop += target.offset - above(row)
    }
    const observer = new ResizeObserver(() => go.current())
    observer.observe(inside)
    // Never against the user.
    for (const by of ['wheel', 'pointerdown', 'keydown', 'focusin']) list.addEventListener(by, stop, { passive: true })
    list.addEventListener('keydown', (event) => {
      const step = isCommand(event, 'next-change') ? 1 : isCommand(event, 'previous-change') ? -1 : null
      const row = event.target instanceof Element ? event.target.closest('[data-row]') : null
      const key = row?.closest('[data-file]')?.getAttribute('data-file')
      if (step === null || !key) return
      event.preventDefault()
      if (step === 1) enter(key, step)
      else leave(key, step)
    })
    return () => {
      observer.disconnect()
      clearTimeout(settling)
      // Behind a commit or a tall terminal nothing has a place.
      if (scope === null || list.clientHeight === 0) return
      const row = rows().findLast((row) => above(row) >= 0) ?? rows()[0]
      const here = list.scrollTop > 0 && row?.dataset.file ? { key: row.dataset.file, offset: above(row) } : null
      registry.update(spotsAtom(place), (spots) => ({ ...spots, [scope]: going.current ? latest.current : here }))
    }
  }, [])
  // Again when the file is gone from a list that came late, unless the user went on from there.
  useLayoutEffect(() => {
    if (aim === null || isTouched.current) return
    going.current = true
    go.current()
  }, [aim, target?.key])
  const [asked, setAsked] = useAtom(askedFileAtom(place))
  useEffect(() => {
    if (asked === null || hidden) return
    setAsked(null)
    isTouched.current = false
    setAim({ key: asked, offset: 0 })
    // In a low window the panel around it scrolls too.
    scroller.current?.scrollIntoView({ block: 'nearest' })
  }, [asked, hidden])
  return (
    <div
      ref={scroller}
      data-scroller
      // Hidden and not gone, so that it is still where it was scrolled to.
      className={`min-h-21 flex-1 overflow-y-auto ${hidden ? 'hidden' : ''}`}
    >
      <div ref={content}>
        <Stepping value={leave}>
          <Wanted value={entering?.key ?? tour?.where?.listed?.key ?? target?.key ?? null}>{children}</Wanted>
        </Stepping>
      </div>
    </div>
  )
}

const CommitFiles = ({
  place,
  shown,
  repository,
}: {
  readonly place: Place
  readonly shown: ShownCommit
  readonly repository: Repository
}) => {
  const result = useAtomValue(commitAtom(place, shown))
  return (
    <Scroller place={place} scope={null} groups={AsyncResult.isSuccess(result) ? result.value.groups : []}>
      <CommitView
        place={place}
        shown={shown}
        actions={<CommitActions place={place} commit={shown.commit} repository={repository} />}
      >
        {(group, name) => (
          <Files key={name} place={place} group={group} prefix={repository.prefix} heading name={name} />
        )}
      </CommitView>
    </Scroller>
  )
}

/** Has the other agent review what is shown. */
const SecondOpinion = ({
  place,
  base,
  size,
}: {
  readonly place: Place
  readonly base: string | null
  readonly size: DiffSize
}) => {
  const opinion = useSecondOpinion(place, base, size)
  const { again, anew } = opinion ?? { again: null, anew: null }
  const label = again ? `Review again with ${again.name}` : `Review with ${anew?.name}`
  const run = () => void (again ?? anew)?.ask()
  useAppCommands([
    ...(again || anew ? [{ id: 'second-opinion', title: label, run } as const] : []),
    ...(again && anew
      ? [{ id: 'new-review', title: `New review with ${anew.name}`, run: () => void anew.ask() } as const]
      : []),
  ])
  if (!again && !anew) return null
  return <IconButton icon="review" label={label} title={label} onClick={run} />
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
  const { base, branch, commit, conflicts, groups, prefix, stopped, upstream } = repository
  const folder = useAtomValue(folderAtom(place))
  const { busy, run } = useSlowAction(place)
  const [picked, setPicked] = useAtom(shownCommitAtom(place))
  const shown = picked && scope === (picked.isStash ? 'uncommitted' : 'history') ? picked : null
  const isSquashing = useAtomValue(squashingAtom(place)) !== null && scope === 'history' && !shown && !stopped
  const [filters, setFilters] = useAtom(filtersAtom(place))
  const filter = filters[scope] ?? ''
  const setFilter = (value: string) => setFilters((now) => ({ ...now, [scope]: value }))
  const all = listed(repository, scope)
  const isFilterable = scope !== 'history' && needsFilter(all)
  // Unseen, it would hide files once there are many again.
  useEffect(() => {
    if (!isFilterable && filter !== '') setFilter('')
  }, [isFilterable, filter])
  const found = matching(all, filter)
  const tour = useTour(place.threadId)
  const isReviewable = scope !== 'history' && !shown && conflicts.length === 0
  /** The files that are listed. The first of two groups when some are staged. */
  const reviewed = isReviewable ? found[0] : undefined
  const wanted = useAtomValue(shownConflictAtom(place))
  const conflict =
    scope === 'uncommitted' && stopped && wanted !== null && conflicts.includes(wanted)
      ? { path: wanted, sides: stopped }
      : null
  const showConflicts = () => {
    if (picked?.isStash) setPicked(null)
    setScope('uncommitted')
  }
  const sync = [
    { title: 'Fetch', icon: 'refresh', disabled: busy, action: { _tag: 'Fetch' } },
    { title: 'Pull', icon: 'arrowDown', disabled: busy || upstream === null, action: { _tag: 'Pull' } },
    {
      title: 'Push',
      icon: 'arrowUp',
      disabled: busy || commit === null || upstream?.ahead === 0,
      action: branch === null ? null : ({ _tag: 'Push', branch } as const),
    },
  ] as const
  useAppCommands(
    sync.flatMap(({ action, disabled, title }) =>
      disabled || !action ? [] : [{ id: `git-${title}` as const, run: () => run(action) }],
    ),
  )
  return (
    <>
      <div className="flex h-9 shrink-0 items-center gap-2 pr-3 pl-3">
        <BranchMenu place={place} repository={repository} />
        {upstream && <DistanceText distance={upstream} />}
        <div className="ml-auto flex shrink-0">
          {isReviewable && scope !== 'turn' && (
            <SecondOpinion
              place={place}
              base={scope === 'branch' ? (base?.from ?? null) : null}
              size={diffSizeOf(all)}
            />
          )}
          {sync.map(({ action, disabled, icon, title }) => (
            <IconButton
              key={title}
              icon={icon}
              label={title}
              title={title}
              disabled={disabled || !action}
              onClick={() => action && run(action)}
            />
          ))}
        </div>
      </div>
      <div className="flex min-h-9 shrink-0 flex-wrap items-center gap-x-2 border-b border-line pr-3 pb-1.5 pl-3">
        <div role="toolbar" aria-label="Show" className="flex min-w-0 flex-wrap rounded-md bg-panel p-0.5 text-xs">
          {(Object.keys(SCOPES) as ReadonlyArray<ChangesScope>).map((id) => (
            <button
              key={id}
              type="button"
              title={SCOPES[id].about}
              // Without a chat there are no turns.
              hidden={id === 'turn' && place.threadId === null}
              aria-pressed={scope === id}
              className="rounded px-2 py-0.5 text-muted aria-pressed:bg-line aria-pressed:text-text"
              onClick={() => (scope === id && shown ? setPicked(null) : setScope(id))}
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
        {reviewed && groups.length === 1 && (
          <span className="ml-auto flex items-center gap-2">
            <Summary place={place} group={reviewed} />
          </span>
        )}
      </div>
      {stopped ? (
        <StoppedBar
          place={place}
          stopped={stopped}
          repository={repository}
          onShow={scope === 'uncommitted' && !shown ? null : showConflicts}
        />
      ) : (
        <>
          <UpdateBar place={place} repository={repository} />
          <DivergedBar place={place} repository={repository} />
        </>
      )}
      {place.threadId && scope !== 'history' && !shown && !conflict && (
        <AlsoLine
          threadId={place.threadId}
          top={prefix === '' ? folder : folder.slice(0, -prefix.length)}
          isTurn={scope === 'turn'}
          turn={repository.turn}
        />
      )}
      <Boundary of={`${scope} ${shown?.commit} ${conflict?.path}`} instead={(why) => <NotShown why={why} />}>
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
        {shown && !conflict && <CommitFiles key={shown.commit} place={place} shown={shown} repository={repository} />}
        {isSquashing && <Squash place={place} repository={repository} />}
        {isFilterable && !shown && !conflict && <FileFilter value={filter} onChange={setFilter} />}
        <Scroller
          key={scope}
          place={place}
          scope={scope}
          groups={found}
          hidden={shown !== null || conflict !== null || isSquashing}
        >
          {scope === 'history' ? (
            <CommitList place={place} repository={repository} />
          ) : (
            <ChangeList place={place} repository={repository} groups={found} scope={scope} />
          )}
        </Scroller>
      </Boundary>
      {tour && <TourHere place={place} tour={tour} prefix={prefix} scope={scope} />}
      {place.threadId && <ReviewBar place={place} threadId={place.threadId} prefix={prefix} scope={scope} />}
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
  const folder = useAtomValue(folderAtom(place))
  const atom = useChangesAtom(place, scope)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  useFresh(place, refresh)
  const problem = AsyncResult.isFailure(result) ? messageOf(result.cause) : null
  const known = Option.getOrNull(AsyncResult.value(result))
  const tour = useTour(place.threadId)
  // The chat has it as well, but isn't there while a comparison is.
  useAppCommands([{ id: 'side-question', when: () => Boolean(askHere()), keysOnly: true, run: () => askHere()?.() }])
  return (
    <>
      {/* What was read before stays, below why there is nothing newer. */}
      {problem !== null && (
        <div className="flex shrink-0 items-center border-b border-line pr-3">
          <p className="min-w-0 flex-1 px-3 py-2 text-xs wrap-anywhere text-bad">{problem}</p>
          <IconButton icon="refresh" label="Try again" title="Try again" onClick={refresh} />
        </div>
      )}
      {known?._tag === 'Repository' && (
        <RepositoryView
          key={`${place.projectId} ${place.threadId} ${folder}`}
          place={place}
          repository={known}
          scope={scope}
          setScope={setScope}
        />
      )}
      {known?._tag === 'NoRepository' && (
        <>
          {place.threadId && <AlsoLine threadId={place.threadId} top={folder} isTurn={scope === 'turn'} turn={null} />}
          <p className="p-5 text-muted">Not a git repository</p>
          {tour && <TourHere place={place} tour={tour} prefix="" scope={scope} />}
          {place.threadId && <ReviewBar place={place} threadId={place.threadId} prefix="" scope={scope} />}
        </>
      )}
      {known === null && problem === null && <Loading />}
    </>
  )
}
