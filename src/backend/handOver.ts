import { oneLine } from '../shared/asks.ts'
import { type Item, ItemId, type ThreadId } from '../shared/domain.ts'
import { isCleared, itemsAfter, joinedIn, numbered, restoredText } from '../shared/transcript.ts'
import type { ThreadRow } from './Store.ts'

/**
 * Not what came once the last message that it got was done with: other messages, files that the user put back, and what
 * it was asked beside its conversation.
 */
export const lastKnown = (items: ReadonlyArray<Item>) => {
  const got = items.findLastIndex(({ content, status }) => content._tag === 'UserMessage' && status === 'completed')
  const next = items.findIndex(
    ({ content }, at) => at > got && /^(UserMessage|FilesRestored|LeftOut|Merged)$/.test(content._tag),
  )
  return items[next - 1]?.id ?? null
}

/**
 * What to change in a thread before a message for another account than the last one: that one's conversation is put away
 * as a whole, and the account's own comes back if it has one. Null when there is nothing to change. What the user
 * cleared since is not brought back. The last item is the message.
 */
export const takeUp = (row: ThreadRow, items: ReadonlyArray<Item>): Partial<ThreadRow> | null => {
  const { account, context, providerThreadId, providerThreadOf, sharedSeen } = row
  if (account === providerThreadOf && providerThreadId !== null) return null
  const { [account]: own, ...others } = row.away
  const upTo = row.upTo ?? lastKnown(items)
  // Under a folder that the chat has left since, it would take its agent back there.
  const isLeft = row.moves?.isConversationLeft
  const away =
    providerThreadId === null || providerThreadOf === null || upTo === null || isLeft
      ? others
      : { ...others, [providerThreadOf]: { providerThreadId, sharedSeen, context, upTo } }
  if (own && !itemsAfter(items, own.upTo).some(isCleared)) return { ...own, providerThreadOf: account, away }
  if (providerThreadId === null && !own) return null
  return { providerThreadId: null, sharedSeen: null, context: null, upTo: null, away }
}

/** What the notice about an agent that went to a worktree, or back from one, starts with. */
export const WORKS_IN = 'Now works in '
export const BACK_IN_PROJECT = 'Back in the project folder.'

/** Their ids don't name a turn of the agent: the app makes them, and a subagent has that of its own conversation. */
const NOT_OF_A_TURN: ReadonlyArray<Item['content']['_tag']> = [
  'UserMessage',
  'Notice',
  'Check',
  'Sent',
  'Did',
  'ThrownAway',
  'FilesRestored',
  'Merged',
  'Answers',
  'Subagent',
  'LeftOut',
  'Examples',
  'BugSearch',
  'Reviewed',
  'Slept',
]

/**
 * Where a copy of a thread up to the item `at` can go on from. Null when the agent's conversation doesn't have what was
 * before that item, doesn't have it as a turn's first message, or was in another folder then. An agent that took over
 * was told what was before together with the first message that it got, so nothing can be cut off there: every such change
 * leaves a notice after that message, or after one before it that failed.
 */
