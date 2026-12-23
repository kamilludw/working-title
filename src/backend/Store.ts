import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-node'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  Account,
  AccountId,
  ContextUse,
  Grant,
  Item,
  NOBODY,
  Permission,
  Project,
  ProjectId,
  Provider,
  QueuedMessage,
  Settings,
  ThreadId,
  UNSET,
  Worktree,
} from '../shared/domain.ts'

const ThreadRow = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  provider: Provider,
  title: Schema.String,
  settings: Schema.fromJsonString(Settings),
  permission: Permission,
  context: Schema.NullOr(Schema.fromJsonString(ContextUse)),
  account: AccountId,
  worktree: Schema.NullOr(Schema.fromJsonString(Worktree)),
  queue: Schema.fromJsonString(Schema.Array(QueuedMessage)),
  /** The agent's own conversation, and the account that has it. */
  providerThreadId: Schema.NullOr(Schema.String),
  providerThreadOf: Schema.NullOr(AccountId),
  /** When each file of the shared memory had last changed when the agent was last told. */
  memorySeen: Schema.NullOr(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number))),
})
export type ThreadRow = typeof ThreadRow.Type

const decodeGrants = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Grant })))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(Account))
const decodeProjects = Schema.decodeUnknownEffect(Schema.Array(Project))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadRow))
const encodeThread = Schema.encodeEffect(ThreadRow)
const ItemJson = Schema.fromJsonString(Item)
const encodeItem = Schema.encodeEffect(ItemJson)
const decodeItem = Schema.decodeUnknownEffect(ItemJson)

