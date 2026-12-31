import { bugSearchLine } from '../../shared/bugSearch.ts'
import {
  type Approval,
  askedAt,
  changeLine,
  type Item,
  isActive,
  lineInstead,
  type Thread,
} from '../../shared/domain.ts'
import { askingIn } from '../../shared/openQuestions.ts'
import type { Activity } from '../../shared/rpc/overview.ts'
import { checkIn, isLastWord } from '../../shared/transcript.ts'
import { progressOf } from '../../shared/workflow.ts'
import { checkFailed, lastWords } from '../Announcements.ts'

const LONGEST = 300
const oneLine = (text: string) => text.slice(0, LONGEST).replace(/\s+/g, ' ').trim()

const textOf = ({ content, status }: Item): string => {
  switch (content._tag) {
    case 'UserMessage':
      return oneLine(lineInstead(content, status) ?? content.text)
    case 'AgentMessage':
    case 'Proposal':
      return lastWords(content.text)
    case 'Notice':
      return oneLine(content.text)
    case 'Check':
      return oneLine(checkFailed(content.command))
    case 'BugSearch':
      return oneLine(bugSearchLine(content, status))
    case 'Command':
      return oneLine(content.says ?? content.command)
    case 'Tool':
      return oneLine(content.name)
    case 'FileChange':
      return oneLine(changeLine(status, content.changes))
    case 'Subagent':
      return oneLine([content.name, content.steps.at(-1)].filter(Boolean).join(': '))
    case 'Workflow':
      return oneLine(`${content.name}: ${progressOf(content, status)}`)
    default:
      return ''
  }
}

const lastWordIn = (items: ReadonlyArray<Item>) => {
  const check = checkIn(items)
  return items.findLast((item) => isLastWord(item, check) && textOf(item) !== '')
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
  thread: Pick<Thread, 'handed' | 'id' | 'queue' | 'state'>,
  {
    approvals,
    items,
    wokenAt = null,
  }: {
    readonly items: ReadonlyArray<Item>
    readonly approvals: ReadonlyArray<Approval>
    /** When the agent began the turn by itself, without a message. */
    readonly wokenAt?: number | null
  },
): Activity => {
  const { id: threadId, state } = thread
  const at = items.findLast((item) => item.at !== undefined)?.at ?? null
  const start = items.findLastIndex(({ content }) => content._tag === 'UserMessage' && !content.during)
  const turn = items.slice(start + 1).filter((item) => wokenAt === null || (item.at ?? 0) >= wokenAt)
  const asking = state._tag !== 'AwaitingApproval' && askedAt(state) !== null ? askingIn(items, thread) : []
  if (!isActive(state) || askedAt(state) !== null) {
    // A question is about this turn: what the agent said before would seem to belong to it. Its card says what it asks.
    const last =
      askedAt(state) === null
        ? lastWordIn(items)
        : (lastWordIn(turn.filter((item) => !asking.includes(item))) ?? items[start])
    const failed =
      last?.status === 'failed' &&
      ((last.content._tag === 'Notice' && last.content.obstacle?._tag !== 'CutOff') || last.content._tag === 'Check')
    return { threadId, line: last ? textOf(last) : '', failed, startedAt: null, at, approvals, asking }
  }
  const step = turn.findLast((item) => textOf(item) !== '')
  // It can take hours, while the agent only says that it waits.
  const workflow = turn.findLast(({ content, status }) => content._tag === 'Workflow' && status === 'running')
  const line = workflow ? textOf(workflow) : (planned(turn) ?? (step ? textOf(step) : ''))
  return { threadId, line, failed: false, startedAt: wokenAt ?? items[start]?.at ?? null, at, approvals: [], asking }
}
