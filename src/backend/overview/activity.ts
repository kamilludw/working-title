import { type Approval, type Item, isActive, type Thread } from '../../shared/domain.ts'
import type { Activity } from '../../shared/rpc/overview.ts'
import { lastWords } from '../Announcements.ts'

const LONGEST = 300
const oneLine = (text: string) => text.slice(0, LONGEST).replace(/\s+/g, ' ').trim()

/** What tells how a chat stands while it is idle: the last thing said, or why it went no further. */
export const isLastWord = ({ content, status }: Item) =>
  content._tag === 'AgentMessage' || content._tag === 'Proposal' || (content._tag === 'Notice' && status === 'failed')

const textOf = ({ content }: Item): string => {
  switch (content._tag) {
    case 'AgentMessage':
    case 'Proposal':
      return lastWords(content.text)
    case 'Notice':
      return oneLine(content.text)
    case 'Command':
      return oneLine(content.command)
    case 'Tool':
      return oneLine(content.name)
    case 'FileChange':
      return oneLine(`Changed ${content.changes.map(({ path }) => path).join(', ')}`)
    case 'Subagent':
      return oneLine([content.name, content.steps.at(-1)].filter(Boolean).join(': '))
    default:
      return ''
  }
}

/** Its plan says more than each of the many steps on the way, and is calmer to look at. */
const planned = (turn: ReadonlyArray<Item>) => {
  const plan = turn.findLast(({ content }) => content._tag === 'Plan')?.content
  const steps = plan?._tag === 'Plan' ? plan.steps : []
  const now = steps.findIndex(({ status }) => status === 'running')
  return now < 0 ? null : `${now + 1} of ${steps.length}: ${oneLine(steps[now]?.text ?? '')}`
}

/** `items` may leave out what came before the last word of an idle thread. */
export const activityOf = (
  { id: threadId, state }: Pick<Thread, 'id' | 'state'>,
  { approvals, items }: { readonly items: ReadonlyArray<Item>; readonly approvals: ReadonlyArray<Approval> },
): Activity => {
  const at = items.findLast((item) => item.at !== undefined)?.at ?? null
  if (!isActive(state) || state._tag === 'AwaitingApproval') {
    const last = items.findLast((item) => isLastWord(item) && textOf(item) !== '')
    const failed = last?.content._tag === 'Notice'
    return { threadId, line: last ? textOf(last) : '', failed, startedAt: null, at, approvals }
  }
  const start = items.findLastIndex(({ content }) => content._tag === 'UserMessage')
  const turn = items.slice(start + 1)
  const step = turn.findLast((item) => textOf(item) !== '')
  const line = planned(turn) ?? (step ? textOf(step) : '')
  return { threadId, line, failed: false, startedAt: items[start]?.at ?? null, at, approvals: [] }
}
