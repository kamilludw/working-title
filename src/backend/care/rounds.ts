import { Schema } from 'effect'
import { AccountId, type Item, Settings, type Thread, UsageLimit } from '../../shared/domain.ts'
import { continuesAt, isAhead, isNearlyUsedUp } from '../../shared/limits.ts'
import { agentsIn } from '../../shared/workflow.ts'

const MINUTE = 60_000
/** How long a round waits for a command or timer that the agent left. A dev server never ends. */
const PATIENCE = 15 * MINUTE
/** The end of a command wakes Claude by itself, a moment later. */
const TO_WAKE = 10_000
/** After how many minutes to try again when the agent's service has trouble. Then always the last. */
const PAUSES = [5, 10, 20, 30]
/** A limit that lasts longer is for the user to deal with. */
export const LONGEST_WAIT = 12 * 60 * MINUTE
/** A round with no more steps, and no changed file, got nowhere. */
const FEW_STEPS = 3

/** How a chat is kept going. */
export const Going = Schema.Struct({
  /** When the user switched it on. */
  since: Schema.Number,
  /** No round begins from then on. */
  until: Schema.Number,
  /** Whether the user gave that time. */
  isGiven: Schema.Boolean,
  /** Whether a round has waited for what runs. */
  hasWaited: Schema.Boolean,
  /** The empty rounds just before this. A second one ends it. */
  empty: Schema.Literals([0, 1]),
  /** The turns that failed just before this. */
  tries: Schema.Int,
  next: Schema.Union([
    /** The end of a turn says. */
    Schema.TaggedStruct('AfterTurn', {}),
    /** Once nothing runs that the agent left, or at that moment. */
    Schema.TaggedStruct('OnceQuiet', { at: Schema.Number }),
    Schema.TaggedStruct('At', { at: Schema.Number }),
  ]),
  /** What it does about the plan's week. Not there until somebody could tell how much of that is used. */
  week: Schema.optionalKey(
    Schema.Union([
      /** Leaves the user the last tenth. */
      Schema.TaggedStruct('Spares', {}),
      /** Little was left when the user switched it on, so they want that used. */
      Schema.TaggedStruct('Spends', {}),
      /** The round that puts things in order has begun. */
      Schema.TaggedStruct('Last', {
        used: UsageLimit,
        /** Whose week that is. Not there from an older build. */
        of: Schema.optionalKey(Schema.Struct({ account: AccountId, model: Settings.fields.model })),
      }),
    ]),
  ),
})
export type Going = typeof Going.Type

/** Why it ended, unless the user did that. */
export type Why = 'done' | 'time' | 'empty' | 'week' | 'limit' | 'failed'
export type Step =
  | { readonly _tag: 'Stay' }
  | { readonly _tag: 'Wait'; readonly going: Going }
  | { readonly _tag: 'Send'; readonly going: Going }
  | { readonly _tag: 'End'; readonly why: Why }

const lastMessage = (items: ReadonlyArray<Item>) => items.findLastIndex(({ content }) => content._tag === 'UserMessage')

/** Whether the agent's last reply since then begins with what it was asked to say at the end. */
export const saysDone = (items: ReadonlyArray<Item>, since: number) => {
  const at = lastMessage(items)
  if ((items[at]?.at ?? 0) < since) return false
  const reply = items.slice(at + 1).findLast(({ content }) => content._tag === 'AgentMessage')?.content
  const [line = ''] = reply?._tag === 'AgentMessage' ? reply.text.trim().split('\n') : []
  return /^nothing left$/i.test(line.replace(/[^\p{L} ]/gu, '').trim())
}

/** Whether the last turn was a round since then in which the agent said that it changed nothing, and did little. */
export const wasShort = (items: ReadonlyArray<Item>, since: number) => {
  const at = lastMessage(items)
  const message = items[at]
  if (message?.content._tag !== 'UserMessage' || message.content.by !== 'keepGoing') return false
  if ((message.at ?? 0) < since) return false
  const steps = items.slice(at + 1).map(({ content }) => {
    if (content._tag === 'FileChange') return Number.POSITIVE_INFINITY
    if (content._tag === 'Subagent') return 1 + content.steps.length
    if (content._tag === 'Workflow') return content.phases.reduce((sum, phase) => sum + agentsIn(phase), 1)
    return content._tag === 'Command' || content._tag === 'Tool' ? 1 : 0
  })
  return steps.reduce((sum, more) => sum + more, 0) <= FEW_STEPS
}

/** The rounds since then that didn't fail. */
export const roundsIn = (items: ReadonlyArray<Item>, since: number) =>
  items.filter(({ at = 0, content }, index) => {
    if (content._tag !== 'UserMessage' || content.by !== 'keepGoing' || at < since) return false
    const after = items.slice(index + 1)
    const end = after.findIndex((item) => item.content._tag === 'UserMessage')
    return !after
      .slice(0, end < 0 ? undefined : end)
      .some((item) => item.content._tag === 'Notice' && item.status === 'failed')
  }).length

