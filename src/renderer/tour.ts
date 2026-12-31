import { RegistryContext, useAtomValue } from '@effect/atom-react'
import { Effect, Option, Stream } from 'effect'
import { AsyncResult, Atom } from 'effect/reactivity'
import { useContext } from 'react'
import { flushSync } from 'react-dom'
import { saidIn } from '../shared/asks.ts'
import { type ItemId, PROVIDER_NAMES, type Thread, type ThreadId } from '../shared/domain.ts'
import type { Finding } from '../shared/findings.ts'
import * as Transcript from '../shared/transcript.ts'
import { askForFocus, askToOpen } from './areas.ts'
import { transcriptAtom, workspaceAtom } from './backend.ts'
import { useCall } from './call.ts'
import type { listWith } from './changedFiles.ts'
import { NO_COMMENTS, reviewAtom } from './changes.ts'
import { folderAtom } from './files/state.ts'
import { type ReviewComment, toMessage } from './review.ts'
import { commentOf, type Decision, type Decisions, keyOf, nextOpen, openIn, pathsFor } from './reviewFindings.ts'
import { saved } from './saved.ts'
import { comparedAtom, mainOfAtom } from './startAtoms.ts'
import { openedAtom, placeOf, revealAtom, showPanelAtom } from './ui.ts'
import { useHandToChat } from './useGit.ts'

const UNDECIDED: Decisions = {}
export const cardOf = (threadId: ThreadId, itemId: ItemId) => `${threadId} ${itemId}`
/** What the user decided in a card, by its `cardOf`. */
export const decisionsAtom = Atom.family((card: string) => saved(`findings-${card}`, UNDECIDED))

/** The chat whose changes a chat was made to review by the user. */
export const reviewedAtom = Atom.family((review: ThreadId) => saved<ThreadId | null>(`reviewed-${review}`, null))
/** The same, also when that chat's agent asked for it. */
export const reviewedChatAtom = Atom.family((review: ThreadId) =>
  Atom.make((get) => {
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] as ReadonlyArray<Thread> }))
    return threads.find(({ id }) => id === review)?.reviewOf ?? get(reviewedAtom(review))
  }),
)
/** Where the findings in a chat are dealt with: in the one that it reviews, or else in itself. */
const chatOfAtom = Atom.family((id: ThreadId) =>
  Atom.make((get): Thread | null => {
    const { threads } = AsyncResult.getOrElse(get(workspaceAtom), () => ({ threads: [] as ReadonlyArray<Thread> }))
    const main = get(mainOfAtom(id))
    const reviewed = get(reviewedChatAtom(id)) ?? (main && get(reviewedChatAtom(main.id)))
    const find = (wanted: ThreadId | null) => threads.find((thread) => thread.id === wanted)
    const chat = find(reviewed)
    return (chat?.archived === false ? chat : find(id)) ?? null
  }),
)

/** What the user said in a chat, for a look at whether a quote in its findings is real. */
export const saidAtom = Atom.family((id: ThreadId) =>
  Atom.make((get) => saidIn(AsyncResult.getOrElse(get(transcriptAtom(id)), () => Transcript.empty).items)),
)

/** The findings that the user goes through, one at a time. */
export interface Tour {
  readonly card: string
  /** The chat that the card is in. */
  readonly review: ThreadId
  /** The chat in whose changes they are shown. */
  readonly chat: ThreadId
  /** Who found them. */
  readonly by: string
  readonly findings: ReadonlyArray<Finding>
  readonly at: number
  /** Whether the one at `at` may take the focus: its box can also be drawn anew while the user writes elsewhere. */
  readonly mayFocus: () => boolean
  /** Where the one at `at` is: the list of changes that has its file, and the key in it, or null outside. Null until known. */
  readonly where: { readonly path: string; readonly listed: ReturnType<typeof listWith> } | null
}
export const tourAtom = Atom.make<Tour | null>(null).pipe(Atom.keepAlive)
/** The findings of the card as it is now: Claude may say meanwhile what became of them. */
const findingsAtom = Atom.make((get) => {
  const tour = get(tourAtom)
  if (tour === null) return []
  const { items } = AsyncResult.getOrElse(get(transcriptAtom(tour.review)), () => Transcript.empty)
  const content = items.find(({ id }) => cardOf(tour.review, id) === tour.card)?.content
  return content?._tag === 'Findings' ? content.findings : tour.findings
})
const currentAtom = Atom.make((get) => {
  const tour = get(tourAtom)
  return tour && { ...tour, findings: get(findingsAtom) }
})
/** The tour in a chat's changes. */
export const useTour = (threadId: ThreadId | null) => {
  const tour = useAtomValue(currentAtom)
  return tour?.chat === threadId ? tour : null
}

/** The same each time, so that a finding never has two comments. */
export const commentId = (card: string, at: number) => `${card} ${at}`

