import { isInStep } from '../shared/did.ts'
import { type Item, type ItemId, type ItemStatus, lineInstead } from '../shared/domain.ts'
import { isLookBack } from '../shared/earlierChats.ts'
import { isReviewCall } from '../shared/secondOpinion.ts'
import { type Sent, wroteOf } from '../shared/sent.ts'
import { beginsTurn } from '../shared/transcript.ts'
import { alsoIn, alsoText } from './also.ts'

/** What the transcript shows as one thing: an item, or several commands, tools and thoughts in a row. */
export interface Row {
  /** Stays when more items join. */
  readonly key: string
  readonly items: readonly [Item, ...ReadonlyArray<Item>]
}

/** Not drawn at all, so nothing is found in it either. */
export const isSilent = (item: Item) => {
  const { content } = item
  return (
    isReviewCall(item) ||
    ((content._tag === 'Reasoning' || content._tag === 'AgentMessage') && content.text === '') ||
    (content._tag === 'Plan' && content.steps.length === 0) ||
    (content._tag === 'Did' && isInStep(content))
  )
}
/** Whatever went wrong or still runs stays in sight. */
const isFoldable = ({ content, status }: Item) =>
  status === 'completed' && ['Command', 'Tool', 'Reasoning'].includes(content._tag)

/** What can come after the last words of a turn, and be of it. */
const TOLD_LATER: ReadonlyArray<Item['content']['_tag']> = ['Examples', 'LeftOut', 'BugSearch', 'Sent', 'Did']
const isGiven = ({ content }: Item) => content._tag === 'Sent' || content._tag === 'Did'

export const toRows = (items: ReadonlyArray<Item>): ReadonlyArray<Row> => {
  const rows: Array<{ readonly key: string; readonly items: [Item, ...Array<Item>] }> = []
  for (const item of items) {
    if (isSilent(item)) continue
    const last = rows.at(-1)
    if (isGiven(item)) {
      // Steps between two of them go above, so that they are one line.
      const between = last && isFoldable(last.items[0]) ? last : null
      const at = rows.length - (between ? 2 : 1)
      const before = rows[at]
      if (before && isGiven(before.items[0])) {
        before.items.push(item)
        if (!between) continue
        rows.pop()
        const above = rows[at - 1]
        if (above && isFoldable(above.items[0])) above.items.push(...between.items)
        else rows.splice(at, 0, between)
        continue
      }
    }
    if (last && isFoldable(item) && isFoldable(last.items[0])) last.items.push(item)
    else rows.push({ key: item.id, items: [item] })
  }
  return rows
}

/**
 * The row that a turn which ended at `to` ended with. What its reply left out, what it gave others and what its change does
 * are told a moment later.
 */
export const endOfTurn = (rows: ReadonlyArray<Row>, to: number) => {
  const last = rows.findLastIndex(({ items: [{ at = 0 }] }) => at <= to)
  const next = rows.findIndex(({ items: [{ content }] }, at) => at > last && !TOLD_LATER.includes(content._tag))
  return last < 0 ? last : (next < 0 ? rows.length : next) - 1
}

const LONG_AFTER = 3_600_000
/** Whether so much time went by before a row that it has to say when it was. */
export const comesLate = (rows: ReadonlyArray<Row>, at: number) => {
  const [before, now] = [rows[at - 1]?.items.at(-1)?.at, rows[at]?.items[0].at]
  return before !== undefined && now !== undefined && now - before > LONG_AFTER
}

/** The next message that the user wrote, or the one before, from the row at `at`. That may be between two. */
export const ownMessage = (rows: ReadonlyArray<Row>, at: number, step: 1 | -1) => {
  const isOwn = ({ items: [{ content, status }] }: Row) =>
    content._tag === 'UserMessage' && lineInstead(content, status) === null
  const row =
    step === 1
      ? rows.find((row, index) => index > at && isOwn(row))
      : rows.findLast((row, index) => index < at && isOwn(row))
  return row?.items[0].id ?? null
}

export const isReply = (item: Item) =>
  !isSilent(item) && (item.content._tag === 'AgentMessage' || item.content._tag === 'Proposal')
/**
 * The agent's last words, when nothing that matters came after them. With `from`, the message whose reply was missed,
 * those of its turn, also when only news such as “Done: pnpm build” came since.
 */
