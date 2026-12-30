import { useAtom, useAtomRefresh, useAtomValue } from '@effect/atom-react'
import { Cause, Option } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import { PUSH_IT } from '../shared/asks.ts'
import { isActive, type Place } from '../shared/domain.ts'
import type { PullRequestAnswer } from '../shared/pullRequest.ts'
import { goodFor } from '../shared/pullRequestPace.ts'
import type { BranchAction } from '../shared/rpc/branches.ts'
import { NewBranch } from './BranchMenu.tsx'
import { workspaceAtom } from './backend.ts'
import { useBranches, useUndisturbed } from './branches.ts'
import { useLookedAfter } from './Care.tsx'
import { messageOf } from './call.ts'
import { useChangesAtom } from './changes.ts'
import { folderAtom } from './files/state.ts'
import { Icon, IconButton } from './Icon.tsx'
import { NewPullRequest } from './NewPullRequest.tsx'
import { PullRequestView } from './PullRequestView.tsx'
import { chosenPullRequestAtom, numberedPullRequestAtom, openedBriefAtom, pullRequestAtom } from './pullRequestAtoms.ts'
import { isOfOther } from './pullRequests.ts'
import { useSuggestedBranch } from './suggestedBranch.ts'
import { terminalAtom } from './ui.ts'
import { useFresh } from './useFresh.ts'
import { useHandToChat, useSlowAction } from './useGit.ts'
import { headAtom } from './worktrees.ts'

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

/** Of its own, as only this needs the list of branches. */
const NameBranch = (props: { readonly place: Place; readonly onMake: (action: BranchAction) => void }) => (
  <div className="-ml-1 max-w-80 text-xs">
    <NewBranch
      suggested={useSuggestedBranch(props.place, useBranches(props.place))}
      at={null}
      base={null}
      onMake={props.onMake}
    />
  </div>
)

/** Says why there can't be a pull request, and makes the branch for one, which takes along what isn't committed. */
const StartBranch = ({ children, place }: { readonly place: Place; readonly children: string }) => {
  const { busy, result, run } = useSlowAction(place)
  const undisturbed = useUndisturbed(place)
  // Not at once: the form takes the focus.
  const [naming, setNaming] = useState(false)
  /** Whether what git says is about this. */
  const [tried, setTried] = useState(false)
  return (
    <div className="space-y-2 px-5 py-3">
      <p className="text-muted">{children}</p>
      {naming ? (
        <NameBranch
          place={place}
          onMake={async (action) => {
            if (!(await undisturbed())) return
            setTried(true)
            await run(action)
          }}
        />
      ) : (
        <button
          type="button"
          className="rounded border border-line px-2 py-0.5 text-xs hover:bg-panel"
          onClick={() => setNaming(true)}
        >
          New branch…
        </button>
      )}
      {tried && !busy && AsyncResult.isFailure(result) && (
        <p role="alert" className="text-xs text-bad">
          {messageOf(result.cause)}
        </p>
      )}
    </div>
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
  const refreshIcon = useAtomRefresh(useAtomValue(openedBriefAtom))
  const refreshBoth = () => {
    refresh()
    refreshIcon()
  }
  const hand = useHandToChat()
  const { threadId } = place
  const lookedAfter = useLookedAfter(threadId)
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
          askAgent={
            shown.isHere && threadId !== null
              ? // The one that looks after it would send it again, if this didn't say to push.
                (text, mayGo) => hand(threadId, text, mayGo, lookedAfter === shown.number ? PUSH_IT : '')
              : null
          }
          isOwn={isLast || (chosen === null && shown.isHere)}
          onRefresh={refreshBoth}
        />
      )}
      {answer?._tag === 'None' && (
        <NewPullRequest
          key={answer.proposal.branch}
          place={place}
          proposal={answer.proposal}
          refreshing={result.waiting}
          onCreated={refreshBoth}
        />
      )}
      {answer?._tag === 'Rebasing' && (
        <p className="px-5 py-3 text-muted">Finish the rebase of {answer.branch} first.</p>
      )}
      {answer?._tag === 'NoBranch' && (
        <StartBranch key={`${place.projectId}/${place.threadId}`} place={place}>
          {answer.branch === null
            ? 'No branch is checked out here.'
            : `Pull requests start from another branch than ${answer.branch}.`}
        </StartBranch>
      )}
    </div>
  )
}