const upsert = (comments: ReadonlyArray<ReviewComment>, comment: ReviewComment) => [
  ...comments.filter(({ id }) => id !== comment.id),
  comment,
]
const without = (comments: ReadonlyArray<ReviewComment>, id: string) => {
  const others = comments.filter((it) => it.id !== id)
  return others.length === 0 ? NO_COMMENTS : others
}
/** Deletes a comment. A finding that it was for is open again. */
export const useDropComment = (threadId: ThreadId | null) => {
  const registry = useContext(RegistryContext)
  return (id: string) => {
    if (threadId === null) return
    const all = reviewAtom(threadId)
    const found = registry.get(all).find((it) => it.id === id)?.found
    if (found) registry.update(decisionsAtom(found.card), ({ [found.key]: _, ...others }) => others)
    registry.update(all, (now) => without(now, id))
  }
}

/** What the keys of a finding do. */
export const useTourSteps = (tour: Tour) => {
  const registry = useContext(RegistryContext)
  const { at, by, card, chat, findings } = tour
  const go = (to: number) =>
    findings[to] && registry.set(tourAtom, { ...tour, at: to, mayFocus: askForFocus(), where: null })
  const end = () => {
    // Drawn first, as the button may only come with the last comment.
    flushSync(() => registry.set(tourAtom, null))
    const next = ['[data-send-review]', 'textarea[aria-label="Message"]']
    next
      .map((which) => document.querySelector<HTMLElement>(which))
      .find((it) => it?.checkVisibility())
      ?.focus()
  }
  /** `comment` is what is said of it when it is to be fixed. */
  const decide = (decision: Decision, comment: Omit<ReviewComment, 'id'>) => {
    const [key, id] = [keyOf(findings, at), commentId(card, at)]
    const decisions = { ...registry.get(decisionsAtom(card)), [key]: decision }
    registry.set(decisionsAtom(card), decisions)
    registry.update(reviewAtom(chat), (now) =>
      decision === 'fix' ? upsert(now, { ...comment, id, found: { by, card, key } }) : without(now, id),
    )
    const next = nextOpen(findings, decisions, at)
    if (next === null) end()
    else go(next)
  }
  return { decide, end, go }
}

/** What the buttons of a card do. */
export const useFindings = (threadId: ThreadId, card: string, findings: ReadonlyArray<Finding>) => {
  const registry = useContext(RegistryContext)
  const call = useCall()
  const hand = useHandToChat()
  /** Null once the chat is gone. */
  const target = () => {
    const chat = registry.get(chatOfAtom(threadId))
    const { threads } = AsyncResult.getOrElse(registry.get(workspaceAtom), () => ({
      threads: [] as ReadonlyArray<Thread>,
    }))
    const reviewer = threads.find(({ id }) => id === threadId)
    return chat && reviewer ? { chat, by: PROVIDER_NAMES[reviewer.provider] } : null
  }
  const open = (chat: ThreadId) => {
    registry.set(openedAtom, chat)
    if (registry.get(comparedAtom) === chat) registry.set(comparedAtom, null)
  }
  const goThrough = (at: number) => {
    const found = target()
    if (!found) return
    const mayFocus = askForFocus()
    open(found.chat.id)
    // A panel that fills the window hides which chat it is of.
    registry.set(revealAtom, undefined)
    registry.set(showPanelAtom, 'changes')
    registry.set(tourAtom, {
      card,
      review: threadId,
      chat: found.chat.id,
      by: found.by,
      findings,
      at,
      mayFocus,
      where: null,
    })
  }
  const fixAll = async () => {
    const found = target()
    if (!found) return
    const { by, chat } = found
    const place = placeOf(chat.projectId, chat.id)
    const mayOpen = askToOpen(() => registry.get(openedAtom))
    await call((client) =>
      client('WatchChanges', { place, scope: 'uncommitted' }).pipe(
        Stream.runHead,
        Effect.map((changes) => {
          const { groups, prefix } =
            Option.isSome(changes) && changes.value._tag === 'Repository' ? changes.value : { groups: [], prefix: '' }
          const listed = new Set(groups.flatMap(({ files }) => files.map(({ path }) => path)))
          const decisions = { ...registry.get(decisionsAtom(card)) }
          let comments = registry.get(reviewAtom(chat.id))
          for (const at of openIn(findings, decisions)) {
            const finding = findings[at] as Finding
            const paths = pathsFor(finding.file, prefix, registry.get(folderAtom(place)))
            const path = paths.find((it) => listed.has(it)) ?? paths[0] ?? finding.file
            // Its lines were not looked for: the agent gets them as the reviewer wrote them.
            const comment = commentOf(finding, { path, spot: null, isListed: false })
            const key = keyOf(findings, at)
            comments = upsert(comments, { ...comment, id: commentId(card, at), found: { by, card, key } })
            decisions[key] = 'fix'
          }
          registry.set(decisionsAtom(card), decisions)
          registry.set(reviewAtom(chat.id), NO_COMMENTS)
          if (registry.get(tourAtom)?.card === card) registry.set(tourAtom, null)
          hand(chat.id, toMessage(comments, prefix), () => {
            if (!mayOpen()) return false
            open(chat.id)
            return true
          })
        }),
      ),
    )
  }
  return { goThrough, fixAll }
}
