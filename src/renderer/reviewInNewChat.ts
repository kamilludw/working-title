import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext } from 'react'
import type { ProjectId } from '../shared/domain.ts'
import { useCall } from './call.ts'
import { chosenPullRequestAtom } from './pullRequestAtoms.ts'
import { askToReview } from './pullRequests.ts'
import { draftsAtom, openedAtom, panelAtom, placeOf, wideAtom } from './ui.ts'

/** Opens a chat in a worktree of a pull request, with that next to it and a request for a review that the user can send. */
export const useReviewInNewChat = (projectId: ProjectId) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return (number: number) =>
    call((client) =>
      client('ReviewPullRequest', { projectId, number }).pipe(
        Effect.tap(({ thread: { id }, ...pullRequest }) =>
          Effect.sync(() => {
            registry.set(draftsAtom, { id, message: { text: askToReview({ number, ...pullRequest }), images: [] } })
            // Its worktree, and with it the branch, takes a while.
            registry.set(chosenPullRequestAtom(placeOf(projectId, id)), number)
            registry.set(panelAtom, 'pullRequest')
            registry.set(wideAtom, false)
            registry.set(openedAtom, id)
          }),
        ),
      ),
    )
}
