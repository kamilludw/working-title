import {
  type Errand,
  type Failure,
  formerly,
  type Item,
  isActive,
  isChecking,
  type Message,
  type Obstacle,
  type PlanUse,
  type QueuedMessage,
  queuesForCheck,
  type Thread,
  type ThreadState,
  type Timer,
  type UsageLimit,
} from './domain.ts'
import type { LimitPreferences } from './preferences.ts'
import { isCleared, toHandOver } from './transcript.ts'

/** The agent's clock may be a little behind, and too early would only fail again. */
const AFTER = 60_000
export const continuesAt = (resetsAt: number) => resetsAt + AFTER

/** Whether a limit was reset since it was read, so that nobody knows how much of it is used now. */
export const isOver = ({ resetsAt }: Pick<UsageLimit, 'resetsAt'>, now: number) => resetsAt !== null && resetsAt <= now

/** Of the account's limits, the one that keeps it from working. */
export const limitReached = (limits: ReadonlyArray<UsageLimit>, now: number): UsageLimit | null => {
  const reached = limits.filter(
    ({ percent, resetsAt }) => percent >= 100 && (resetsAt === null || continuesAt(resetsAt) > now),
  )
  const general = reached.filter(({ model }) => model === null)
  // All of them have to be over.
  const last = ({ resetsAt }: UsageLimit) => resetsAt ?? Number.MAX_VALUE
  return (general.length > 0 ? general : reached).toSorted((a, b) => last(b) - last(a))[0] ?? null
}

export const isNearlyUsedUp = ({ percent }: Pick<UsageLimit, 'percent'>) => percent > 90
export const counts = ({ model }: UsageLimit, modelName: string | null) =>
  model === null || modelName?.includes(model) === true

/** The fullest limit that counts for a model, when less than a tenth is left. */
export const limitNear = (
  limits: ReadonlyArray<UsageLimit>,
  modelName: string | null,
  now: number,
): UsageLimit | null => {
  const near = limits.filter((limit) => isNearlyUsedUp(limit) && !isOver(limit, now) && counts(limit, modelName))
  return near.toSorted((a, b) => b.percent - a.percent)[0] ?? null
}

/**
 * How much of the week is used, and until when: the fullest limit that is longer than some hours and counts for a
 * model, or for every one without a name. Not one that is over by `from`. Null when there is none.
 */
export const weekOf = (
  limits: ReadonlyArray<UsageLimit>,
  modelName: string | null,
  from: number,
): UsageLimit | null => {
  const weeks = limits.filter(
    (limit) => !limit.period.includes('hour') && !isOver(limit, from) && counts(limit, modelName),
  )
  return weeks.toSorted((a, b) => b.percent - a.percent)[0] ?? null
}

/**
 * Later than 12 hours its moment has passed, and an agent that starts by itself would be a surprise. The two minutes
 * are for the wait after a sleep, which mustn't be what makes it late.
 */
export const LATE = 12 * 3_600_000 + 2 * 60_000

/** Whether a message waits for the end of a limit, or a sign-in. Long after that it only goes when the user sends it. */
export const isTimed = ({ queue }: Pick<Thread, 'queue'>) => queue.some(({ at }) => at !== undefined)

/**
 * The queue without the line that waits for a sign-in. Nobody knows when that comes, so the line holds up nothing else,
 * and its `at` is no moment to go on.
 */
export const besideSignIn = (queue: ReadonlyArray<QueuedMessage>) => queue.filter(({ signIn }) => signIn === undefined)

/** What Send sends. What waits for a sign-in only once nothing of the user's does. */
export const firstToSend = (queue: ReadonlyArray<QueuedMessage>) => besideSignIn(queue)[0] ?? queue[0]

/** When a chat goes on by itself after a limit. Undefined when nothing waits for that. */
export const resumesAt = ({ queue }: Pick<Thread, 'queue'>) => besideSignIn(queue)[0]?.at

/** Whether an agent is still to wake itself, by the timer it told of last. */
export const isAhead = (timer: Timer | null, now: number) => timer !== null && (timer.at ?? Number.MAX_VALUE) > now

/** What waits in the queue until the user sends it. */
export const waitingIn = ({ archived, queue, state }: Pick<Thread, 'archived' | 'queue' | 'state'>) =>
  archived || isActive(state) || queuesForCheck(state) || resumesAt({ queue }) !== undefined ? [] : besideSignIn(queue)

/** What says why the last turn failed. Null once there is a newer message. */
const failedItemIn = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(
    ({ content, status }) => content._tag === 'UserMessage' || (content._tag === 'Notice' && status === 'failed'),
  )
  return last?.content._tag === 'Notice' ? { ...last, content: last.content } : null
}
const failureIn = (items: ReadonlyArray<Item>) => failedItemIn(items)?.content ?? null

/** What keeps a thread from going on. */
export const obstacleIn = (items: ReadonlyArray<Item>): Obstacle | null => failureIn(items)?.obstacle ?? null

/**
 * The message that a failure kept from the agent: the user's, or what the user agreed that the agent hears. Not with an
 * obstacle that has its own ways to go on.
 */
