import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Effect } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { Fragment, type KeyboardEvent, type ReactNode, useEffect, useMemo, useState } from 'react'
import { askToAddress, askToFix } from '../shared/asks.ts'
import type { Place, ThreadId } from '../shared/domain.ts'
import {
  botsIn,
  type Check,
  type Comment,
  linesOf,
  type MergeMethod,
  notInIt,
  type PullRequest,
  type PullRequestAction,
  type ReviewThread,
  runsTooLong,
} from '../shared/pullRequest.ts'
import { askForFocus } from './areas.ts'
import { useUndisturbed } from './branches.ts'
import { LookAfter, useLookedAfter } from './Care.tsx'
import { useCall } from './call.ts'
import { commentsAtom, scopeAtom, useChangesAtom } from './changes.ts'
import { Diff } from './Diff.tsx'
import { FinishChat } from './FinishChat.tsx'
import { FileLink } from './files/FileLink.tsx'
import { isFinishKey } from './finishKey.ts'
import { Icon, IconButton, type IconName } from './Icon.tsx'
import { PlainSelect } from './PlainSelect.tsx'
import { Prose } from './Prose.tsx'
import { answeringAtom, replyAtom, replyingAtom, reviewAtom, sendingAtom } from './pullRequestAtoms.ts'
import { ago, duration, textOfHtml } from './pullRequests.ts'
import { forPullRequest, toLineComment, whereIn } from './review.ts'
import { useReviewInNewChat } from './reviewInNewChat.ts'
import { TicketLink } from './TicketLink.tsx'
import { openedThreadAtom, panelAtom } from './ui.ts'
import { useSlowAction } from './useGit.ts'

const BUTTON = 'shrink-0 rounded border border-line px-2 py-0.5 text-xs hover:bg-panel disabled:opacity-50'
const HTML = [textOfHtml]

const STATE: Readonly<Record<PullRequest['state'], { readonly name: string; readonly className: string }>> = {
  draft: { name: 'Draft', className: 'text-muted' },
  open: { name: 'Open', className: 'text-accent' },
  merged: { name: 'Merged', className: 'text-text' },
  closed: { name: 'Closed', className: 'text-bad' },
}
const REVIEW = { approved: 'Approved', changesRequested: 'Changes requested', required: 'Needs a review' }
const REVIEWER = { requested: 'asked', approved: 'approved', changesRequested: 'wants changes', commented: 'commented' }
const METHODS: Readonly<Record<MergeMethod, string>> = { squash: 'Squash', merge: 'Merge commit', rebase: 'Rebase' }
const CHECK: Readonly<Record<Check['state'], { readonly icon: IconName; readonly className: string }>> = {
  failing: { icon: 'close', className: 'text-bad' },
  running: { icon: 'dot', className: 'text-warn' },
  passed: { icon: 'check', className: 'text-muted' },
  skipped: { icon: 'dot', className: 'text-muted' },
}

/** Why it can't be merged now, or what to know before. */
const mergeNote = ({ autoMerge, base, mergeability, state }: PullRequest, canMergeLater: boolean) => {
  if (autoMerge === 'on') return 'Merges by itself when ready'
  switch (mergeability) {
    case 'ready':
      return null
    case 'unstable':
      return 'Not all checks have passed'
    case 'checking':
      return 'GitHub is checking for conflicts'
    case 'conflicts':
      return `Conflicts with ${base}`
    case 'behind':
      return `Behind ${base}`
    case 'blocked':
      // To GitHub, being a draft is a reason too.
      return state === 'draft' || canMergeLater ? null : 'Waits for checks or reviews'
    case 'queued':
      return 'In the merge queue'
  }
}

/** Fetches what is new in the base, and shows the changes, which then offer to bring that in. */
const UpdateButton = ({ place, into }: { readonly place: Place; readonly into: string }) => {
  const changes = useAtomValue(useChangesAtom(place, 'uncommitted'))
  const { busy, run } = useSlowAction(place)
  const setScope = useAtomSet(scopeAtom)
  const setPanel = useAtomSet(panelAtom)
  const repository = AsyncResult.isSuccess(changes) && changes.value._tag === 'Repository' ? changes.value : null
  // Fetching asks the branch's own remote, and the offer is about the base that this folder has.
  const remote = repository?.upstream?.from.split('/', 1)[0]
  if (!remote || repository?.base?.from !== `${remote}/${into}`) return null
  return (
    <button
      type="button"
      className={BUTTON}
      disabled={busy}
      onClick={() => {
        void run({ _tag: 'Fetch' })
        setScope('uncommitted')
        setPanel('changes')
      }}
    >
      Update…
    </button>
  )
}