export const replyAtEnd = (items: ReadonlyArray<Item>, from: ItemId | null = null) => {
  const start = items.findIndex(({ id }) => id === from)
  const matters = ({ content, status }: Item) =>
    status === 'failed' ||
    (content._tag !== 'Check' &&
      !TOLD_LATER.includes(content._tag) &&
      content._tag !== 'Slept' &&
      !(start >= 0 && content._tag === 'Notice' && content.news))
  const last = items.findLast((item) => !isSilent(item) && matters(item))
  if (!last || !isReply(last)) return null
  if (start < 0) return last
  // After a sign-in the agent gives the whole report again.
  const goesOn = ({ content }: Item) => content._tag === 'UserMessage' && content.by === 'signIn'
  const next = items.findIndex((item, index) => index > start && beginsTurn(item) && !goesOn(item))
  return items.slice(start, next < 0 ? items.length : next).findLast(isReply) ?? last
}

const isNextRound = ({ content }: Item) => content._tag === 'UserMessage' && content.by === 'keepGoing'
/**
 * What came after a reply so far: more of the same work, so that it was only a remark, or another turn. A round of a
 * chat that is kept going is more of the same.
 */
export const afterReply = (items: ReadonlyArray<Item>, reply: string): 'more' | 'another turn' | null => {
  const at = items.findLastIndex(({ id }) => id === reply)
  const isMore = (item: Item) =>
    !isSilent(item) &&
    item.content._tag !== 'Check' &&
    !TOLD_LATER.includes(item.content._tag) &&
    item.content._tag !== 'Slept' &&
    (item.content._tag !== 'Notice' || item.status === 'failed')
  const next = at < 0 ? undefined : items.slice(at + 1).find((item) => beginsTurn(item) || isMore(item))
  return next === undefined ? null : beginsTurn(next) && !isNextRound(next) ? 'another turn' : 'more'
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** The line of a thought to read without opening it: the newest while it goes on, then the first, as plain text. */
export const lineOf = (text: string, status: ItemStatus) =>
  (
    text
      .split('\n')
      .filter((line) => /[\p{L}\p{N}]/u.test(line))
      .at(status === 'running' ? -1 : 0) ?? ''
  )
    .replace(/^\s*(?:#+|>|[-*+]|\d+\.)\s+/, '')
    .replace(/\*\*|`/g, '')

/** The command or tool of a row in which everything else is a thought. */
export const onlyStep = (items: ReadonlyArray<Item>) => {
  const [step, another] = items.flatMap(({ content, id }) =>
    content._tag === 'Command' || content._tag === 'Tool' ? [{ id, content }] : [],
  )
  return another ? undefined : step
}

/**
 * Like "Ran 6 commands, read 3 files". What was only said or thought counts when there is nothing else, and a kind of
 * step that isn't named here as a tool.
 */
export const summaryOf = (items: ReadonlyArray<Item>) => {
  let [commands, searches, subagents, looks, others] = [0, 0, 0, 0, 0]
  const read = new Set<string>()
  const changed = new Set<string>()
  const sent: Array<Sent> = []
  for (const { content, status } of items)
    switch (content._tag) {
      case 'Command':
        commands++
        break
      case 'FileChange':
        if (status === 'completed') for (const { path } of content.changes) changed.add(path)
        break
      case 'Sent':
        sent.push(content)
        break
      case 'Did':
        break
      case 'Subagent':
        subagents++
        break
      case 'Tool':
        if (content.name.startsWith('Read ')) read.add(content.name)
        else if (isLookBack(content)) looks++
        else if (/^(Grep|Glob|WebSearch|Web search)\b/.test(content.name)) searches++
        else others++
        break
      case 'AgentMessage':
      case 'Check':
      case 'Plan':
      case 'Reasoning':
      case 'UserMessage':
        break
      default:
        others++
    }
  const text = [
    commands > 0 && `ran ${count(commands, 'command', 'commands')}`,
    read.size > 0 && `read ${count(read.size, 'file', 'files')}`,
    changed.size > 0 && `changed ${count(changed.size, 'file', 'files')}`,
    searches > 0 && `searched ${searches === 1 ? 'once' : `${searches} times`}`,
    looks > 0 && 'looked in earlier chats',
    others > 0 && `used ${count(others, 'tool', 'tools')}`,
    subagents > 0 && `started ${count(subagents, 'subagent', 'subagents')}`,
    alsoText(
      alsoIn(
        items.filter(({ content }) => content._tag === 'Did'),
        '',
      ),
    ),
    wroteOf(sent),
  ]
    .filter(Boolean)
    .join(', ')
  if (text === '') return items.every(({ content }) => content._tag === 'Reasoning') ? 'Thought' : 'Worked'
  return text.charAt(0).toUpperCase() + text.slice(1)
}
