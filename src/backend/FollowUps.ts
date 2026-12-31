import {
  Cause,
  Clock,
  Context,
  Effect,
  Layer,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { SqlClient } from 'effect/sql'
import { ItemId, isActive, type QueuedId, queuesForCheck, type Thread, type ThreadId } from '../shared/domain.ts'
import { FollowUp, goesAlone, SET_BY_AGENT } from '../shared/followUp.ts'
import { besideSignIn, LATE } from '../shared/limits.ts'
import { seenIn } from '../shared/openQuestions.ts'
import { Rejected } from '../shared/rejected.ts'
import { makeSteady, missedText } from './steady.ts'
import { Threads } from './Threads.ts'

/**
 * `byAgent`: the text is an agent's, which the user agreed to. `upTo`: as in `Message`. `finishes`: as of a schedule,
 * so false for one from before that.
 */
const Row = Schema.Struct({
  ...FollowUp.fields,
  byAgent: Schema.BooleanFromBit,
  upTo: Schema.NullOr(ItemId),
  finishes: Schema.BooleanFromBit,
})
const decode = Schema.decodeUnknownEffect(Schema.Array(Row))

/** A form has no seconds. */
const isSameMinute = (a: number, b: number) => Math.floor(a / 60_000) === Math.floor(b / 60_000)

/** Whether it runs with less than the Full access of its chat. */
export const isLowered = (thread: Thread, finishes = true) =>
  thread.permission === 'full' && !(finishes && goesAlone(thread))

const isSame = (a: FollowUp, b: FollowUp) => a.at === b.at && a.text === b.text

/** Sends a message to a chat at a set moment, for as long as the app runs. A chat has at most one. */
export class FollowUps extends Context.Service<
  FollowUps,
  {
    readonly all: Stream.Stream<ReadonlyArray<FollowUp>>
    /**
     * Replaces the one the chat has. When the user agreed to an agent's, `asked` has the one that was to be replaced
     * then, and another is left alone.
     */
    readonly save: (followUp: FollowUp, asked?: { readonly replaces: FollowUp | null }) => Effect.Effect<void, Rejected>
    readonly remove: (id: ThreadId) => Effect.Effect<void>
  }
>()('hearthside/backend/FollowUps') {
  static readonly layer = Layer.effect(
    FollowUps,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const threads = yield* Threads
      const read = sql`SELECT * FROM follow_ups`.pipe(Effect.flatMap(decode), Effect.orDie)
      const all = yield* SubscriptionRef.make(yield* read)
      const reload = Effect.flatMap(read, (rows) => SubscriptionRef.set(all, rows))
      const remove = (id: ThreadId) =>
        sql`DELETE FROM follow_ups WHERE threadId = ${id}`.pipe(Effect.orDie, Effect.andThen(reload))

      const saving = yield* Semaphore.make(1)

      /** Those that came due while the app ran but their chat was busy, with their moment. They are never too late. */
      const waited = new Map<ThreadId, number>()

      /** When each “Continue at …” was first seen to be due: after a start or a sleep that is long after its time. */
      const continuing = new Map<QueuedId, number>()
      /** Sending would drop it, so it goes first. One that hasn’t gone within a minute won’t. */
      const goesOnFirst = ({ queue }: Thread, now: number) => {
        const [next] = besideSignIn(queue)
        if (next?.at === undefined) return false
        if (next.at > now) return true
        const seen = continuing.get(next.id) ?? now
        continuing.set(next.id, seen)
        return now - seen < 60_000
      }

      /** Its worktree failed before the chat began. Without the user, nothing works in the project folder instead. */
      const hasNoFolder = Effect.fnUntraced(function* (threadId: ThreadId) {
        const { worktree } = yield* threads.findThread(threadId)
        // Opens the chat: since a start, nobody may have.
        const first = Option.getOrUndefined(yield* Stream.runHead(threads.watch(threadId)))
        const items = first?._tag === 'Snapshot' ? first.items : []
        const isNew = !items.some(({ content }) => content._tag === 'UserMessage')
        // Not just anything that failed: a chat that was brought in may have none of the user’s messages.
        const hasFailed = items.some(({ content, status }) => content._tag === 'Notice' && status === 'failed')
        return worktree === null && isNew && hasFailed
      })

      const send = Effect.fnUntraced(function* ({ byAgent, finishes, text, threadId, upTo }: typeof Row.Type) {
        if (yield* hasNoFolder(threadId)) return yield* new Rejected({ message: 'This chat has no worktree.' })
        const thread = yield* threads.findThread(threadId)
        if (isLowered(thread, finishes)) {
          if (yield* threads.isNeeded(threadId))
            return yield* new Rejected({
              message: 'It runs with Edit files, and changing to that would stop what the agent left running.',
            })
          yield* threads.setPermission(threadId, 'edit')
          yield* threads.tell(
            threadId,
            'This follow-up runs with Edit files instead of Full access, as nobody may be watching.',
          )
        }
        const alone = finishes ? { worksApart: false } : undefined
        yield* byAgent
          ? threads.sendTurn(threadId, `${SET_BY_AGENT}${text}`, [], 'followUp', undefined, undefined, alone)
          : threads.sendTurn(threadId, text, [], 'later', upTo, undefined, alone)
      })

      const goNow = Effect.fnUntraced(function* (followUp: typeof Row.Type, isLate: boolean) {
        const { at, text, threadId } = followUp
        // First, so that one that can't be sent doesn't try again every time.
        yield* remove(threadId)
        // Nobody looks in the archive.
        if ((yield* threads.findThread(threadId)).archived) yield* threads.archive(threadId, false)
        if (isLate)
          return yield* threads.tell(threadId, missedText('follow-up was not sent', at, text), { waits: true })
        yield* send(followUp).pipe(
          Effect.catchCause((cause) => {
            const { message } = Option.getOrElse(Cause.findErrorOption(cause), () => ({ message: '' }))
            return threads.tell(threadId, `This follow-up could not be sent. ${message}\n\n${text}`, { waits: true })
          }),
        )
        // A quit in between would lose it. This way the chat has it, and says that it was cut off.
      }, Effect.uninterruptible)

      const isSteady = makeSteady()
      const sendDue = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        // Those wait then too, so their minute is yet to come.
        if (!isSteady(now)) return continuing.clear()
        // Those of a deleted chat are gone.
        yield* reload
        for (const followUp of SubscriptionRef.getUnsafe(all)) {
          const { at, threadId } = followUp
          if (at > now) continue
          const thread = yield* threads.findThread(threadId)
          // Its deletion can still be undone, and takes this along otherwise.
          if (thread.archived && (yield* threads.isLeaving(threadId))) continue
          const isLate = now - at > LATE && waited.get(threadId) !== at
          const isBusy =
            isActive(thread.state) || queuesForCheck(thread.state) || (yield* threads.isPreparing(threadId))
          if (isBusy || goesOnFirst(thread, now)) {
            // Its line says that it goes when the chat is done.
            if (isBusy || !isLate) waited.set(threadId, at)
            continue
          }
          yield* goNow(followUp, isLate)
        }
      }).pipe(Effect.catchCause((cause) => Effect.logError('follow-ups could not be sent', cause)))
      // Often, because a timer for the exact moment would be late after the computer slept.
      yield* Effect.forkScoped(Effect.repeat(sendDue, Schedule.spaced('20 seconds')))

      return FollowUps.of({
        all: SubscriptionRef.changes(all),
        save: Effect.fn('FollowUps.save')(function* (wanted, asked) {
          if (wanted.text.trim() === '') return yield* new Rejected({ message: 'Write a message first.' })
          const current = SubscriptionRef.getUnsafe(all).find(({ threadId }) => threadId === wanted.threadId)
          if (asked && current && (asked.replaces === null || !isSame(current, asked.replaces)))
            return yield* new Rejected({ message: 'The follow-up of this chat changed meanwhile.' })
          // One that waits for its chat can still be corrected.
          const kept = current && isSameMinute(current.at, wanted.at) ? current.at : null
          if (kept === null && wanted.at <= (yield* Clock.currentTimeMillis))
            return yield* new Rejected({ message: 'That time has passed. Choose a later one.' })
          // Another moment doesn't make it the user's own words.
          const byAgent = asked !== undefined || (current?.byAgent === true && current.text === wanted.text)
          // Another try to make one may still succeed.
          if ((yield* hasNoFolder(wanted.threadId)) && !(yield* threads.isPreparing(wanted.threadId)))
            return yield* new Rejected({
              message: 'This chat has no worktree. Send a first message, or choose a worktree.',
            })
          const { upTo } = seenIn((yield* threads.peek(wanted.threadId))?.items ?? [])
          const followUp = { ...wanted, at: kept ?? wanted.at, byAgent: Number(byAgent), upTo, finishes: 1 }
          yield* sql`INSERT INTO follow_ups ${sql.insert(followUp)}
            ON CONFLICT (threadId) DO UPDATE SET ${sql.update(followUp, ['threadId'])}`.pipe(Effect.orDie)
          yield* reload
        }, saving.withPermit),
        remove,
      })
    }),
  )
}
