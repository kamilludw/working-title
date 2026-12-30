import { basename } from 'node:path'
import { oneLine, PUSH_IT, placesOf } from '../../shared/asks.ts'
import type { Item, ItemContent } from '../../shared/domain.ts'
import { isGoingOn } from '../../shared/limits.ts'
import { checkIn } from '../../shared/transcript.ts'

/** How often in a row an agent gets a check that fails. */
export const TRIES = 3

type Said = Extract<ItemContent, { _tag: 'UserMessage' }>
const messageIn = ({ content }: Item): Said | null => (content._tag === 'UserMessage' ? content : null)

/** What the agent was sent about its check: that it failed, or that what it failed on is gone. */
const fixingBy = (item: Item) => {
  const by = messageIn(item)?.by
  return by === 'check' || by === 'gone' ? by : null
}

/** What came after the last message that wasn't about a check, nor one that `goesOn` holds for. */
const roundsOf = (items: ReadonlyArray<Item>, goesOn: (message: Said) => boolean) => {
  const start = items.findLastIndex((item) => {
    const message = messageIn(item)
    return message !== null && fixingBy(item) === null && !goesOn(message)
  })
  return items.slice(start + 1)
}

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
  // A click on Continue starts the count again.
  const rounds = roundsOf(items, ({ by }) => by === 'limit').filter(({ at = 0 }) => at >= since)
  // With a file back that was gone, it may well fail as at first.
  const sinceAsked = rounds.slice(rounds.findLastIndex((item) => fixingBy(item) === 'gone') + 1)
  const isRepeated = sinceAsked.some(
    ({ content, id, status }) =>
      id !== last.id && content._tag === 'Check' && status === 'failed' && gist(content.output) === gist(output),
  )
  if (isRepeated) return { _tag: 'GiveUp', why: 'the check says the same as before' }
  if (rounds.filter((item) => fixingBy(item) !== null).length >= TRIES)
    return { _tag: 'GiveUp', why: `the check still fails after ${TRIES} tries` }
  return { _tag: 'Fix', command, output }
}

/** Whether what is queued may build on what there is: the last check, however long ago, has passed. Also without any. */
export const mayBuildOn = (items: ReadonlyArray<Item>) =>
  (items.findLast(({ content }) => content._tag === 'Check')?.status ?? 'completed') === 'completed'

/** What there is to know once a check passes that had failed. Null when it doesn't, or the agent was never sent after it. */
export const fixedIn = (items: ReadonlyArray<Item>, since: number) => {
  const rounds = roundsOf(items, isGoingOn)
  const start = rounds.findIndex((item) => fixingBy(item) === 'check' && (item.at ?? 0) >= since)
  const first = rounds[start]
  if (!first || rounds.findLast(({ content }) => content._tag === 'Check')?.status !== 'completed') return null
  // Also from before the switch was on: that is what the agent was sent then.
  const printed = rounds
    .flatMap(({ content, status }) => (content._tag === 'Check' && status === 'failed' ? [content.output] : []))
    .join('\n')
  return { first: first.id, printed, isAsked: rounds.slice(start).some((item) => fixingBy(item) === 'gone') }
}
/** Whether a check printed the name of a file, with or without its folder. */
export const isNamed = (path: string, printed: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_.-])${RegExp.escape(basename(path))}(?![\\p{L}\\p{N}_-]|\\.[\\p{L}\\p{N}_])`, 'u').test(
    printed,
  )

export const askAboutGone = (gone: ReadonlyArray<string>) =>
  [
    'The check passes now, but what it failed on is gone:',
    ...gone.map((path) => `- ${oneLine(path)}`),
    'Put back what should still be checked, and fix it there. If it had to go, leave it and say why.',
  ].join('\n')
const PASSED = 'The check passed, but '
export const goneLine = ([first = '', ...others]: ReadonlyArray<string>) =>
  `${PASSED}${basename(first)}${others.length > 0 ? ` and ${others.length} more are` : ' is'} gone.`

const STOPPED = 'Stopped fixing: '
export const stoppedLine = (why: string) => `${STOPPED}${why}.`

const isOver = ({ content }: Item) =>
  content._tag === 'Notice' && [STOPPED, PASSED].some((line) => content.text.startsWith(line))

/**
 * What about its check the agent was working on, also when it was made to go on since. Null for anything else, and once
 * the chat says how that ended: the agent can still wake by itself.
 */
export const lastFixing = (items: ReadonlyArray<Item>) => {
  const last = items.findLast((item) => {
    const message = messageIn(item)
    return isOver(item) || (message !== null && !isGoingOn(message))
  })
  return last ? fixingBy(last) : null
}

/** Whether it all began with news of a pull request, sent by the app or by the user with Fix or Address. Going on is about what was asked before, also by a click, and so is how a command of the user's ended. */
export const isForPullRequest = (items: ReadonlyArray<Item>) => {
  const request = items
    .filter((item) => fixingBy(item) === null)
    .map(messageIn)
    .findLast((message) => message && !message.ran && !isGoingOn(message))
  if (!request) return false
  return request.by === 'pullRequest' || (request.by === undefined && placesOf(request.text, PUSH_IT).length > 0)
}
