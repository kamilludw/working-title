import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-node'
import { Context, Effect, Layer, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { Item, Project, ProjectId, Provider, ThreadId } from '../shared/domain.ts'

const ThreadRow = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  provider: Provider,
  title: Schema.String,
  providerThreadId: Schema.NullOr(Schema.String),
})
export type ThreadRow = typeof ThreadRow.Type

const decodeProjects = Schema.decodeUnknownEffect(Schema.Array(Project))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadRow))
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
})

/** Local database. Failures are defects: with a broken disk or schema there is nothing useful to recover to. */
export class Store extends Context.Service<
  Store,
  {
    readonly projects: Effect.Effect<ReadonlyArray<Project>>
    readonly threads: Effect.Effect<ReadonlyArray<ThreadRow>>
    readonly items: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Item>>
    readonly addProject: (project: Project) => Effect.Effect<void>
    readonly saveThread: (thread: ThreadRow) => Effect.Effect<void>
    readonly saveItems: (threadId: ThreadId, items: ReadonlyArray<Item>) => Effect.Effect<void>
  }
>()('working-title/backend/Store') {
  static readonly layerNoDeps = Layer.effect(
    Store,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      return Store.of({
        projects: sql`SELECT id, name, path FROM projects ORDER BY rowid`.pipe(
          Effect.flatMap(decodeProjects),
          Effect.orDie,
        ),
        threads: sql`SELECT id, projectId, provider, title, providerThreadId FROM threads ORDER BY rowid DESC`.pipe(
          Effect.flatMap(decodeThreads),
          Effect.orDie,
        ),
        items: (threadId) =>
          sql<{ json: string }>`SELECT json FROM items WHERE threadId = ${threadId} ORDER BY seq`.pipe(
            Effect.flatMap(Effect.forEach((row) => decodeItem(row.json))),
            Effect.orDie,
          ),
        addProject: (project) => sql`INSERT INTO projects ${sql.insert(project)}`.pipe(Effect.asVoid, Effect.orDie),
        saveThread: (thread) =>
          sql`INSERT INTO threads ${sql.insert(thread)}
            ON CONFLICT (id) DO UPDATE SET title = excluded.title, providerThreadId = excluded.providerThreadId`.pipe(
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
      Layer.provide(SqliteClient.layer({ filename })),
      Layer.orDie,
    )
}
