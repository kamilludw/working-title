import { useAtom, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Cause, Option } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect } from 'react'
import { isActive, type Place } from '../shared/domain.ts'
import type { PullRequestAnswer } from '../shared/pullRequest.ts'
import { goodFor } from '../shared/pullRequestPace.ts'
import { workspaceAtom } from './backend.ts'
import { useChangesAtom } from './changes.ts'
import { folderAtom } from './files/state.ts'
import { Icon, IconButton } from './Icon.tsx'
import { NewPullRequest } from './NewPullRequest.tsx'
import { PullRequestView } from './PullRequestView.tsx'
import { chosenPullRequestAtom, numberedPullRequestAtom, pullRequestAtom } from './pullRequestAtoms.ts'
import { isOfOther } from './pullRequests.ts'
import { addToDraft } from './review.ts'
import { draftAtom, revealAtom, terminalAtom } from './ui.ts'
import { useFresh } from './useFresh.ts'
import { headAtom } from './worktrees.ts'

const NO_DRAFT = Atom.writable(
  () => '',
  () => {},
)
/** Puts text in the message box of the place's chat. Null when the place has no chat. */
const useAskAgent = ({ threadId }: Place) => {
  const setDraft = useAtomSet(threadId === null ? NO_DRAFT : draftAtom(threadId))
  const reveal = useAtomSet(revealAtom)
  if (threadId === null) return null
  return (text: string) => {
    setDraft((draft) => addToDraft(draft, text))
    reveal(undefined)
  }
}

const Problem = (props: { readonly cause: Cause.Cause<unknown> }) => {
  const [terminal, setTerminal] = useAtom(terminalAtom)
  const error = Cause.squash(props.cause) as { message?: string; reason?: string; link?: string | null }
  return (
    <p role="status" className="flex flex-wrap items-center gap-x-3 px-5 py-3 text-muted">
      {error.message ?? 'Something went wrong.'}
      {error.reason === 'signedOut' && !terminal && (
        <button type="button" className="text-accent" onClick={() => setTerminal(true)}>
          Open the terminal
        </button>
      )}
      {error.link && (
        <a className="text-accent" href={error.link} target="_blank" rel="noreferrer">
          Authorise
        </a>
      )}
    </p>
  )
}

const NOT_ASKED: ReturnType<typeof pullRequestAtom> = Atom.make(AsyncResult.initial())

/** Changes with what the chat does that GitHub may know of: a turn, a commit, a push. Null while that isn't known. */
const useMoment = (place: Place) => {
  const workspace = useAtomValue(workspaceAtom)
  const changes = useAtomValue(useChangesAtom(place, 'uncommitted'))
  if (!AsyncResult.isSuccess(workspace) || !AsyncResult.isSuccess(changes)) return null
  if (changes.value._tag !== 'Repository') return null
  const { branch, commit, unpushed, upstream } = changes.value
  const thread = workspace.value.threads.find(({ id }) => id === place.threadId)
  return JSON.stringify([thread && isActive(thread.state), branch, commit, unpushed, upstream])
}

export const PullRequestPanel = ({ place }: { readonly place: Place }) => {
  const [chosen, setChosen] = useAtom(chosenPullRequestAtom(place))
  const moment = useMoment(place)
  const [result, refresh] = useFresh(
    chosen === null ? pullRequestAtom(place) : numberedPullRequestAtom({ place, number: chosen }),
    goodFor,
    moment,
  )
  const askAgent = useAskAgent(place)
  const known: PullRequestAnswer | null = Option.getOrNull(AsyncResult.value(result))
  const head = useAtomValue(headAtom(useAtomValue(folderAtom(place))))
  const changes = useAtomValue(useChangesAtom(place, 'uncommitted'))
  const listed = AsyncResult.isSuccess(changes) && changes.value._tag === 'Repository' ? changes.value.branch : null
  const isStale = known !== null && isOfOther(known, head, listed)
  // `useFresh` only learns of the switch from the list of changes, which can take a while.
  useEffect(() => {
    if (isStale && AsyncResult.isSuccess(result)) refresh()
  }, [isStale])
  const answer = isStale && chosen === null ? null : known
  const found = answer?._tag === 'Found' ? answer.pullRequest : null
  const shown = found && isStale ? { ...found, isHere: false } : found
  // After a merged one the branch can have gone on. Only the answer about the branch itself tells.
  const isMerged = chosen !== null && shown?.isHere === true && shown.state === 'merged'
  const [ofBranch] = useFresh(isMerged ? pullRequestAtom(place) : NOT_ASKED, goodFor, moment)
  const own = Option.getOrNull(AsyncResult.value(ofBranch))
  const isLast =
    isMerged && own?._tag === 'Found' && own.pullRequest.number === chosen && own.pullRequest.state === 'merged'
  // An open one is what the branch has anyway.
  const isOfBranch = isLast || (shown?.isHere && (shown.state === 'open' || shown.state === 'draft'))
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {chosen !== null && !isOfBranch && (
        <div className="flex items-center gap-3 border-b border-line px-5 py-1.5 text-xs">
          <button
            type="button"
            className="flex items-center gap-1 text-muted hover:text-text"
            onClick={() => setChosen(null)}
          >
            <Icon name="chevron" className="rotate-180" />
            This branch
          </button>
        </div>
      )}
      {answer === null && !AsyncResult.isFailure(result) && (
        <p role="status" className="px-5 py-3 text-muted">
          Asking GitHub…
        </p>
      )}
      {/* What was known before stays, below why there is nothing newer. */}
      {AsyncResult.isFailure(result) && (
        <div className="flex items-center border-b border-line pr-3">
          <div className="min-w-0 flex-1">
            <Problem cause={result.cause} />
          </div>
          {/* A pull request has its own button for that. */}
          {shown === null && (
            <IconButton icon="refresh" label="Try again" disabled={result.waiting} onClick={refresh} />
          )}
        </div>
      )}
      {shown && (
        <PullRequestView
          key={shown.number}
          place={place}
          pullRequest={shown}
          refreshing={result.waiting}
          // The files in the chat's folder belong to another branch.
          askAgent={shown.isHere ? askAgent : null}
          isOwn={isLast || (chosen === null && shown.isHere)}
          onRefresh={refresh}
        />
      )}
      {answer?._tag === 'None' && (
        <NewPullRequest
          key={answer.proposal.branch}
          place={place}
          proposal={answer.proposal}
          refreshing={result.waiting}
          onCreated={refresh}
        />
      )}
      {answer?._tag === 'Rebasing' && (
        <p className="px-5 py-3 text-muted">Finish the rebase of {answer.branch} first.</p>
      )}
      {answer?._tag === 'NoBranch' && (
        <p className="px-5 py-3 text-muted">
          {answer.branch === null
            ? 'No branch is checked out here.'
            : `Pull requests start from another branch than ${answer.branch}.`}
        </p>
      )}
    </div>
  )
}