export const cutAt = (row: ThreadRow, items: ReadonlyArray<Item>, at: number, cwd: string): ThreadRow['copyOf'] => {
  const { copyOf, moves, providerThreadId, providerThreadOf, upTo, wholes } = row
  // What came since, such as a merged fork, it has yet to hear.
  if (upTo !== null && itemsAfter(items, upTo).some(({ id }) => id === items[at]?.id)) return null
  const [message, ...after] = items.slice(at)
  // The line that says so comes after the first message that the summary got.
  const whole = wholes.find(({ item }) => items.findIndex(({ id }) => id === item) > at + 1)
  const own = whole
    ? { providerThreadId: whole.providerThreadId, account: whole.account, cwd: whole.cwd }
    : providerThreadId && providerThreadOf && { providerThreadId, account: providerThreadOf, cwd }
  // A copy that was sent nothing has none of its own yet.
  const from = providerThreadOf === null ? copyOf : own
  if (!from || from.cwd !== cwd) return null
  if (message?.content._tag !== 'UserMessage' || message.content.during) return null
  const before = items.slice(0, at)
  const got = before.findLastIndex(({ content, status }) => content._tag === 'UserMessage' && status === 'completed')
  // That the chat went to this project it heard with the first message that it got here.
  if (moves && moves.left.length > 0 && got <= items.findIndex(({ id }) => id === moves.since)) return null
  const failed = before.findIndex(({ content }, index) => index > got && content._tag === 'UserMessage')
  const isOther = [...(failed < 0 ? [] : before.slice(failed)), ...after].some(
    ({ content }) =>
      joinedIn(content) !== null ||
      (content._tag === 'Notice' && (content.text.startsWith(WORKS_IN) || content.text === BACK_IN_PROJECT)),
  )
  if (isOther || after.some(isCleared)) return null
  const next = after.findIndex(({ content }) => content._tag === 'UserMessage' && !content.during)
  const turn = next === -1 ? after : after.slice(0, next)
  const reply = turn.find(({ content }) => !NOT_OF_A_TURN.includes(content._tag))
  return { ...from, message: message.id, reply: reply?.id ?? null }
}

/** What a fork adds to the chat that it is merged into. The app's own notices and checks were about the fork. */
export const saidIn = (fork: ThreadId, items: ReadonlyArray<Item>): ReadonlyArray<Item> => {
  // How the fork's own agent came is said by the line above all this.
  const first = items.findIndex(({ content }) => joinedIn(content) !== null)
  // Two agents can give the same id.
  const idIn = (id: ItemId) => ItemId.make(`${fork}/${id}`)
  return items.flatMap((said, at): ReadonlyArray<Item> => {
    const { content, id, until } = said
    const item = { ...said, id: idIn(id), ...(until && { until: idIn(until) }) }
    switch (content._tag) {
      case 'Check':
      case 'ThrownAway':
      case 'FilesRestored':
      case 'Slept':
        return []
      // One that runs ends with the fork, and nothing would say so here.
      case 'BugSearch':
        return content.find === null ? [] : [item]
      case 'Notice':
        return at > first && content.joined
          ? [{ ...item, content: { _tag: 'Notice', text: content.text, joined: content.joined } }]
          : []
      case 'Did': {
        const { deed, step } = content
        return [{ ...item, content: { _tag: 'Did', deed, ...(step && { step: idIn(step) }) } }]
      }
      // The copy for undo is of the fork's folder.
      case 'Merged':
        return [{ ...item, content: { ...content, changes: [] } }]
      case 'AgentMessage': {
        const { always: _, asks: __, replies: ___, wentOn: ____, ...rest } = content
        return [{ ...item, content: rest }]
      }
      case 'UserMessage': {
        // How far a list is says the fork.
        const { list: _, upTo: __, ...rest } = content
        return [{ ...item, content: rest }]
      }
      default:
        return [item]
    }
  })
}

/**
 * What to change in a chat when a fork is merged with the item `line`: its agent hears of all from there on with the next
 * message, like one that comes back. One without a conversation is told everything, unless it has yet to copy one.
 */
export const toTell = (
  { copyOf, providerThreadId, upTo: known }: ThreadRow,
  before: ReadonlyArray<Item>,
  line: Item,
): Partial<ThreadRow> => {
  if (providerThreadId === null && copyOf === null) return {}
  const upTo = known ?? lastKnown([...before, line])
  return upTo === null ? { providerThreadId: null, copyOf: null, context: null } : { upTo }
}

/** For the first message in a copy of a chat, which has the files that the first chat went on with. */
export const FILES_AS_NOW =
  '<files>\nThe files are as they are now, and may have changes from after this point.\n</files>'

/** The same where they were put into a new worktree for it. */
export const FILES_OF_THEN = '<files>\nThe files are as they were at this point, in a folder of their own.\n</files>'