const Section = (props: {
  readonly name: string
  readonly count?: number
  readonly action?: ReactNode
  readonly children: ReactNode
}) => (
  <section aria-label={props.name} className="space-y-2 border-t border-line px-5 py-3">
    <div className="flex min-h-6 items-center gap-2">
      <h4 className="font-semibold">{props.name}</h4>
      <span className="flex-1 text-xs text-muted">{props.count}</span>
      {props.action}
    </div>
    {props.children}
  </section>
)

/** Puts something in the chat's message box, and says so: the box may be out of sight. */
const AskButton = (props: { readonly label: string; readonly name: string; readonly ask: () => Promise<boolean> }) => {
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  const onClick = async () => {
    setState('busy')
    const done = await props.ask()
    setState(done ? 'done' : 'idle')
    if (done) setTimeout(setState, 2_500, 'idle')
  }
  return (
    <button
      type="button"
      className={BUTTON}
      aria-label={state === 'idle' ? props.name : undefined}
      title="Puts it in your message"
      disabled={state !== 'idle'}
      onClick={onClick}
    >
      {{ idle: props.label, busy: 'Reading…', done: 'In your message' }[state]}
    </button>
  )
}

/** `9m`, or `40s`. */
const usually = (time: number) => (time < 60_000 ? duration(time) : duration(time).replace(/m \d+s$/, 'm'))
const CheckRow = (props: { readonly check: Check; readonly fix: (() => Promise<boolean>) | null }) => {
  const { completedAt, name, startedAt, state, url } = props.check
  const { className, icon } = CHECK[state]
  const took = startedAt === null ? null : completedAt === null ? null : completedAt - startedAt
  return (
    <li data-row className="flex min-h-7 items-center gap-2">
      <Icon name={icon} className={className} />
      {url === null ? (
        <span className="min-w-0 flex-1 truncate">{name}</span>
      ) : (
        <a
          href={url}
          target="_blank"
          rel="noreferrer"
          className="min-w-0 flex-1 truncate hover:underline"
          title={`${name}, on the web`}
        >
          {name}
        </a>
      )}
      <span className="shrink-0 text-xs text-muted">
        {state === 'skipped'
          ? 'skipped'
          : state === 'running'
            ? startedAt === null
              ? 'waiting'
              : `for ${duration(Date.now() - startedAt)}${runsTooLong(props.check, Date.now()) ? `, usually ${usually(props.check.usual)}` : ''}`
            : took !== null && duration(took)}
      </span>
      {props.fix && <AskButton label="Fix" name={`Fix ${name}`} ask={props.fix} />}
    </li>
  )
}

const CommentView = ({
  comment: { at, author, body },
  verdict,
}: {
  readonly comment: Comment
  readonly verdict?: string | undefined
}) => (
  <article aria-label={`${author}, ${ago(at)}`} className="space-y-1">
    <p className="text-xs text-muted">
      <span className="font-semibold text-text">{author}</span> {verdict && `${verdict} `}
      {ago(at)}
    </p>
    <Prose text={body} plugins={HTML} />
  </article>
)

const MoreOnGitHub = (props: { readonly url: string; readonly children: string }) => (
  <a className="block text-xs text-accent" href={props.url} target="_blank" rel="noreferrer">
    {props.children} on GitHub
  </a>
)

