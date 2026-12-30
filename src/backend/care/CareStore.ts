import { Effect, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import { ItemId, ProjectId, ThreadId } from '../../shared/domain.ts'
import type { Care } from '../../shared/rpc/care.ts'
import { Going } from './rounds.ts'

const LookedAfter = Schema.Struct({
  number: Schema.Int,
  /** When the user switched it on. Null while it is off: what was seen stays seen. */
  since: Schema.NullOr(Schema.Number),
  /** What the agent or the user has been told, as `nextStep` names it. */
  seen: Schema.Array(Schema.String),
})
export type LookedAfter = typeof LookedAfter.Type

const Row = Schema.Struct({
  threadId: ThreadId,
  /** When the user switched it on. */
  fixingSince: Schema.NullOr(Schema.Number),
  pullRequest: Schema.NullOr(Schema.fromJsonString(LookedAfter)),
  /** Since which message its changes are unchecked: a check gives way to the next turn, and to a quit. */
  owedSince: Schema.NullOr(ItemId),
  going: Schema.NullOr(Schema.fromJsonString(Going)),
})
type Row = typeof Row.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const encodeRow = Schema.encodeEffect(Row)
const decodeCommands = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: ProjectId, checkCommand: Schema.String })),
)

/** For who has no store of these: whether the user wants a chat to be kept going. */
export const isKeptGoing = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql`SELECT 1 FROM care WHERE threadId = ${threadId} AND going IS NOT NULL`.pipe(
    Effect.orDie,
    Effect.map((kept) => kept.length > 0),
  )

/** What the user switched on, kept in the database. */
export const makeCareStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql`SELECT * FROM care`.pipe(Effect.flatMap(decodeRows), Effect.orDie)
  const projects = yield* sql`SELECT id, checkCommand FROM projects WHERE checkCommand IS NOT NULL`.pipe(
    Effect.flatMap(decodeCommands),
    Effect.orDie,
  )
  const all = yield* SubscriptionRef.make({
    commands: new Map(projects.map(({ checkCommand, id }) => [id, checkCommand])),
    rows: new Map(rows.map((row) => [row.threadId, row])),
  })
  /** So that two changes of one thread never undo each other. */
  const saving = yield* Semaphore.make(1)
  const of = (threadId: ThreadId): Row =>
    SubscriptionRef.getUnsafe(all).rows.get(threadId) ?? {
      threadId,
      fixingSince: null,
      pullRequest: null,
      owedSince: null,
      going: null,
    }

  return {
    changes: SubscriptionRef.changes(all).pipe(
      Stream.map(
        ({ commands, rows }): Care => ({
          commands: Object.fromEntries(commands),
          threads: Object.fromEntries(
            [...rows].map(([id, { fixingSince, going, pullRequest }]) => [
              id,
              {
                fixing: fixingSince !== null,
                pullRequest: pullRequest?.since == null ? null : pullRequest.number,
                going: going && {
                  until: going.isGiven ? going.until : null,
                  goesOnBy: going.next._tag === 'AfterTurn' ? null : going.next.at,
                },
              },
            ]),
          ),
        }),
      ),
    ),
    of,
    lookedAfter: () =>
      [...SubscriptionRef.getUnsafe(all).rows.values()].filter((row) => row.pullRequest?.since != null),
    kept: () =>
      [...SubscriptionRef.getUnsafe(all).rows.values()].flatMap(({ going, threadId }) =>
        going === null ? [] : [{ going, threadId }],
      ),
    owing: () =>
      [...SubscriptionRef.getUnsafe(all).rows.values()].flatMap(({ owedSince, threadId }) =>
        owedSince === null ? [] : [{ since: owedSince, threadId }],
      ),
    commandOf: (id: ProjectId) => SubscriptionRef.getUnsafe(all).commands.get(id) ?? null,
    setCommand: Effect.fnUntraced(function* (id: ProjectId, command: string | null) {
      yield* sql`UPDATE projects SET checkCommand = ${command} WHERE id = ${id}`.pipe(Effect.orDie)
      yield* SubscriptionRef.update(all, ({ commands, rows }) => {
        const others = [...commands].filter(([other]) => other !== id)
        return { rows, commands: new Map(command === null ? others : [...others, [id, command]]) }
      })
    }),
    save: Effect.fnUntraced(function* (threadId: ThreadId, patch: Partial<Omit<Row, 'threadId'>>) {
      const row = { ...of(threadId), ...patch }
      const encoded = yield* Effect.orDie(encodeRow(row))
      yield* sql`INSERT INTO care ${sql.insert(encoded)}
        ON CONFLICT (threadId) DO UPDATE SET ${sql.update(encoded, ['threadId'])}`.pipe(Effect.orDie)
      yield* SubscriptionRef.update(all, ({ commands, rows }) => ({
        commands,
        rows: new Map(rows).set(threadId, row),
      }))
    }, saving.withPermit),
  }
})
export type CareStore = Effect.Success<typeof makeCareStore>