const migrations = SqliteMigrator.fromRecord({
  '0001_initial': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE projects (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE
    )`
    yield* sql`CREATE TABLE threads (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id),
      title TEXT NOT NULL, providerThreadId TEXT
    )`
    yield* sql`CREATE TABLE items (
      seq INTEGER PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads(id), id TEXT NOT NULL, json TEXT NOT NULL,
      UNIQUE (threadId, id)
    )`
  }),
  '0002_provider': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN provider TEXT NOT NULL DEFAULT 'codex'`
  }),
  '0003_settings': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN settings TEXT NOT NULL DEFAULT ${sql.literal(`'${JSON.stringify(UNSET)}'`)}`
    yield* sql`ALTER TABLE threads ADD COLUMN providerThreadOf TEXT`
    yield* sql`UPDATE threads SET providerThreadOf = provider WHERE providerThreadId IS NOT NULL`
  }),
  '0004_accounts': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // At most two for each agent.
    yield* sql`CREATE TABLE accounts (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, UNIQUE (provider, kind)
    )`
    // Named after their agents, so that `providerThreadOf` stays right.
    yield* sql`INSERT INTO accounts VALUES
      ('codex', 'codex', 'own', 'Personal'), ('claude', 'claude', 'own', 'Personal')`
    yield* sql`ALTER TABLE threads ADD COLUMN account TEXT NOT NULL DEFAULT 'codex'`
    yield* sql`UPDATE threads SET account = provider`
  }),
  '0005_permission_and_context': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN permission TEXT NOT NULL DEFAULT 'ask'`
    // What Codex threads could do before there was a choice.
    yield* sql`UPDATE threads SET permission = 'edit' WHERE provider = 'codex'`
    yield* sql`ALTER TABLE threads ADD COLUMN context TEXT`
  }),
  '0006_memory_and_grants': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN memorySeen TEXT`
    yield* sql`CREATE TABLE grants (name TEXT PRIMARY KEY)`
  }),
  '0007_worktree': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN worktree TEXT`
  }),
  '0009_queue': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN queue TEXT NOT NULL DEFAULT '[]'`
  }),
  '0012_schedules': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE schedules (
      id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL,
      message TEXT NOT NULL, account TEXT NOT NULL, permission TEXT NOT NULL, "when" TEXT NOT NULL,
      "on" INTEGER NOT NULL, since INTEGER NOT NULL
    )`
  }),
  '0013_local_models': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO accounts VALUES ('local', 'local', 'added', 'This computer')`
  }),
})

/** Local database. Failures are defects: with a broken disk or schema there is nothing useful to recover to. */
export class Store extends Context.Service<
  Store,
  {
    readonly accounts: Effect.Effect<ReadonlyArray<Account>>
    readonly addAccount: (account: Account) => Effect.Effect<void>
    readonly renameAccount: (id: AccountId, name: string) => Effect.Effect<void>
    /** Forgets the conversations its agent has, so that its next login never continues them. */
    readonly disown: (id: AccountId) => Effect.Effect<void>
    readonly deleteAccount: (id: AccountId) => Effect.Effect<void>
    readonly grants: Effect.Effect<ReadonlyArray<Grant>>
    readonly setGrant: (grant: Grant, on: boolean) => Effect.Effect<void>
    readonly projects: Effect.Effect<ReadonlyArray<Project>>
    readonly threads: Effect.Effect<ReadonlyArray<ThreadRow>>
    readonly items: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Item>>
    readonly addProject: (project: Project) => Effect.Effect<void>
    readonly renameProject: (id: ProjectId, name: string) => Effect.Effect<void>
    /** With its threads. */
    readonly deleteProject: (id: ProjectId) => Effect.Effect<void>
    readonly saveThread: (thread: ThreadRow) => Effect.Effect<void>
    readonly deleteThread: (id: ThreadId) => Effect.Effect<void>
    readonly saveItems: (threadId: ThreadId, items: ReadonlyArray<Item>) => Effect.Effect<void>
  }
>()('hearthside/backend/Store') {
  static readonly layerNoDeps = Layer.effect(
    Store,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return Store.of({
        accounts: sql`SELECT * FROM accounts ORDER BY rowid`.pipe(Effect.flatMap(decodeAccounts), Effect.orDie),
        addAccount: (account) => sql`INSERT INTO accounts ${sql.insert(account)}`.pipe(Effect.asVoid, Effect.orDie),
        renameAccount: (id, name) =>
          sql`UPDATE accounts SET name = ${name} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        disown: (id) =>
          sql`UPDATE threads SET providerThreadId = NULL, providerThreadOf = ${NOBODY}
            WHERE providerThreadOf = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        deleteAccount: (id) => sql`DELETE FROM accounts WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        grants: sql`SELECT name FROM grants`.pipe(
          Effect.flatMap(decodeGrants),
          Effect.map((rows) => rows.map(({ name }) => name)),
          Effect.orDie,
        ),
        setGrant: (name, on) =>
          (on
            ? sql`INSERT INTO grants ${sql.insert({ name })} ON CONFLICT DO NOTHING`
            : sql`DELETE FROM grants WHERE name = ${name}`
          ).pipe(Effect.asVoid, Effect.orDie),
        projects: sql`SELECT id, name, path FROM projects ORDER BY rowid`.pipe(
          Effect.flatMap(decodeProjects),
          Effect.orDie,
        ),
        threads: sql`SELECT * FROM threads ORDER BY rowid DESC`.pipe(Effect.flatMap(decodeThreads), Effect.orDie),
        items: (threadId) =>
          sql<{ json: string }>`SELECT json FROM items WHERE threadId = ${threadId} ORDER BY seq`.pipe(
            Effect.flatMap(Effect.forEach((row) => decodeItem(row.json))),
            Effect.orDie,
          ),
        addProject: (project) => sql`INSERT INTO projects ${sql.insert(project)}`.pipe(Effect.asVoid, Effect.orDie),
        renameProject: (id, name) =>
          sql`UPDATE projects SET name = ${name} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        deleteProject: (id) =>
          sql`DELETE FROM items WHERE threadId IN (SELECT id FROM threads WHERE projectId = ${id})`.pipe(
            Effect.andThen(sql`DELETE FROM threads WHERE projectId = ${id}`),
            Effect.andThen(sql`DELETE FROM projects WHERE id = ${id}`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        saveThread: (thread) =>
          encodeThread(thread).pipe(
            Effect.flatMap(
              (row) =>
                sql`INSERT INTO threads ${sql.insert(row)} ON CONFLICT (id) DO UPDATE SET ${sql.update(row, ['id'])}`,
            ),
            Effect.asVoid,
            Effect.orDie,
          ),
        deleteThread: (id) =>
          sql`DELETE FROM items WHERE threadId = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM threads WHERE id = ${id}`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        saveItems: (threadId, items) =>
          Effect.forEach(
            items,
            Effect.fnUntraced(function* (item) {
              const json = yield* encodeItem(item)
              yield* sql`INSERT INTO items ${sql.insert({ threadId, id: item.id, json })}
                ON CONFLICT (threadId, id) DO UPDATE SET json = excluded.json`
            }),
            { discard: true },
          ).pipe(sql.withTransaction, Effect.orDie),
      })
    }),
  )

  static readonly layer = (filename: string) =>
    Store.layerNoDeps.pipe(
      Layer.provide(SqliteMigrator.layer({ loader: migrations })),
      // Kept available, for services with a table that nothing else needs.
      Layer.provideMerge(SqliteClient.layer({ filename })),
      Layer.orDie,
    )
}