export const unsentIn = (items: ReadonlyArray<Item>): (Message & { readonly by?: Errand }) | null => {
  const failure = failureIn(items)
  if (!failure || (failure.obstacle && failure.obstacle._tag !== 'CutOff')) return null
  const last = items.findLast(({ content }) => content._tag === 'UserMessage')
  // It is interrupted when the user stopped it, or when it is still in the queue or the message box.
  if (last?.status !== 'failed' || last.content._tag !== 'UserMessage') return null
  const { by, images = [], list, ran, text, upTo } = last.content
  // What a check or a pull request had to say may no longer be so, and a round has the time in it.
  if (by === 'check' || by === 'gone' || by === 'pullRequest' || by === 'keepGoing') return null
  // Whoever asked for it no longer waits.
  if (by === 'review') return null
  return {
    text,
    images,
    ...(upTo !== undefined && { upTo }),
    ...(by && { by }),
    ...(ran && { ran }),
    ...(list && { list }),
  }
}

type Owner = Pick<Thread, 'account' | 'providerThreadOf'>
/** Whether an obstacle still keeps a thread from going on. A limit is no longer about this account after a switch. */
export const isInTheWay = ({ account, providerThreadOf }: Owner, obstacle: Obstacle) =>
  obstacle._tag === 'CutOff'
    ? // A fork by an older version has it in what it copied.
      obstacle.unsent === true || providerThreadOf !== null
    : providerThreadOf === account ||
      // A new sign-in is how to go on after this one, not the end of it.
      (obstacle._tag === 'SignedOut' && providerThreadOf === formerly(account))

/** What a thread can go on after. */
export const stoppedBy = (thread: Owner & Pick<Thread, 'state'>): Obstacle | null => {
  const obstacle = thread.state._tag === 'Failed' ? thread.state.obstacle : undefined
  return obstacle && isInTheWay(thread, obstacle) ? obstacle : null
}

/**
 * The same for all threads that a limit stopped until the same moment. Null when nobody knows when that is. To the
 * minute, as Claude tells it a little differently each time.
 */
export const limitOf = (thread: Owner & Pick<Thread, 'state'>) => {
  const obstacle = stoppedBy(thread)
  if (obstacle?._tag !== 'Limit' || obstacle.resetsAt === null) return null
  const { resetsAt } = obstacle
  return { ...obstacle, resetsAt, key: `${thread.account} ${Math.round(resetsAt / 60_000)}` }
}

/** An agent may answer with what was so a minute ago, when the limit had yet to be reached. */
const STALE = 60_000

/**
 * Whether the limit that stopped a thread was lifted before its time, by what its account has used. In doubt it wasn't:
 * a model's own limit can go by the name of the general one, so none may be nearly used up.
 */
export const isLifted = (thread: Owner & Pick<Thread, 'state'>, { allowed, limits }: PlanUse, now: number) => {
  const stop = limitOf(thread)
  if (!stop?.limit || isOver(stop, now) || !allowed || limits.some(({ percent }) => percent > 90)) return false
  const { model, period } = stop.limit
  return limits.some((limit) => limit.model === model && limit.period === period)
}
/** What a chat then says about it: that it was over by `now`, when the account was asked. Null if that was too soon after the stop. */
export const liftedIn = (items: ReadonlyArray<Item>, now: number) => {
  const item = failedItemIn(items)
  if (item?.content.obstacle?._tag !== 'Limit' || (item.at ?? now) + STALE > now) return null
  const obstacle: Obstacle = { ...item.content.obstacle, resetsAt: now - AFTER }
  return { ...item, content: { ...item.content, obstacle } }
}

/** How often a thread goes on by itself before the user says something. */
const TIMES = 3
/** What goes later would be a surprise, unless the user wants that. */
export const FEW_HOURS = 12 * 3_600_000

/** How long a chat waits for the end of a limit, to go on by itself: at most those hours, or as long as it takes. */
export type Waits = 'off' | 'hours' | 'always'
export const waitsOf = ({ always, goOn }: LimitPreferences): Waits => (goOn ? (always ? 'always' : 'hours') : 'off')

/** Whether a thread that a limit has stopped may go on by itself. Not again after a time that led to nothing. */
export const mayGoOnAlone = (
  thread: Owner & Pick<Thread, 'archived' | 'queue' | 'state'>,
  items: ReadonlyArray<Item>,
  waits: Waits,
  now: number,
) => {
  const limit = limitOf(thread)
  if (waits === 'off' || !limit || thread.archived || resumesAt(thread) !== undefined || isAskedToReview(items))
    return false
  if (limit.resetsAt <= now || (waits === 'hours' && limit.resetsAt - now > FEW_HOURS)) return false
  const since = items.slice(
    items.findLastIndex(({ content }) => content._tag === 'UserMessage' && content.by === undefined) + 1,
  )
  const times = since.flatMap(({ content }, at) =>
    content._tag === 'UserMessage' && content.by === 'limit' ? [at] : [],
  )
  const last = times.at(-1)
  if (last === undefined) return true
  const didSomething = since
    .slice(last + 1)
    .some(({ content }) => !['UserMessage', 'Notice', 'Slept'].includes(content._tag))
  return didSomething && times.length < TIMES
}

