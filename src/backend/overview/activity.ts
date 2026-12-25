import { type Approval, errandLine, type Item, isActive, type Thread } from '../../shared/domain.ts'
import type { Activity } from '../../shared/rpc/overview.ts'
import { checkIn } from '../../shared/transcript.ts'
import { checkFailed, lastWords } from '../Announcements.ts'

const LONGEST = 300
const oneLine = (text: string) => text.slice(0, LONGEST).replace(/\s+/g, ' ').trim()

const textOf = ({ content, status }: Item): string => {
  switch (content._tag) {
    case 'UserMessage':
      return oneLine(content.by === undefined ? content.text : errandLine(content.by, status))
    case 'AgentMessage':
    case 'Proposal':
      return lastWords(content.text)
    case 'Notice':
      return oneLine(content.text)
    case 'Check':
      return oneLine(checkFailed(content.command))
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

/** What tells how a chat stands: the last thing said, why it went no further, or a check that failed. */
const lastWordIn = (items: ReadonlyArray<Item>) => {
  const check = checkIn(items)
  const isOne = ({ content, id, status }: Item) =>
    content._tag === 'AgentMessage' ||
    content._tag === 'Proposal' ||
    (content._tag === 'Notice' && status === 'failed') ||
    (check?.status === 'failed' && id === check.id)
  return items.findLast((item) => isOne(item) && textOf(item) !== '')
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
  const start = items.findLastIndex(({ content }) => content._tag === 'UserMessage' && !content.during)
  const turn = items.slice(start + 1)
  if (!isActive(state) || state._tag === 'AwaitingApproval') {
    // A question is about this turn: what the agent said before would seem to belong to it.
    const last = isActive(state) ? (lastWordIn(turn) ?? items[start]) : lastWordIn(items)
    const failed =
      (last?.content._tag === 'Notice' && last.content.obstacle?._tag !== 'CutOff') || last?.content._tag === 'Check'
    return { threadId, line: last ? textOf(last) : '', failed, startedAt: null, at, approvals }
  }
  const step = turn.findLast((item) => textOf(item) !== '')
  const line = planned(turn) ?? (step ? textOf(step) : '')
  return { threadId, line, failed: false, startedAt: items[start]?.at ?? null, at, approvals: [] }
}
