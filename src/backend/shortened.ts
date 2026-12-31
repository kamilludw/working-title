import { type Item, type ItemId, isChecking, type Thread } from '../shared/domain.ts'
import { FROM_SUMMARY } from '../shared/transcript.ts'
import type { ProviderEvent } from './Driver.ts'
import { lastKnown } from './handOver.ts'
import { afterStartingOver } from './Memory.ts'
import type { ThreadRow } from './Store.ts'

const MINUTE = 60_000
/** With a plan, Claude keeps what it has read of a chat that long. Reading it again then costs a tenth. */
const CACHED = 60 * MINUTE
/** The copy is made in the last of those minutes, as most chats go on before. It has to begin while there is time. */
const FROM = 50 * MINUTE
const UNTIL = 58 * MINUTE
/** In tokens. */
const LONG = 200_000

/** Whether nothing runs or waits in a chat that is long, and soon expensive to come back to. */
export const isDue = (
  thread: Pick<
    Thread,
    | 'account'
    | 'archived'
    | 'background'
    | 'context'
    | 'provider'
    | 'providerThreadOf'
    | 'queue'
    | 'state'
    | 'timer'
    | 'worked'
  >,
  now: number,
) => {
  const { account, archived, background, context, provider, providerThreadOf, queue, state, timer, worked } = thread
  if (provider !== 'claude' || account !== providerThreadOf || archived) return false
  if (state._tag !== 'Idle' || isChecking(state) || queue.length > 0 || background.length > 0 || timer) return false
  const quiet = now - (worked?.to ?? now)
  return (context?.used ?? 0) >= LONG && quiet >= FROM && quiet < UNTIL
}

type Short = NonNullable<ThreadRow['short']>

/** The copy of a chat's conversation, by what its agent told as it shortened that. Null when it didn't. */
export const shortIn = (
  row: ThreadRow,
  events: ReadonlyArray<ProviderEvent>,
  { cwd, providerThreadId }: Pick<Short, 'cwd' | 'providerThreadId'>,
): Short | null => {
  const over = events.find((event) => event._tag === 'StartedOver')
  const end = events.at(-1)
  if (!over || end?._tag !== 'TurnEnded' || end.failure || !row.providerThreadId || !row.worked?.to) return null
  const filled = events.findLast((event) => event._tag === 'ContextUsed')
  const told = events.findLast((event) => event._tag === 'Notice' && event.summary !== undefined)
  return {
    ...{ of: row.providerThreadId, providerThreadId, cwd, from: row.worked.to + CACHED },
    context: filled?.context ?? null,
    sharedSeen: afterStartingOver(row.sharedSeen, over.readsMemory),
    summary: told?._tag === 'Notice' ? (told.summary ?? null) : null,
  }
}

const thousands = (count: number) => `${Math.round(count / 1000)}k`

/**
 * What to change in a chat that goes on from its copy, and what it says then, in the item `line`. Null when it goes on
 * with the whole: that is still cheap, or no longer what was copied. The last item is the message.
 */
export const goOnShort = (row: ThreadRow, items: ReadonlyArray<Item>, line: ItemId, now: number) => {
  const { account, context, providerThreadId, providerThreadOf, sharedSeen, short, upTo, wholes } = row
  const last = lastKnown(items)
  if (!short || short.of !== providerThreadId || account !== providerThreadOf || upTo !== null || last === null)
    return null
  if (now < short.from) return null
  const whole = { item: line, account, cwd: short.cwd, providerThreadId, sharedSeen, context, upTo: last }
  const sizes = context && short.context && `, ${thousands(context.used)} → ${thousands(short.context.used)} tokens`
  return {
    patch: {
      ...{ providerThreadId: short.providerThreadId, context: short.context, sharedSeen: short.sharedSeen },
      ...{ short: null, wholes: [...wholes, whole] },
    } satisfies Partial<ThreadRow>,
    notice: {
      ...{ _tag: 'Notice' as const, text: `${FROM_SUMMARY}${sizes ?? ''}.` },
      ...(short.summary && { summary: short.summary }),
    },
  }
}

/** What to change in a chat that takes back the conversation it had before the item `line`. Null when it can't. */
export const takeWhole = ({ account, providerThreadOf, wholes }: ThreadRow, line: ItemId) => {
  const from = wholes.findIndex(({ item }) => item === line)
  const whole = wholes[from]
  if (!whole || whole.account !== account || whole.account !== providerThreadOf) return null
  const { context, cwd, providerThreadId, sharedSeen, upTo } = whole
  return {
    cwd,
    patch: {
      ...{ context, providerThreadId, sharedSeen, upTo, short: null },
      // Those since then were made from its summary, and would only take the chat back to that.
      wholes: wholes.filter((other, at) => at < from || other.account !== account),
    } satisfies Partial<ThreadRow>,
  }
}
