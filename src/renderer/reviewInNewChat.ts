import { RegistryContext } from '@effect/atom-react'
import { Effect } from 'effect'
import { useContext } from 'react'
import { askToReview } from '../shared/asks.ts'
import type { ProjectId } from '../shared/domain.ts'
import { askToOpen } from './areas.ts'
import { useCall } from './call.ts'
import { chosenPullRequestAtom } from './pullRequestAtoms.ts'
import { draftsAtom, openedAtom, panelAtom, placeOf, revealAtom } from './ui.ts'

/** What came of it. A chat that is only `Made` isn't shown, as the user went on with something else. */
export type Outcome =
  | { readonly _tag: 'Opened' }
  | { readonly _tag: 'Made'; readonly open: () => void }
  | { readonly _tag: 'Failed'; readonly wentOn: boolean }

/** Those that GitHub is asked about, by project and number. For the whole window: the list and the panel both ask. */
const asked = new Map<string, { mayOpen: () => boolean; readonly outcome: Promise<Outcome> }>()

/**
 * Makes a chat in a worktree of a pull request, with that next to it and a request for a review that the user can send.
 */
export const useReviewInNewChat = () => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  return (projectId: ProjectId, number: number): Promise<Outcome> => {
    const key = `${projectId} ${number}`
    // GitHub takes a moment, and whoever asks again meanwhile wants one chat, and still wants it opened.
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    const already = asked.get(key)
    if (already) {
      already.mayOpen = mayOpen
      return already.outcome
    }
    const make = async () => {
      let made: Outcome | null = null
      await call((client) =>
        client('ReviewPullRequest', { projectId, number }).pipe(
          Effect.tap(({ thread: { id }, ...pullRequest }) =>
            Effect.sync(() => {
              registry.set(draftsAtom, { id, message: { text: askToReview({ number, ...pullRequest }), images: [] } })
              // Its worktree, and with it the branch, takes a while.
              registry.set(chosenPullRequestAtom(placeOf(projectId, id)), number)
              const open = () => {
                registry.set(panelAtom, 'pullRequest')
                registry.set(revealAtom, undefined)
                registry.set(openedAtom, id)
              }
              if (!asked.get(key)?.mayOpen()) {
                made = { _tag: 'Made', open }
                return
              }
              made = { _tag: 'Opened' }
              open()
            }),
          ),
        ),
      )
      const outcome: Outcome = made ?? { _tag: 'Failed', wentOn: !asked.get(key)?.mayOpen() }
      asked.delete(key)
      return outcome
    }
    const outcome = make()
    asked.set(key, { mayOpen, outcome })
    return outcome
  }
}
