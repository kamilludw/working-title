import { useAtomRefresh, useAtomSet, useAtomValue } from '@effect/atom-react'
import { Option } from 'effect'
import { AsyncResult } from 'effect/reactivity'
import { useEffect, useState } from 'react'
import type { Place } from '../shared/domain.ts'
import type { PullRequestInbox as Inbox, PullRequestSummary } from '../shared/pullRequest.ts'
import { messageOf } from './call.ts'
import { useAppCommands } from './commands.ts'
import { best } from './fuzzy.ts'
import { Icon } from './Icon.tsx'
import { type Choice, Palette } from './Palette.tsx'
import { chosenPullRequestAtom, pullRequestInboxAtom } from './pullRequestAtoms.ts'
import { type Outcome, useReviewInNewChat } from './reviewInNewChat.ts'
import { openedAtom, showPanelAtom } from './ui.ts'

const GROUPS: ReadonlyArray<readonly [Exclude<keyof Inbox, 'isCut'>, string]> = [
  ['toReview', 'Waiting for your review'],
  ['mine', 'Yours'],
  ['assigned', 'Assigned to you'],
]
export const CHECKS = {
  failing: { icon: 'close', className: 'text-bad', name: 'checks fail' },
  running: { icon: 'dot', className: 'text-warn', name: 'checks run' },
  passed: { icon: 'check', className: 'text-muted', name: 'checks passed' },
} as const
/** Waiting for one is what most of them do. */
export const REVIEWS = {
  approved: { name: 'approved', className: '' },
  changesRequested: { name: 'changes requested', className: 'text-bad' },
  required: null,
} as const
const ASKING = 'Asking GitHub…'
const CUT = 'Only the 50 updated last of each kind are listed.'
const OUTCOMES = { Opened: undefined, Made: 'Chat made', Failed: 'Failed' } as const

const InboxPalette = (props: {
  readonly place: Place
  readonly placeholder: string
  readonly onChoose: (number: number) => void
  readonly onReview: (number: number) => Promise<Outcome>
  /** Another chat is shown, made for a review. */
  readonly onOpened: () => void
  readonly onClose: () => void
}) => {
  const atom = pullRequestInboxAtom(props.place)
  const result = useAtomValue(atom)
  const refresh = useAtomRefresh(atom)
  // What was there the last time is shown until then.
  useEffect(() => {
    if (!result.waiting && !AsyncResult.isInitial(result)) refresh()
  }, [atom])
  const inbox = Option.getOrNull(AsyncResult.value(result))
  const [reviews, setReviews] = useState<ReadonlyMap<number, Outcome | 'asking'>>(new Map())
  const ask = async (number: number) => {
    const note = (review: Outcome | 'asking') => setReviews((all) => new Map(all).set(number, review))
    note('asking')
    note(await props.onReview(number))
  }
  const choiceOf = ({ author, checks, draft, number, review, title }: PullRequestSummary, group: string): Choice => {
    const state = checks && CHECKS[checks]
    const asked = reviews.get(number)
    return {
      id: `${number}`,
      title,
      group,
      detail: [`#${number}`, author, draft && 'draft', state?.name, review && REVIEWS[review]?.name]
        .filter(Boolean)
        .join(' · '),
      icon: state ? <Icon name={state.icon} className={state.className} /> : <Icon name="pullRequest" />,
      aside: asked === 'asking' ? ASKING : asked && OUTCOMES[asked._tag],
      run: () => props.onChoose(number),
      other:
        asked !== undefined && asked !== 'asking' && asked._tag === 'Made'
          ? {
              icon: 'review',
              label: 'Open the review',
              run: () => {
                asked.open()
                props.onOpened()
              },
            }
          : { icon: 'review', label: 'Review in a new chat', run: () => void ask(number), stays: true },
    }
  }
  const problem = AsyncResult.isFailure(result) && !result.waiting ? messageOf(result.cause) : null
  return (
    <Palette
      label="Pull requests"
      placeholder={props.placeholder}
      choicesFor={(query) =>
        inbox === null
          ? []
          : GROUPS.flatMap(([list, name]) =>
              best(inbox[list], query, ({ author, number, title }) => `#${number} ${title} ${author}`, 50).map((one) =>
                choiceOf(one, name),
              ),
            )
      }
      note={problem ?? (inbox === null ? ASKING : inbox.isCut ? CUT : null)}
      onClose={props.onClose}
    />
  )
}

/** The open pull requests of the project's repo that concern the user, to open in the panel. */
export const PullRequestInbox = (props: {
  readonly place: Place
  /** The name of its project, when that isn't open yet. */
  readonly elsewhere: string | null
  readonly onChoose: () => void
}) => {
  const [open, setOpen] = useState(false)
  const setChosen = useAtomSet(chosenPullRequestAtom(props.place))
  const showPanel = useAtomSet(showPanelAtom)
  const setOpened = useAtomSet(openedAtom)
  const review = useReviewInNewChat(props.place.projectId)
  useAppCommands([{ id: 'pull-requests', run: () => setOpen(true) }])
  if (!open) return null
  return (
    <InboxPalette
      place={props.place}
      placeholder={`Find a pull request${props.elsewhere === null ? '' : ` in ${props.elsewhere}`}`}
      onChoose={(number) => {
        if (props.elsewhere !== null) setOpened(props.place.projectId)
        setChosen(number)
        showPanel('pullRequest')
        props.onChoose()
      }}
      onReview={async (number) => {
        const outcome = await review(number)
        if (outcome._tag === 'Opened') props.onChoose()
        // Or it would lie over what the window says about it. Not under the hands of who goes on in it.
        if (outcome._tag === 'Failed' && !outcome.wentOn) setOpen(false)
        return outcome
      }}
      onOpened={props.onChoose}
      onClose={() => setOpen(false)}
    />
  )
}