const Thread = (props: {
  readonly thread: ReviewThread
  /** Then it is only here for the answer that the user has begun. */
  readonly isResolved: boolean
  /** Of the pull request. */
  readonly url: string
  /** Whether the files of the pull request are those of the chat. */
  readonly isHere: boolean
  /** While what came of the user's last step isn't known. */
  readonly isSettling: boolean
  readonly address: (() => Promise<boolean>) | null
  readonly act: (action: PullRequestAction) => Promise<boolean>
}) => {
  const { thread } = props
  const lines = linesOf(thread)
  const where = lines === null ? thread.path : `${thread.path}:${lines}${thread.removed ? ' (removed)' : ''}`
  const slash = thread.path.lastIndexOf('/') + 1
  const name = where.slice(slash)
  const [reply, setReply] = useAtom(replyAtom(thread.id))
  /** Whether the user has just asked for it. One from before must not take the focus. */
  const [isNew, setNew] = useState(false)
  const [isReplying, setReplying] = useAtom(replyingAtom(thread.id))
  const [isResolving, setResolving] = useState(false)
  const busy = isReplying || isResolving
  const lastComment = thread.comments.at(-1)?.id ?? null
  const send = async () => {
    if (busy || !reply?.trim()) return
    setReplying(true)
    const done = await props.act({ _tag: 'Reply', reviewThread: thread.id, lastComment, body: reply })
    if (done) setReply(null)
    setReplying(false)
  }
  const resolve = async () => {
    setResolving(true)
    await props.act({ _tag: 'Resolve', reviewThread: thread.id, lastComment })
    setResolving(false)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return
    // Held down, it would try again and again when GitHub refuses.
    if (isFinishKey(event)) event.repeat || void send()
    else if (event.key === 'Escape' && reply?.trim() === '') setReply(null)
    else return
    event.preventDefault()
  }
  return (
    <li aria-label={where} className="rounded-lg border border-line">
      <div className="flex min-h-9 items-center gap-2 border-b border-line px-3 text-xs">
        <span className="flex min-w-0 flex-1 items-baseline gap-2" title={where}>
          <code className="max-w-full shrink-0 truncate font-mono">
            {props.isHere && !thread.outdated && !thread.removed ? (
              <FileLink text={where} className="block max-w-full truncate">
                {name}
              </FileLink>
            ) : (
              name
            )}
          </code>
          <span className="truncate text-muted">{thread.path.slice(0, Math.max(0, slash - 1))}</span>
        </span>
        {(props.isResolved || thread.outdated) && (
          <span className="text-muted">{props.isResolved ? 'resolved' : 'outdated'}</span>
        )}
        {props.address && <AskButton label="Address" name={`Address ${where}`} ask={props.address} />}
      </div>
      {thread.code !== '' && (
        <Diff kind="part" diff={thread.code} className="border-b border-line bg-panel px-3 py-1.5" />
      )}
      <div className="space-y-3 px-3 py-2">
        {thread.comments.map((comment, index) => (
          <Fragment key={comment.id}>
            <CommentView comment={comment} />
            {index === 0 && thread.leftOut > 0 && (
              <MoreOnGitHub url={props.url}>{`${thread.leftOut} more`}</MoreOnGitHub>
            )}
          </Fragment>
        ))}
        {reply !== null && (
          <textarea
            // biome-ignore lint/a11y/noAutofocus: only when the user has just asked for it.
            autoFocus={isNew}
            aria-label="Your reply"
            // Not disabled, which would lose the focus.
            readOnly={busy}
            className="field-sizing-content max-h-60 min-h-16 w-full resize-none rounded-lg border border-line bg-panel px-3 py-2"
            value={reply}
            onChange={({ target }) => setReply(target.value)}
            onKeyDown={onKeyDown}
          />
        )}
        <div className="flex gap-2">
          {reply !== null ? (
            <>
              <button type="button" className={BUTTON} disabled={busy || reply.trim() === ''} title="⌘⏎" onClick={send}>
                Send
              </button>
              <button type="button" className={BUTTON} disabled={busy} onClick={() => setReply(null)}>
                Cancel
              </button>
            </>
          ) : (
            <>
              {thread.canReply && (
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => {
                    setNew(true)
                    setReply('')
                  }}
                >
                  Reply
                </button>
              )}
              {thread.canResolve && (
                <button type="button" className={BUTTON} disabled={busy || props.isSettling} onClick={resolve}>
                  Resolve
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </li>
  )
}

/** The user's own review. Only their click sends it. */
const ReviewBox = (props: {
  readonly pullRequest: PullRequest
  readonly busy: boolean
  /** Whether the user has just asked for it. One from before must not take the focus. */
  readonly isNew: boolean
  /** The chat that works on its branch, with comments on lines that can go along. Null when there is none. */
  readonly threadId: ThreadId | null
  readonly act: (action: PullRequestAction) => Promise<boolean>
}) => {
  const { act, isNew, pullRequest, threadId } = props
  const { headSha, isMine, state, url } = pullRequest
  const [sending, setSending] = useAtom(sendingAtom(url))
  const busy = props.busy || sending
  const [draft, setDraft] = useAtom(reviewAtom(url))
  const [all, setAll] = useAtom(commentsAtom(threadId))
  /** Never by itself: they may be for the agent only. */
  const [withComments, setWithComments] = useState(false)
  if (draft === null) return null
  const comments = isMine ? [] : forPullRequest(all)
  const chosen = withComments ? comments : []
  const isOpen = state === 'open' || state === 'draft'
  const hasNoText = draft.body.trim() === ''
  const isEmpty = hasNoText && chosen.length === 0
  const isOld = draft.headSha !== headSha
  const finish = () => {
    setDraft(null)
    setWithComments(false)
  }
  const send = async (verdict: Extract<PullRequestAction, { _tag: 'Review' }>['verdict']) => {
    setSending(true)
    const done = await act({ _tag: 'Review', verdict, ...draft, comments: chosen.map(toLineComment) })
    setSending(false)
    if (!done) return
    finish()
    // Not one that was changed meanwhile: that isn't what was sent.
    setAll((now) => now.filter(({ id, text }) => !chosen.some((it) => it.id === id && it.text === text)))
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing || event.key !== 'Escape' || !hasNoText) return
    event.preventDefault()
    finish()
  }
  const button = (name: string, disabled: boolean, onClick: () => void) => (
    <button type="button" className={BUTTON} disabled={busy || disabled} onClick={onClick}>
      {name}
    </button>
  )
  return (
    <div data-keep className="space-y-2">
      <textarea
        data-otherwise
        // biome-ignore lint/a11y/noAutofocus: only when the user has just asked for it.
        autoFocus={isNew}
        aria-label={isMine ? 'Your comment' : 'Your review'}
        // Not disabled, which would lose the focus.
        readOnly={busy}
        className="field-sizing-content max-h-60 min-h-16 w-full resize-none rounded-lg border border-line bg-panel px-3 py-2"
        value={draft.body}
        onChange={({ target }) => setDraft({ ...draft, body: target.value })}
        onKeyDown={onKeyDown}
      />
      {comments.length > 0 && (
        <label className="flex items-center gap-1.5 text-xs text-muted">
          <input
            type="checkbox"
            className="accent-accent"
            checked={withComments}
            disabled={busy}
            onChange={({ target }) => setWithComments(target.checked)}
          />
          With {comments.length === 1 ? 'your comment' : `your ${comments.length} comments`} on lines
        </label>
      )}
      {chosen.length > 0 && (
        <ul aria-label="Comments on lines" className="space-y-2 pl-5 text-xs">
          {chosen.map((comment) => (
            <li key={comment.id}>
              <span className="block text-muted wrap-anywhere">{`${comment.path}${whereIn(comment, comment.line)}`}</span>
              <span className="whitespace-pre-wrap wrap-anywhere">{comment.text.trim()}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        {!isMine && isOpen && (
          <>
            {button('Approve', isOld, () => send('approve'))}
            {button('Request changes', isOld || isEmpty, () => send('requestChanges'))}
          </>
        )}
        {button('Comment', isOld || isEmpty, () => send('comment'))}
        {button('Cancel', false, finish)}
      </div>
      {/* Below them, so that a second click on it can't send anything. */}
      {isOld && (
        <p className="flex flex-wrap items-center gap-2 text-xs text-warn">
          Newer commits came since you began.
          {button('I saw them', false, () => setDraft({ ...draft, headSha }))}
        </p>
      )}
    </div>
  )
}

const Checks = (props: {
  readonly checks: ReadonlyArray<Check>
  readonly fix: ((check: Check) => Promise<boolean>) | null
  /** While what came of the user's last step isn't known. */
  readonly isSettling: boolean
  /** Null when the user may not. */
  readonly runAgain: ((runs: ReadonlyArray<number>) => Promise<boolean>) | null
}) => {
  const { checks, fix, runAgain } = props
  const [busy, setBusy] = useState(false)
  const inState = (...states: ReadonlyArray<Check['state']>) => checks.filter(({ state }) => states.includes(state))
  const [failing, running, passed] = [inState('failing'), inState('running'), inState('passed', 'skipped')]
  const runs = [...new Set(failing.flatMap(({ action }) => (action ? [action.runId] : [])))]
  if (checks.length === 0) return null
  const rows = (some: ReadonlyArray<Check>) => (
    <ul className="text-[13px]">
      {some.map((check) => (
        <CheckRow key={check.id} check={check} fix={fix && check.state === 'failing' ? () => fix(check) : null} />
      ))}
    </ul>
  )
  const group = (name: string, some: ReadonlyArray<Check>) =>
    some.length > 0 && (
      <section aria-label={name}>
        <p className="text-xs text-muted">
          {name} {some.length}
        </p>
        {rows(some)}
      </section>
    )
  return (
    <Section
      name="Checks"
      action={
        runAgain &&
        runs.length > 0 && (
          <button
            type="button"
            className={BUTTON}
            disabled={busy || props.isSettling}
            onClick={async () => {
              setBusy(true)
              await runAgain(runs)
              setBusy(false)
            }}
          >
            Run failed again
          </button>
        )
      }
    >
      {group('Failing', failing)}
      {group('Running', running)}
      {passed.length > 0 && (
        <details className="group">
          <summary className="flex cursor-pointer items-center gap-2 text-xs text-muted">
            <Icon name="chevron" className="group-open:rotate-90" />
            Passed {passed.length}
          </summary>
          {rows(passed)}
        </details>
      )}
    </Section>
  )
}

export const PullRequestView = (props: {
  readonly place: Place
  readonly pullRequest: PullRequest
  readonly refreshing: boolean
  /** Puts text in the message box of a chat that works on this branch, see `useHandToChat`. Null when there is none. */
  readonly askAgent: ((text: string, mayGo?: () => boolean) => void) | null
  /** Whether it is what the place's branch has, and not one that was looked up. */
  readonly isOwn: boolean
  readonly onRefresh: () => void
}) => {
  const { askAgent, place, pullRequest } = props
  const { autoMerge, canUpdate, mergeability, methods, number, state, threads } = pullRequest
  const call = useCall()
  const thread = useAtomValue(openedThreadAtom)
  const reviewInNewChat = useReviewInNewChat()
  const [busy, setBusy] = useState(false)
  const [acted, setActed] = useState(false)
  useEffect(() => {
    if (!props.refreshing) setActed(false)
  }, [props.refreshing])
  /** Whether what is shown is from before the user's last step, which must not be done again. */
  const isSettling = acted && props.refreshing
  const [draft, setDraft] = useAtom(reviewAtom(pullRequest.url))
  const [isNewDraft, setNewDraft] = useState(false)
  const [picked, setPicked] = useState<MergeMethod | null>(null)
  const method = methods.find((one) => one === picked) ?? methods[0]
  const isOpen = state === 'open' || state === 'draft'
  const changes = useAtomValue(useChangesAtom(place, 'uncommitted'))
  const { busy: isGitBusy, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  const setPanel = useAtomSet(panelAtom)
  // Otherwise the files in the folder belong to another branch.
  const repository =
    pullRequest.isHere && AsyncResult.isSuccess(changes) && changes.value._tag === 'Repository' ? changes.value : null
  const missing = repository && notInIt(repository)
  const branch = repository?.branch ?? null

  const refresh = () => {
    setActed(true)
    props.onRefresh()
  }
  const act = async (action: PullRequestAction) => {
    setBusy(true)
    const done = await call((client) => client('ChangePullRequest', { place, number, action }))
    setBusy(false)
    // Also after a failure: it may be that things had changed.
    refresh()
    return done
  }
  const merge = async (method: MergeMethod, auto: boolean) => {
    const { base, headSha, title } = pullRequest
    if (await window.bridge.confirmMerge({ title, number, into: base, auto, notInIt: missing }))
      await act({ _tag: 'Merge', method, base, headSha, auto })
  }
  const pull = async () => {
    if (!(await undisturbed())) return
    setBusy(true)
    await call((client) => client('CatchUp', { place, number }))
    setBusy(false)
    refresh()
  }
  const review = async () => {
    setBusy(true)
    await reviewInNewChat(place.projectId, number)
    setBusy(false)
  }
  const fix = async (check: Check) => {
    if (!askAgent) return false
    const { action } = check
    if (action === null) {
      askAgent(askToFix(pullRequest, check, null))
      return true
    }
    const mayGo = askForFocus()
    return call((client) =>
      client('ReadFailedLog', { place, jobId: action.jobId }).pipe(
        Effect.tap((log) => Effect.sync(() => askAgent(askToFix(pullRequest, check, log), mayGo))),
      ),
    )
  }
  const isLookedAfter = useLookedAfter(place.threadId) === number
  const address = (some: ReadonlyArray<ReviewThread>) =>
    askAgent &&
    (async () => {
      askAgent(askToAddress(pullRequest, some, isLookedAfter))
      return true
    })
  const addressAll = address(threads)
  const answering = useAtomValue(useMemo(() => answeringAtom(pullRequest.resolved), [pullRequest.resolved]))
  const canMerge = mergeability === 'ready' || mergeability === 'unstable'
  const canMergeLater =
    state === 'open' && !!method && autoMerge === 'possible' && !canMerge && mergeability !== 'queued'
  const note = mergeNote(pullRequest, canMergeLater)
  /** More than what each of its reviewers says. */
  const verdict =
    pullRequest.reviewers.length > 0 && pullRequest.reviewers.every(({ state }) => state === pullRequest.review)
      ? null
      : pullRequest.review
  return (
    <article aria-label={`Pull request #${number}`}>
      <div className="space-y-2 px-5 py-3">
        <div className="flex items-start gap-1">
          <h3 className="min-w-0 flex-1 text-base font-semibold wrap-anywhere">
            {pullRequest.title} <span className="font-normal text-muted">#{number}</span>
          </h3>
          {/* Where the keyboard starts: a stray Enter must neither publish anything nor fill the window. */}
          <IconButton
            data-start
            data-otherwise
            icon="refresh"
            label="Refresh"
            disabled={props.refreshing}
            onClick={props.onRefresh}
          />
          <IconButton icon="external" label="Open on GitHub" onClick={() => window.open(pullRequest.url)} />
        </div>
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted">
          <span className={`font-semibold ${STATE[state].className}`}>{STATE[state].name}</span>
          <span className="font-mono wrap-anywhere">
            {pullRequest.base} ← {pullRequest.head}
          </span>
          <span>by {pullRequest.author}</span>
          <TicketLink projectId={place.projectId} texts={[pullRequest.head, pullRequest.title]} />
        </p>
        {(pullRequest.review !== null || pullRequest.reviewers.length > 0) && (
          <p data-keep className="flex flex-wrap gap-x-3 text-xs text-muted">
            {verdict !== null && (
              <span className={verdict === 'changesRequested' ? 'text-bad' : 'text-text'}>{REVIEW[verdict]}</span>
            )}
            {pullRequest.reviewers.map(({ canAskAgain, name, state }) => (
              <span key={name}>
                <span className={state === 'changesRequested' ? 'text-bad' : undefined}>
                  {name} {REVIEWER[state]}
                </span>
                {canAskAgain && canUpdate && isOpen && (
                  <button
                    type="button"
                    aria-label={`Ask ${name} again`}
                    className="ml-1.5 text-accent disabled:opacity-50"
                    disabled={busy || isSettling}
                    onClick={() => act({ _tag: 'AskAgain', reviewer: name })}
                  >
                    Ask again
                  </button>
                )}
              </span>
            ))}
          </p>
        )}
        {pullRequest.labels.length > 0 && (
          <ul aria-label="Labels" className="flex flex-wrap gap-1 text-xs text-muted">
            {pullRequest.labels.map((label) => (
              <li key={label} className="rounded-full border border-line px-2">
                {label}
              </li>
            ))}
          </ul>
        )}
        {isOpen && pullRequest.isHere && pullRequest.hasLatest === false && (
          <p className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted">
            The latest commit isn’t in this folder.
            <button type="button" className={BUTTON} disabled={busy || isSettling} onClick={pull}>
              Pull
            </button>
          </p>
        )}
        {isOpen && (method || canUpdate) && missing && (
          <p className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted">
            {missing}
            {branch !== null && !!repository?.unpushed && !repository.stopped && (
              <button
                type="button"
                className={BUTTON}
                disabled={isGitBusy}
                onClick={() => {
                  void run({ _tag: 'Push', branch })
                  // It shows what the hooks say.
                  setPanel('changes')
                }}
              >
                Push
              </button>
            )}
          </p>
        )}
        {isOpen && (
          <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
            {state === 'draft' && canUpdate && (
              <button
                type="button"
                className={BUTTON}
                disabled={busy || isSettling}
                onClick={() => act({ _tag: 'SetDraft', draft: false })}
              >
                Mark ready
              </button>
            )}
            {state === 'open' && method && autoMerge !== 'on' && mergeability !== 'queued' && (
              <>
                {canMerge && (
                  <button
                    type="button"
                    className={BUTTON}
                    disabled={busy || isSettling}
                    onClick={() => merge(method, false)}
                  >
                    Merge…
                  </button>
                )}
                {canMergeLater && (
                  <button
                    type="button"
                    className={BUTTON}
                    disabled={busy || isSettling}
                    onClick={() => merge(method, true)}
                  >
                    Merge when ready…
                  </button>
                )}
                {(canMerge || canMergeLater) && methods.length > 1 && (
                  <PlainSelect
                    aria-label="How to merge"
                    value={method}
                    onChange={({ target }) => setPicked(methods.find((one) => one === target.value) ?? null)}
                  >
                    {methods.map((one) => (
                      <option key={one} value={one}>
                        {METHODS[one]}
                      </option>
                    ))}
                  </PlainSelect>
                )}
              </>
            )}
            {autoMerge === 'on' && canUpdate && (
              <button
                type="button"
                className={BUTTON}
                disabled={busy || isSettling}
                onClick={() => act({ _tag: 'CancelAutoMerge' })}
              >
                Don’t merge by itself
              </button>
            )}
            {state === 'open' && canUpdate && (
              <button
                type="button"
                className={BUTTON}
                disabled={busy || isSettling}
                onClick={() => act({ _tag: 'SetDraft', draft: true })}
              >
                Back to draft
              </button>
            )}
            <button type="button" className={BUTTON} disabled={busy} onClick={review}>
              Review in a new chat
            </button>
            {draft === null && (
              <button
                type="button"
                className={BUTTON}
                disabled={busy}
                onClick={() => {
                  setNewDraft(true)
                  setDraft({ body: '', headSha: pullRequest.headSha })
                }}
              >
                {pullRequest.isMine ? 'Comment…' : 'Review…'}
              </button>
            )}
            {note !== null && <span className={mergeability === 'conflicts' ? 'text-bad' : 'text-muted'}>{note}</span>}
            {props.isOwn && (mergeability === 'behind' || mergeability === 'conflicts') && (
              <UpdateButton place={place} into={pullRequest.base} />
            )}
          </div>
        )}
        <ReviewBox
          pullRequest={pullRequest}
          busy={busy}
          isNew={isNewDraft}
          threadId={pullRequest.isHere ? place.threadId : null}
          act={act}
        />
        {state === 'merged' && props.isOwn && thread && <FinishChat className={BUTTON} thread={thread} />}
        {isOpen && askAgent && thread && (
          <LookAfter number={number} thread={thread} bots={botsIn([...threads, ...pullRequest.resolved])} />
        )}
      </div>
      <Checks
        checks={pullRequest.checks}
        isSettling={isSettling}
        fix={askAgent && isOpen ? fix : null}
        runAgain={canUpdate && isOpen ? (runs) => act({ _tag: 'RunAgain', runs }) : null}
      />
      {(threads.length > 0 || answering.length > 0 || !pullRequest.isComplete) && (
        <Section
          name="Review comments"
          count={threads.length}
          action={
            addressAll && threads.length > 1 && <AskButton label="Address all" name="Address all" ask={addressAll} />
          }
        >
          <ul className="space-y-3">
            {[...threads, ...answering].map((thread) => (
              <Thread
                key={thread.id}
                thread={thread}
                isResolved={answering.includes(thread)}
                url={pullRequest.url}
                isHere={pullRequest.isHere}
                isSettling={isSettling}
                address={answering.includes(thread) ? null : address([thread])}
                act={act}
              />
            ))}
          </ul>
          {!pullRequest.isComplete && <MoreOnGitHub url={pullRequest.url}>More</MoreOnGitHub>}
        </Section>
      )}
      {pullRequest.body.trim() !== '' && (
        <Section name="Description">
          <Prose text={pullRequest.body} plugins={HTML} />
        </Section>
      )}
      {pullRequest.comments.length > 0 && (
        <Section name="Conversation">
          {pullRequest.olderComments > 0 && (
            <MoreOnGitHub url={pullRequest.url}>{`${pullRequest.olderComments} older`}</MoreOnGitHub>
          )}
          <div className="space-y-4">
            {pullRequest.comments.map((comment) => (
              <CommentView
                key={comment.id}
                comment={comment}
                verdict={comment.verdict === null ? undefined : REVIEWER[comment.verdict]}
              />
            ))}
          </div>
        </Section>
      )}
    </article>
  )
}