const afterFailure = (going: Going, state: Thread['state'], now: number): Step => {
  const obstacle = state._tag === 'Failed' ? state.obstacle : undefined
  const later = (at: number): Step => ({
    _tag: 'Wait',
    going: { ...going, tries: going.tries + 1, next: { _tag: 'At', at } },
  })
  switch (obstacle?._tag) {
    case 'Limit': {
      const at = obstacle.resetsAt === null ? Number.POSITIVE_INFINITY : continuesAt(obstacle.resetsAt)
      return at >= going.until || at - now > LONGEST_WAIT + MINUTE ? { _tag: 'End', why: 'limit' } : later(at)
    }
    case 'Busy':
    case 'Offline':
    // By a sleep, or the end of an agent that had set a timer. A quit doesn't get here.
    case 'CutOff':
      return later(now + (PAUSES[going.tries] ?? 30) * MINUTE)
    default:
      return { _tag: 'End', why: 'failed' }
  }
}

/** What is next when the user switches it on in a chat whose agent does nothing: an old failure may be over by now. */
export const firstNext = (state: Thread['state'], now: number): Going['next'] => {
  if (state._tag !== 'Failed') return { _tag: 'AfterTurn' }
  const resetsAt = state.obstacle?._tag === 'Limit' ? state.obstacle.resetsAt : null
  return resetsAt !== null && continuesAt(resetsAt) > now ? { _tag: 'AfterTurn' } : { _tag: 'At', at: now }
}

type Whose = Pick<Thread, 'account' | 'settings'>
/** After a switch the week that ran out is no longer the one that the chat uses. */
const afterSwitch = (going: Going, { account, settings }: Whose): Going => {
  const of = going.week?._tag === 'Last' ? going.week.of : undefined
  const isOther = of !== undefined && (of.account !== account || of.model !== settings.model)
  return isOther ? { ...going, week: { _tag: 'Spares' } } : going
}

/**
 * What to do about the week by how much of it is used now, when the user switches it on and before each round. `used` is
 * null when nobody can tell, or when it soon starts anew.
 */
export const minding = (going: Going, used: UsageLimit | null, { account, settings }: Whose): Going => {
  if (used === null) return going
  if (!isNearlyUsedUp(used)) return { ...going, week: { _tag: 'Spares' } }
  if (going.week === undefined) return { ...going, week: { _tag: 'Spends' } }
  if (going.week._tag !== 'Spares') return going
  return { ...going, week: { _tag: 'Last', used, of: { account, model: settings.model } } }
}

/**
 * What to do about a chat that is kept going, while its agent does nothing. `isEmpty`: the last turn was a round that got
 * nowhere. `failed`: it failed, also when the state only tells of an open question. `isQueued`: a message of the user's
 * is next, or going on with one.
 */
export const nextRound = (
  before: Going,
  { background, state, timer, ...whose }: Whose & Pick<Thread, 'background' | 'state' | 'timer'>,
  items: ReadonlyArray<Item>,
  isEmpty: boolean,
  now: number,
  failed = false,
  isQueued = false,
): Step => {
  const going = afterSwitch(before, whose)
  const { next } = going
  const hasFailed = failed || state._tag === 'Failed'
  const send: Step = { _tag: 'Send', going: { ...going, next: { _tag: 'AfterTurn' } } }
  const isRunning = background.length > 0 || isAhead(timer, now)
  const isOver = now >= going.until
  if (next._tag !== 'AfterTurn') {
    if (isOver) return { _tag: 'End', why: 'time' }
    if (next._tag === 'OnceQuiet' && !isRunning)
      return { _tag: 'Wait', going: { ...going, next: { _tag: 'At', at: now + TO_WAKE } } }
    return next.at <= now ? send : { _tag: 'Stay' }
  }
  if (!hasFailed && going.week?._tag === 'Last')
    return isQueued && !isOver ? { _tag: 'Send', going } : { _tag: 'End', why: 'week' }
  if (!hasFailed && saysDone(items, going.since)) return { _tag: 'End', why: 'done' }
  if (isOver) return { _tag: 'End', why: 'time' }
  if (hasFailed) return afterFailure(going, state, now)
  const isIdle = isEmpty && !isRunning
  if (isIdle && going.empty === 1) return { _tag: 'End', why: 'empty' }
  const after: Going = { ...going, tries: 0, empty: isIdle ? 1 : 0 }
  if (isRunning && (isEmpty || !going.hasWaited))
    return { _tag: 'Wait', going: { ...after, hasWaited: true, next: { _tag: 'OnceQuiet', at: now + PATIENCE } } }
  return { _tag: 'Send', going: after }
}
