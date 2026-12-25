import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext } from 'react'
import { askToReview } from '../shared/asks.ts'
import type { ProjectId } from '../shared/domain.ts'
import { askToOpen } from './areas.ts'
import { useCall } from './call.ts'
import { chosenPullRequestAtom } from './pullRequestAtoms.ts'
import { draftsAtom, openedAtom, panelAtom, placeOf, revealAtom } from './ui.ts'

/** For the whole window: the button in the list lies over the one in the panel, and a double click can press both. */
let asked: { readonly projectId: ProjectId; readonly number: number; mayOpen: () => boolean } | null = null

/**
 * Makes a chat in a worktree of a pull request, with that next to it and a request for a review that the user can send.
 * Resolves to whether it was opened: not when the user went on with something else.
 */
export const useReviewInNewChat = (projectId: ProjectId) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return async (number: number) => {
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    // GitHub takes a moment, and whoever asks again meanwhile wants one chat, and still wants it opened.
    if (asked) {
      if (asked.projectId === projectId && asked.number === number) asked.mayOpen = mayOpen
      return false
    }
    const asking = { projectId, number, mayOpen }
    asked = asking
    let isOpened = false
    await call((client) =>
      client('ReviewPullRequest', { projectId, number }).pipe(
        Effect.tap(({ thread: { id }, ...pullRequest }) =>
          Effect.sync(() => {
            registry.set(draftsAtom, { id, message: { text: askToReview({ number, ...pullRequest }), images: [] } })
            // Its worktree, and with it the branch, takes a while.
            registry.set(chosenPullRequestAtom(placeOf(projectId, id)), number)
            if (!asking.mayOpen()) return
            isOpened = true
            registry.set(panelAtom, 'pullRequest')
            registry.set(revealAtom, undefined)
            registry.set(openedAtom, id)
          }),
        ),
      ),
    )
    asked = null
    return isOpened
  }
}
