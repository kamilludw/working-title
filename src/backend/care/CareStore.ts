import { Effect, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import { ItemId, ProjectId, ThreadId } from '../../shared/domain.ts'
import { type Care, CheckOffer } from '../../shared/rpc/care.ts'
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
  /** Stays when nobody answers, so that the chat gets no second one. */
  offer: Schema.NullOr(Schema.fromJsonString(CheckOffer)),
})
type Row = typeof Row.Type
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const encodeRow = Schema.encodeEffect(Row)
const decodeProjects = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: ProjectId,
      checkCommand: Schema.NullOr(Schema.String),
      bots: Schema.fromJsonString(Schema.Array(Schema.String)),
      /** To how many more chats the app may offer a check command. */
      checkOffers: Schema.Int,
    }),
  ),
)

/** For who has no store of these: whether the user wants a chat to be kept going. */
export const isKeptGoing = (sql: SqlClient.SqlClient, threadId: ThreadId) =>
  sql`SELECT 1 FROM care WHERE threadId = ${threadId} AND going IS NOT NULL`.pipe(
    Effect.orDie,
    Effect.map((kept) => kept.length > 0),
  )

/** For who has no store of these: whether a chat looks after a pull request, so that the user hears of it anyway. */
export const isLookingAfter = (sql: SqlClient.SqlClient, threadId: ThreadId, number: number) =>
  sql`SELECT 1 FROM care WHERE threadId = ${threadId}
    AND pullRequest ->> '$.number' = ${number} AND pullRequest ->> '$.since' IS NOT NULL`.pipe(
    Effect.orDie,
    Effect.map((found) => found.length > 0),
  )

/** An offer that nobody answered may come in one more chat. As in the database, for a project that was added since. */
const MOST_OFFERS = 2
const leftOf = (offersLeft: ReadonlyMap<ProjectId, number>, id: ProjectId) => offersLeft.get(id) ?? MOST_OFFERS

/** What the user switched on, kept in the database. */
export const makeCareStore = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql`SELECT * FROM care`.pipe(Effect.flatMap(decodeRows), Effect.orDie)
  const projects = yield* sql`SELECT id, checkCommand, bots, checkOffers FROM projects`.pipe(
    Effect.flatMap(decodeProjects),
    Effect.orDie,
  )
  const all = yield* SubscriptionRef.make({
    commands: new Map(
      projects.flatMap(({ checkCommand, id }) => (checkCommand === null ? [] : [[id, checkCommand] as const])),
    ),
    bots: new Map(projects.flatMap(({ bots, id }) => (bots.length === 0 ? [] : [[id, bots] as const]))),
    offersLeft: new Map(projects.map(({ checkOffers, id }) => [id, checkOffers])),
    rows: new Map(rows.map((row) => [row.threadId, row])),
  })
  const botsOf = (id: ProjectId) => SubscriptionRef.getUnsafe(all).bots.get(id) ?? []
  /** So that two changes of one thread or project never undo each other. */
  const saving = yield* Semaphore.make(1)
  const of = (threadId: ThreadId): Row =>
    SubscriptionRef.getUnsafe(all).rows.get(threadId) ?? {
      threadId,
      fixingSince: null,
      pullRequest: null,
      owedSince: null,
      going: null,
      offer: null,
    }
  const put = Effect.fnUntraced(function* (threadId: ThreadId, patch: Partial<Omit<Row, 'threadId'>>) {
    const row = { ...of(threadId), ...patch }
    const encoded = yield* Effect.orDie(encodeRow(row))
    yield* sql`INSERT INTO care ${sql.insert(encoded)}
      ON CONFLICT (threadId) DO UPDATE SET ${sql.update(encoded, ['threadId'])}`.pipe(Effect.orDie)
    yield* SubscriptionRef.update(all, (now) => ({ ...now, rows: new Map(now.rows).set(threadId, row) }))
  })

  return {
    changes: SubscriptionRef.changes(all).pipe(
      Stream.map(
        ({ bots, commands, rows }): Care => ({
          commands: Object.fromEntries(commands),
          bots: Object.fromEntries(bots),
          offers: Object.fromEntries([...rows].flatMap(([id, { offer }]) => (offer ? [[id, offer]] : []))),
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
    /** The user has decided, so the app never offers one again. */
    setCommand: Effect.fnUntraced(function* (id: ProjectId, command: string | null) {
      yield* sql`UPDATE projects SET checkCommand = ${command}, checkOffers = 0 WHERE id = ${id}`.pipe(Effect.orDie)
      yield* sql`UPDATE care SET offer = NULL WHERE offer ->> '$.projectId' = ${id}`.pipe(Effect.orDie)
      yield* SubscriptionRef.update(all, (now) => {
        const others = [...now.commands].filter(([other]) => other !== id)
        return {
          ...now,
          commands: new Map(command === null ? others : [...others, [id, command]]),
          offersLeft: new Map(now.offersLeft).set(id, 0),
          rows: new Map(
            [...now.rows].map(([of, row]) => [of, row.offer?.projectId === id ? { ...row, offer: null } : row]),
          ),
        }
      })
    }, saving.withPermit),
    /** Once in a chat, and never where there is a command. */
    mayOffer: (threadId: ThreadId, id: ProjectId) => {
      const { commands, offersLeft } = SubscriptionRef.getUnsafe(all)
      return !commands.has(id) && of(threadId).offer === null && leftOf(offersLeft, id) > 0
    },
    offer: Effect.fnUntraced(function* (threadId: ThreadId, offer: CheckOffer) {
      const { projectId } = offer
      const left = leftOf(SubscriptionRef.getUnsafe(all).offersLeft, projectId)
      // The user may have decided meanwhile.
      if (left === 0) return
      yield* put(threadId, { offer })
      yield* sql`UPDATE projects SET checkOffers = ${left - 1} WHERE id = ${projectId}`.pipe(Effect.orDie)
      yield* SubscriptionRef.update(all, (now) => ({
        ...now,
        offersLeft: new Map(now.offersLeft).set(projectId, left - 1),
      }))
    }, saving.withPermit),
    botsOf,
    setBot: Effect.fnUntraced(function* (id: ProjectId, bot: string, on: boolean) {
      const others = botsOf(id).filter((other) => other !== bot)
      const bots = on ? [...others, bot] : others
      yield* sql`UPDATE projects SET bots = ${JSON.stringify(bots)} WHERE id = ${id}`.pipe(Effect.orDie)
      yield* SubscriptionRef.update(all, (now) => {
        const projects = new Map(now.bots)
        if (bots.length === 0) projects.delete(id)
        else projects.set(id, bots)
        return { ...now, bots: projects }
      })
    }, saving.withPermit),
    save: (threadId: ThreadId, patch: Partial<Omit<Row, 'threadId'>>) => saving.withPermit(put(threadId, patch)),
  }
})
export type CareStore = Effect.Success<typeof makeCareStore>