/** `asks` is since when a question of its agent is open. In the archive it needs nobody. */
type Asked = Pick<Thread, 'archived'> & { readonly asks: number | null }
export const idleOf = ({ archived, asks }: Asked): Extract<ThreadState, { _tag: 'Idle' }> => ({
  _tag: 'Idle',
  ...(!archived && asks !== null && { asks }),
})

/**
 * How a turn leaves a thread. After a failure with no way to go on, an open question is what there is to do, as after a
 * restart. The chat says itself what failed.
 */
export const endedAs = (failure: Failure | null, thread: Asked): ThreadState =>
  failure === null || (!failure.obstacle && thread.asks !== null) ? idleOf(thread) : { _tag: 'Failed', ...failure }

/** The same state, with the question that is open now if it is idle. */
export const restingAs = (state: ThreadState, thread: Asked) =>
  state._tag === 'Idle' && !isChecking(state) ? idleOf(thread) : state

/**
 * How a thread starts with the app: idle, unless something still keeps it from going on. `cutAt`: when the app last cut
 * any off.
 */
export const stateAtStart = (
  thread: Owner & Asked,
  items: ReadonlyArray<Item>,
  cutAt: number | null = null,
): ThreadState => {
  const failure = failureIn(items)
  if (!failure?.obstacle) return idleOf(thread)
  const obstacle: Obstacle =
    failure.obstacle._tag === 'CutOff'
      ? {
          _tag: 'CutOff',
          ...(unsentIn(items) !== null && { unsent: true }),
          ...(cutAt !== null && failure.obstacle.at === cutAt && { at: cutAt }),
        }
      : failure.obstacle
  return isInTheWay(thread, obstacle) ? { _tag: 'Failed', reason: failure.text, obstacle } : idleOf(thread)
}

export const GO_ON: Message = { text: 'Go on where you stopped.', images: [] }
export const SIGNED_IN: Message = {
  text: 'The AWS sign-in works again. Do what you couldn’t do without it, then give the whole report again.',
  images: [],
}
/** Without `by` it was the user's click. */
const APPS_WORDS = [GO_ON.text, SIGNED_IN.text]
/** Whether a message says what the user wants. Going on only takes a click, and how their command ended is no wish. */
export const isOwnWords = ({ by, ran, text }: Pick<Message, 'ran' | 'text'> & { readonly by?: Errand }) =>
  by === undefined && ran === undefined && !APPS_WORDS.includes(text)
/** Other errands of the app, and a click to go on, say nothing of how a command ended. */
const mayTellEnded = ({ content }: Item) =>
  content._tag === 'UserMessage' &&
  (content.by === 'ended' || (content.by === undefined && !APPS_WORDS.includes(content.text)))
/** The commands that went on after their turn and ended since the user's newest message, which their agent doesn't know. */
export const endedUnheard = (items: ReadonlyArray<Item>) =>
  items.slice(items.findLastIndex(mayTellEnded) + 1).flatMap(({ content }) => {
    const command = content._tag === 'Notice' && content.ended ? items.find(({ id }) => id === content.ended) : null
    return command?.content._tag === 'Command' ? [{ status: command.status, ...command.content }] : []
  })
/** Whether another agent asked for what a chat does now, or did last, and waits for it. */
export const isAskedToReview = (items: ReadonlyArray<Item>) => {
  const last = items.findLast(({ content }) => content._tag === 'UserMessage')
  return last?.content._tag === 'UserMessage' && last.content.by === 'review'
}
/** Whether the user has written in a chat that another agent began, also what waits there. Then only they put it away. */
export const belongsToUser = ({ queue }: Pick<Thread, 'queue'>, items: ReadonlyArray<Item>) =>
  queue.length > 0 || items.some(({ content }) => content._tag === 'UserMessage' && isOwnWords(content))
/** Whether a message only makes the agent go on with what it was asked before, by itself or by a click. */
export const isGoingOn = ({ by, text }: { readonly by?: Errand; readonly text: string }) =>
  by === 'limit' ||
  by === 'signIn' ||
  by === 'ended' ||
  // Most rounds of Keep going ask for more than that.
  ((by === undefined || by === 'keepGoing') && APPS_WORDS.includes(text))

/** Makes another agent go on. When none has done anything yet, nothing is handed over, so it gets the messages again. */
export const takeOver = (items: ReadonlyArray<Item>): Message => {
  if (toHandOver(items).length > 0) return GO_ON
  const messages = items
    .slice(items.findLastIndex(isCleared) + 1)
    .flatMap(({ content }) => (content._tag === 'UserMessage' && content.text !== GO_ON.text ? [content] : []))
  if (messages.length === 0) return GO_ON
  const list = messages.at(-1)?.list
  return {
    // Once, also when it was sent to more than one agent in vain.
    text: [...new Set(messages.map(({ text }) => text))].join('\n\n'),
    images: [...new Set(messages.flatMap(({ images = [] }) => images))],
    ...(list && { list }),
  }
}
