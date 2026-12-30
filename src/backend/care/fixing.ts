import { PUSH_IT, placesOf } from '../../shared/asks.ts'
import type { Item, ItemContent } from '../../shared/domain.ts'
import { isGoingOn } from '../../shared/limits.ts'
import { checkIn } from '../../shared/transcript.ts'

/** How often in a row an agent gets a check that fails. */
export const TRIES = 3

type Said = Extract<ItemContent, { _tag: 'UserMessage' }>
const messageIn = ({ content }: Item): Said | null => (content._tag === 'UserMessage' ? content : null)

/** What came after the last message that wasn't about a failed check, nor sent by itself after a limit. */
const roundsOf = (items: ReadonlyArray<Item>, since: number) => {
  const start = items.findLastIndex((item) => {
    const message = messageIn(item)
    return message !== null && message.by !== 'check' && message.by !== 'limit'
  })
  return items.slice(start + 1).filter(({ at = 0 }) => at >= since)
}
const isSent = (item: Item) => messageIn(item)?.by === 'check'

/** What it says apart from how long it took, and when, which is never the same. */
const gist = (output: string) =>
  output
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:\.\d+)?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s|sec|seconds?|m|min|minutes?)\b/g, '')
    .replace(/\s+/g, ' ')

export type AfterFailure =
  | { readonly _tag: 'Fix'; readonly command: string; readonly output: string }
  | { readonly _tag: 'GiveUp'; readonly why: string }

/** What to do about a check that failed. Null when the last thing in a thread is no such check. */
export const afterFailure = (items: ReadonlyArray<Item>, since: number): AfterFailure | null => {
  const last = checkIn(items)
  if (last?.status !== 'failed') return null
  const { command, output } = last.content
  const rounds = roundsOf(items, since)
  const isRepeated = rounds.some(
    ({ content, id, status }) =>
      id !== last.id && content._tag === 'Check' && status === 'failed' && gist(content.output) === gist(output),
  )
  if (isRepeated) return { _tag: 'GiveUp', why: 'the check says the same as before' }
  if (rounds.filter(isSent).length >= TRIES)
    return { _tag: 'GiveUp', why: `the check still fails after ${TRIES} tries` }
  return { _tag: 'Fix', command, output }
}

/** Whether the agent was working on a check that failed, also when a limit came in between. */
export const wasFixing = (items: ReadonlyArray<Item>) => {
  const last = items.findLast((item) => {
    const message = messageIn(item)
    return message !== null && message.by !== 'limit'
  })
  return last !== undefined && isSent(last)
}

/** Whether it all began with news of a pull request, sent by the app or by the user with Fix or Address. Going on is about what was asked before, also by a click, and so is how a command of the user's ended. */
export const isForPullRequest = (items: ReadonlyArray<Item>) => {
  const request = items
    .map(messageIn)
    .findLast((message) => message && message.by !== 'check' && !message.ran && !isGoingOn(message))
  if (!request) return false
  return request.by === 'pullRequest' || (request.by === undefined && placesOf(request.text, PUSH_IT).length > 0)
}