/** Most of what an agent is told of messages that never reached it, in characters, and of one of them if they are more. */
const MAX_MISSED = 60_000
const MAX_MESSAGE = 10_000
const shortened = (text: string) => {
  if (text.length <= MAX_MESSAGE) return text
  const [start, end] = [text.slice(0, MAX_MESSAGE / 2), text.slice(-MAX_MESSAGE / 2)].map((it) => it.toWellFormed())
  const count = (text.length - MAX_MESSAGE).toLocaleString('en')
  return `${start}\n[… ${count} characters left out. The user sees all of it.]\n${end}`
}
/** One may be what the agent refused as too long, and would then keep every later one from it too. */
const withinLimit = (lines: ReadonlyArray<string>) => {
  if (lines.join('').length <= MAX_MISSED) return lines
  const all = lines.map(shortened)
  const cut = all.findIndex((_, from) => all.slice(from).join('').length <= MAX_MISSED)
  return cut === 0 ? all : [`[… Older ones left out: ${cut}. The user sees them.]`, ...all.slice(cut)]
}

/** Whether the next message has something to tell with it. One that is still on its way tells what was before itself. */
export const hasMissed = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(({ content }) => /^(UserMessage|FilesRestored|LeftOut)$/.test(content._tag))
  return (last && last.content._tag !== 'UserMessage') || last?.status === 'failed' || last?.status === 'interrupted'
}

/** Which pull requests were merged or closed since the last message that an agent got, or it would go on with them. */
export const overBefore = (items: ReadonlyArray<Item>, message: Item) => {
  const earlier = items.slice(
    0,
    items.findIndex(({ id }) => id === message.id),
  )
  const got = earlier.findLastIndex(({ content, status }) => content._tag === 'UserMessage' && status === 'completed')
  const lines = earlier.slice(got + 1).flatMap(({ content }) => {
    if (content._tag !== 'Notice' || !content.over) return []
    const { branch, number, state } = content.over
    return [`Pull request #${number} (${oneLine(branch)}) was ${state}. New commits on that branch are not in it.`]
  })
  return lines.length === 0 ? null : `<pull_request>\n${[...new Set(lines)].join('\n')}\n</pull_request>`
}

/**
 * What an agent has yet to hear before a message: what was sent since the last one it got, what the user undid, and
 * what it said itself beside its conversation. A new conversation got none, whatever an earlier one did.
 */
export const missedBefore = (items: ReadonlyArray<Item>, message: Item, isNew: boolean) => {
  const earlier = items.slice(
    0,
    items.findIndex(({ id }) => id === message.id),
  )
  const got = earlier.findLastIndex((item) =>
    isNew ? isCleared(item) : item.content._tag === 'UserMessage' && item.status === 'completed',
  )
  const since = earlier.slice(got + 1).map(({ content }) => content)
  const sent = since.flatMap((content) => (content._tag === 'UserMessage' ? [content] : []))
  const restored = since.flatMap((content) => (content._tag === 'FilesRestored' ? [restoredText(content)] : []))
  const leftOut = since.flatMap((content) => (content._tag === 'LeftOut' ? content.lines : []))
  const now = message.content._tag === 'UserMessage' ? message.content.text : ''
  // The user may have sent it again.
  const lines = withinLimit(
    sent
      .filter(({ text }, at) => !now.includes(text) && sent.findLastIndex((other) => other.text === text) === at)
      .map(({ by, text }) => `${by ? 'The app' : 'User'}: ${text}`),
  )
  return {
    images: sent.flatMap(({ images = [] }) => images),
    texts: [
      ...(lines.length > 0
        ? [
            `<not_received>\nSent before this message, but it never reached you:\n\n${lines.join('\n\n')}\n</not_received>`,
          ]
        : []),
      ...(leftOut.length > 0
        ? [
            `<left_out>\nAsked by the app, you said that your last reply left this out. The user sees it below that:\n\n${numbered(leftOut)}\n</left_out>`,
          ]
        : []),
      ...(restored.length > 0 ? [`<files_restored>\n${restored.join('\n')}\n</files_restored>`] : []),
    ],
  }
}
