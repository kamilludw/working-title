import { Cache, Clock, Effect, Exit } from 'effect'
import { SqlClient } from 'effect/sql'
import type { AccountId, ThreadId, UsageLimit } from '../../shared/domain.ts'
import { isOver, type Waits, waitsOf } from '../../shared/limits.ts'
import { isKeptGoing } from '../care/CareStore.ts'
import { Preferences } from '../Preferences.ts'
import { Threads } from '../Threads.ts'
import type { Tool } from './mcpServer.ts'
import { distance, moment } from './time.ts'

export const PLAN_LEFT: Tool = {
  name: 'plan_left',
  description:
    'How much of the user’s plan is used, when it resets, and the local time. Look before you start something big, such as many subagents, and between the rounds of a long run. A high number alone is no reason to stop or to ask.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
}

/** Like the app's own warning. A general limit that is nearly used up leaves no model to go on with. */
const littleLeft = (limits: ReadonlyArray<UsageLimit>) => {
  const near = limits.filter(({ percent }) => percent > 90)
  const general = near.filter(({ model }) => model === null)
  if (near.length === 0) return []
  const what =
    general.length > 0
      ? general.map(({ period }) => `of the ${period === 'Week' ? 'week' : period}`)
      : near.map(({ model }) => `for ${model}`)
  const start = general.length > 0 ? 'start nothing big' : 'start nothing big with it'
  return [`Little is left ${what.join(' and ')}: ${start}, and leave what you began so that it can be picked up.`]
}

/** `waits`: whether the chat goes on by itself once a limit that stopped it is over. */
export const planText = (all: ReadonlyArray<UsageLimit>, waits: Waits, now: number) => {
  const limits = all.filter((limit) => !isOver(limit, now))
  const time = `Now ${moment(now)}.`
  if (limits.length === 0) return `${time}\nNo plan limit is known for this account.`
  const used = limits.map(({ model, percent, period, resetsAt }) => {
    const resets = resetsAt === null ? '' : `, resets ${moment(resetsAt)} (in ${distance(resetsAt - now)})`
    return `${period}${model === null ? '' : `, only ${model}`}: ${Math.round(percent)}% used${resets}.`
  })
  const then = {
    off: 'it waits for the user',
    hours: 'it goes on by itself, unless that resets in more than 12 hours',
    always: 'it goes on by itself',
  }[waits]
  return [time, ...used, ...littleLeft(limits), `If a limit stops this chat, ${then}.`].join('\n')
}

/** Answers from one reading a minute for each account, as Claude may have to be started for it. */
export const makePlanLeft = Effect.gen(function* () {
  const threads = yield* Threads
  const preferences = yield* Preferences
  const sql = yield* SqlClient.SqlClient
  const readings = yield* Cache.makeWith((id: AccountId) => threads.usage(id), {
    capacity: 100,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? '1 minute' : 0),
  })
  return Effect.fnUntraced(function* (id: ThreadId) {
    const { account } = yield* threads.findThread(id)
    const limits = yield* Cache.get(readings, account).pipe(
      Effect.timeout('10 seconds'),
      Effect.catch(() => Effect.succeed(null)),
    )
    if (limits === null) return 'Error: nobody knows now how much of the plan is left. Go on as before.'
    const waits = waitsOf((yield* preferences.current).limits)
    const isKept = waits === 'off' && (yield* isKeptGoing(sql, id))
    return planText(limits, isKept ? 'hours' : waits, yield* Clock.currentTimeMillis)
  })
})
