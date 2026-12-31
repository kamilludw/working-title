import { Context, Effect, Layer, Schema, Semaphore, type Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import type { ThreadId } from '../shared/domain.ts'
import { Rejected } from '../shared/rejected.ts'
import { SetAside } from '../shared/rpc/setAside.ts'

const MOST = 5
const decode = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ ...SetAside.fields, isShown: Schema.BooleanFromBit })),
)

/** What agents noticed beside their task, until the user starts it or throws it away. */
export class SetAsides extends Context.Service<
  SetAsides,
  {
    readonly all: Stream.Stream<ReadonlyArray<SetAside>>
    /** Replaces the one with this title. A chat has at most five. */
    readonly save: (aside: Omit<SetAside, 'isShown'>) => Effect.Effect<void, Rejected>
    readonly noteShown: (id: ThreadId, titles: ReadonlyArray<string>) => Effect.Effect<void>
    /** Whether there was one. Without `text`, whatever that says. */
    readonly remove: (aside: {
      readonly threadId: ThreadId
      readonly title: string
      readonly text?: string
    }) => Effect.Effect<boolean>
  }
>()('hearthside/backend/SetAsides') {
  static readonly layer = Layer.effect(
    SetAsides,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const read = sql`SELECT * FROM set_aside ORDER BY rowid`.pipe(Effect.flatMap(decode), Effect.orDie)
      const all = yield* SubscriptionRef.make<ReadonlyArray<SetAside>>(yield* read)
      const reload = Effect.flatMap(read, (rows) => SubscriptionRef.set(all, rows))
      const saving = yield* Semaphore.make(1)
      return {
        all: SubscriptionRef.changes(all),
        save: Effect.fnUntraced(function* (aside) {
          const { projectId, text, threadId, title } = aside
          const others = (yield* read).filter((it) => it.threadId === threadId && it.title !== title)
          if (others.length >= MOST) {
            const titles = others.map((it) => `“${it.title}”`).join(', ')
            return yield* new Rejected({
              message: `this chat has five already: ${titles}. Use one of these titles to replace it, or remove it first.`,
            })
          }
          yield* sql`INSERT INTO set_aside ${sql.insert(aside)} ON CONFLICT (threadId, title)
            DO UPDATE SET isShown = isShown AND text = ${text}, text = ${text}, projectId = ${projectId}`.pipe(
            Effect.orDie,
          )
          yield* reload
        }, saving.withPermit),
        noteShown: Effect.fnUntraced(function* (id, titles) {
          yield* sql`UPDATE set_aside SET isShown = 1 WHERE threadId = ${id} AND ${sql.in('title', titles)}`.pipe(
            Effect.orDie,
          )
          yield* reload
        }, saving.withPermit),
        remove: Effect.fnUntraced(function* ({ text, threadId, title }) {
          const gone = yield* sql`DELETE FROM set_aside
            WHERE threadId = ${threadId} AND title = ${title} AND text = coalesce(${text ?? null}, text)
            RETURNING title`.pipe(Effect.orDie)
          yield* reload
          return gone.length > 0
        }, saving.withPermit),
      }
    }),
  )
}
