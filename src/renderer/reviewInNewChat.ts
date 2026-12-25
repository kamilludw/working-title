import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext, useRef } from 'react'
import { askToReview } from '../shared/asks.ts'
import type { ProjectId } from '../shared/domain.ts'
import { askToOpen } from './areas.ts'
import { useCall } from './call.ts'
import { chosenPullRequestAtom } from './pullRequestAtoms.ts'
import { draftsAtom, openedAtom, panelAtom, placeOf, revealAtom } from './ui.ts'

/**
 * Makes a chat in a worktree of a pull request, with that next to it and a request for a review that the user can send.
 * Resolves to whether it was opened: not when the user went on with something else.
 */
export const useReviewInNewChat = (projectId: ProjectId) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const isAsking = useRef(false)
  return async (number: number) => {
    // GitHub takes a moment, and whoever asks again meanwhile wants one chat.
    if (isAsking.current) return false
    isAsking.current = true
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    let isOpened = false
    await call((client) =>
      client('ReviewPullRequest', { projectId, number }).pipe(
        Effect.tap(({ thread: { id }, ...pullRequest }) =>
          Effect.sync(() => {
            registry.set(draftsAtom, { id, message: { text: askToReview({ number, ...pullRequest }), images: [] } })
            // Its worktree, and with it the branch, takes a while.
            registry.set(chosenPullRequestAtom(placeOf(projectId, id)), number)
            if (!mayOpen()) return
            isOpened = true
            registry.set(panelAtom, 'pullRequest')
            registry.set(revealAtom, undefined)
            registry.set(openedAtom, id)
          }),
        ),
      ),
    )
    isAsking.current = false
    return isOpened
  }
}
