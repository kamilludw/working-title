import { SqliteClient, SqliteMigrator } from '@effect/sql-sqlite-node'
import { Cause, Clock, Context, Effect, Layer, Schema } from 'effect'
import { SqlClient, SqlError } from 'effect/sql'
import {
  Account,
  AccountId,
  ContextFill,
  formerly,
  Grant,
  HostedProvider,
  Item,
  type ItemContent,
  ItemId,
  MoveLine,
  Permission,
  Project,
  ProjectId,
  Provider,
  QueuedMessage,
  Settings,
  Summary,
  ThreadId,
  TokenUse,
  UNSET,
  UsageLimit,
  Worked,
  Worktree,
} from '../shared/domain.ts'
import { hasNoRoom } from '../shared/room.ts'
import { NeverRule, type NeverRuleId } from '../shared/rpc/neverRun.ts'
import { fold, isLong } from '../shared/search.ts'
import { dayOf, usedSince } from '../shared/usage.ts'
import { backUpBefore } from './backup.ts'
import { Cut, type ProviderEvent } from './Driver.ts'

/** What the agent was last told of the shared context, as in `Memory`. */
const SharedSeen = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))
/** A conversation of an agent that others went on after, with all that has to come back with it. */
const Away = Schema.Struct({
  providerThreadId: Schema.String,
  sharedSeen: Schema.NullOr(SharedSeen),
  context: Schema.NullOr(ContextFill),
  /** The last item that the agent knows. */
  upTo: ItemId,
})

/** A copy of the agent's conversation that it made shorter ahead of time. */
const Short = Schema.Struct({
  /** The conversation that it is a copy of. */
  of: Schema.String,
  providerThreadId: Schema.String,
  cwd: Schema.String,
  /** From when on it costs less to go on with this one. */
  from: Schema.Number,
  context: Schema.NullOr(ContextFill),
  sharedSeen: Schema.NullOr(SharedSeen),
  summary: Schema.NullOr(Summary),
})
/** A conversation that such a copy went on from. `item` is where the chat says so. */
const Whole = Schema.Struct({ ...Away.fields, item: ItemId, account: AccountId, cwd: Schema.String })

/** Where a copied thread can go on from: a conversation of the thread it was copied from. */
const CopyOf = Schema.Struct({ ...Cut.fields, account: AccountId, cwd: Schema.String })

/** What a chat remembers of going to other projects after its work. */
export const Moves = Schema.Struct({
  line: Schema.NullOr(MoveLine),
  /** Whether it went once by itself, so that it asks from now on. */
  hasGone: Schema.Boolean,
  /** Where the user doesn't want it: repos, or worktrees of its own. */
  never: Schema.Array(Schema.String),
  /** The last item from before it came to its folder, or of a fork merged into it: the steps until then don’t count. */
  since: Schema.NullOr(ItemId),
  /** The folders of projects that it was in, which have its snapshots. */
  left: Schema.Array(Schema.String),
  /** Whether the agent's conversation is still under the folder it left. */
  isConversationLeft: Schema.Boolean,
})
export type Moves = typeof Moves.Type

const ThreadRow = Schema.Struct({
  id: ThreadId,
  projectId: ProjectId,
  provider: Provider,
  title: Schema.String,
  settings: Schema.fromJsonString(Settings),
  permission: Permission,
  planning: Schema.BooleanFromBit,
  context: Schema.NullOr(Schema.fromJsonString(ContextFill)),
  account: AccountId,
  worktree: Schema.NullOr(Schema.fromJsonString(Worktree)),
  /** Null until its work goes on in another repo. */
  moves: Schema.NullOr(Schema.fromJsonString(Moves)),
  queue: Schema.fromJsonString(Schema.Array(QueuedMessage)),
  pinned: Schema.BooleanFromBit,
  archived: Schema.BooleanFromBit,
  unread: Schema.NullOr(Schema.Number),
  unreadFrom: Schema.NullOr(ItemId),
  /** When the agent asked what the user has yet to answer, while it went on. */
  asks: Schema.NullOr(Schema.Number),
  worked: Schema.NullOr(Schema.fromJsonString(Worked)),
  /** Whether its agent can't look up earlier chats: it reviews another one, or answers what that did too, or is a fork of such a one. */
  isReview: Schema.BooleanFromBit,
  /** The chat whose agent had its changes reviewed here. */
  reviewOf: Schema.NullOr(ThreadId),
  /** The agent's own conversation, and the account that has it. */
  providerThreadId: Schema.NullOr(Schema.String),
  providerThreadOf: Schema.NullOr(AccountId),
  sharedSeen: Schema.NullOr(Schema.fromJsonString(SharedSeen)),
  /** The last item that the agent knows, until it has heard what others did since. Null when it knows all. */
  upTo: Schema.NullOr(ItemId),
  /** The conversations of the other accounts that the thread had. */
  away: Schema.fromJsonString(Schema.Record(AccountId, Away)),
  short: Schema.NullOr(Schema.fromJsonString(Short)),
  /** Oldest first. The user can take each back. */
  wholes: Schema.fromJsonString(Schema.Array(Whole)),
  /**
   * Until the first turn: before that the user may still pick another agent or folder, which can't go on from there.
   * With a `providerThreadOf` the copy was made, but no agent has begun yet, so it has to be told about the files.
   */
  copyOf: Schema.NullOr(Schema.fromJsonString(CopyOf)),
})
export type ThreadRow = typeof ThreadRow.Type

/** Older builds took Codex's Ultracode for one more effort, and carried it into new chats. */
const withUltracode = (row: ThreadRow): ThreadRow =>
  row.settings.effort === 'ultra' ? { ...row, settings: { ...row.settings, effort: null, ultracode: true } } : row

/** What a search found: the whole text of an item. No item when the names of the chat and its project have the words. */
const Found = Schema.Struct({
  threadId: ThreadId,
  itemId: Schema.NullOr(ItemId),
  at: Schema.NullOr(Schema.Number),
  text: Schema.String,
  more: Schema.Number,
})
/** Where a search looks, when not everywhere. Of the chat `own` only from one of its items to another. */
export interface Within {
  readonly chats: ReadonlyArray<ThreadId>
  readonly own: { readonly id: ThreadId; readonly from: ItemId; readonly to: ItemId } | null
}
/** How many chats a search lists. */
const LISTED = 50
/**
 * How many matches a search groups, those that were saved last: that holds up everything else. 5,000 of 10 KB take
 * 0.05 s. Words too short for the index are looked for in every match of the others, or older chats would be missing:
 * 120,000 take 0.4 s.
 */
const GROUPED = 5_000
const Setting = Schema.Struct({ key: Schema.String, value: Schema.String })

const decodeTotals = Schema.decodeUnknownEffect(Schema.Array(TokenUse))
const decodeFound = Schema.decodeUnknownEffect(Schema.Array(Found))
const decodeSettings = Schema.decodeUnknownEffect(Schema.Array(Setting))
const decodeNeverRules = Schema.decodeUnknownEffect(Schema.Array(NeverRule))
const decodeGrants = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ name: Grant })))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(Account))
const ProjectRow = Schema.Struct({
  ...Project.fields,
  allowed: Schema.fromJsonString(Project.fields.allowed),
  reviewers: Schema.fromJsonString(Schema.Array(HostedProvider)),
})
const decodeProjects = Schema.decodeUnknownEffect(Schema.Array(ProjectRow))
const decodeThreads = Schema.decodeUnknownEffect(Schema.Array(ThreadRow))
const encodeThread = Schema.encodeEffect(ThreadRow)
const ItemJson = Schema.fromJsonString(Item)
const encodeItem = Schema.encodeEffect(ItemJson)
const decodeKnown = Schema.decodeUnknownEffect(ItemJson)
const decodeUnknown = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ id: Item.fields.id, at: Item.fields.at })),
)
/** One that a newer version made must not cost an older one the whole chat. */
const decodeItem = (json: string) =>
  Effect.catch(decodeKnown(json), () =>
    Effect.map(
      decodeUnknown(json),
      (item): Item => ({
        ...item,
        status: 'completed',
        content: { _tag: 'Notice', text: 'Made by a newer Hearthside.' },
      }),
    ),
  )

/** What can be searched in the item that `json` has: what was said or answered, commands and the paths of changed files. */
const searchable = (json: string) => `CASE ${json} ->> '$.content._tag'
  WHEN 'UserMessage' THEN ${json} ->> '$.content.text'
  WHEN 'AgentMessage' THEN ${json} ->> '$.content.text'
  WHEN 'Proposal' THEN ${json} ->> '$.content.text'
  WHEN 'Subagent' THEN ${json} ->> '$.content.name' || char(10) || (${json} ->> '$.content.result')
  WHEN 'Workflow' THEN ${json} ->> '$.content.name' || char(10) || coalesce(${json} ->> '$.content.error', '')
  WHEN 'Command' THEN ${json} ->> '$.content.command'
  WHEN 'FileChange' THEN
    (SELECT group_concat(value ->> '$.path', char(10)) FROM json_each(${json}, '$.content.changes'))
  WHEN 'Findings' THEN
    (SELECT group_concat((value ->> '$.file') || char(10) || (value ->> '$.summary'), char(10))
      FROM json_each(${json}, '$.content.findings'))
  WHEN 'Answers' THEN
    (SELECT group_concat((value ->> '$.question') || char(10) || coalesce(value ->> '$.answer', ''), char(10))
      FROM json_each(${json}, '$.content.answers'))
  WHEN 'Sent' THEN concat_ws(char(10), ${json} ->> '$.content.on', ${json} ->> '$.content.title',
    ${json} ->> '$.content.text', ${json} ->> '$.content.url')
  END`

/** The setting that is there for as long as the index lacks items from before it was made again. */
const UNFILLED = 'search-unfilled'
/** So few at a time that nothing else has to wait for them. */
const FILLED_AT_ONCE = 25

const FORGET = 'DELETE FROM item_search WHERE rowid = old.seq;'
/** What keeps the search up to date with the items. */
const followItems = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const learn = `INSERT INTO item_search (rowid, text) VALUES (new.seq, ${searchable('new.json')});`
  yield* sql`CREATE VIEW item_texts AS SELECT seq, ${sql.literal(searchable('items.json'))} AS text FROM items`
  yield* sql`CREATE TRIGGER items_added AFTER INSERT ON items BEGIN ${sql.literal(learn)} END`
  yield* sql`CREATE TRIGGER items_changed AFTER UPDATE ON items BEGIN ${sql.literal(FORGET + learn)} END`
})

const MIGRATIONS = {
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
  '0008_setup': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN setup TEXT`
  }),
  '0009_queue': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN queue TEXT NOT NULL DEFAULT '[]'`
  }),
  '0010_settings_and_attention': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`
    yield* sql`ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0`
    yield* sql`ALTER TABLE threads ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`
    yield* sql`ALTER TABLE threads ADD COLUMN unread INTEGER`
  }),
  '0011_search': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Nobody knows when the items from before this were added.
    yield* sql`ALTER TABLE items ADD COLUMN at INTEGER`
    // Trigrams find any part of a word, such as the number of a ticket. The text itself stays in `items` only.
    yield* sql`CREATE VIRTUAL TABLE item_search
      USING fts5(text, content='', contentless_delete=1, tokenize='trigram')`
    yield* followItems
    yield* sql`CREATE TRIGGER items_deleted AFTER DELETE ON items BEGIN ${sql.literal(FORGET)} END`
    yield* sql`INSERT INTO item_search (rowid, text) SELECT seq, text FROM item_texts`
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
  '0014_planning': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN planning INTEGER NOT NULL DEFAULT 0`
  }),
  '0015_start': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE templates (
      id TEXT PRIMARY KEY, projectId TEXT REFERENCES projects(id) ON DELETE CASCADE, name TEXT NOT NULL, text TEXT NOT NULL
    )`
    yield* sql`CREATE TABLE pairs (
      one TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE,
      other TEXT NOT NULL UNIQUE REFERENCES threads(id) ON DELETE CASCADE
    )`
    yield* sql`ALTER TABLE projects ADD COLUMN branchPattern TEXT`
  }),
  '0016_usage': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Without references: what was used stays used when the thread is deleted.
    yield* sql`CREATE TABLE token_usage (
      threadId TEXT NOT NULL, turn TEXT NOT NULL, account TEXT NOT NULL, provider TEXT NOT NULL, projectId TEXT NOT NULL,
      at INTEGER NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, cost REAL,
      PRIMARY KEY (threadId, turn, account)
    )`
    yield* sql`CREATE TABLE token_totals (
      conversation TEXT PRIMARY KEY, input INTEGER NOT NULL, cached INTEGER NOT NULL, output INTEGER NOT NULL, cost REAL
    )`
  }),
  '0017_care': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN checkCommand TEXT`
    yield* sql`CREATE TABLE care (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, fixingSince INTEGER, pullRequest TEXT
    )`
  }),
  '0019_allowedCommands': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN allowed TEXT NOT NULL DEFAULT '[]'`
  }),
  '0020_broughtIn': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // The agent's conversation that a thread has a copy of.
    yield* sql`CREATE TABLE brought_in (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, conversation TEXT NOT NULL
    )`
  }),
  '0022_work': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN ticketAddress TEXT`
    yield* sql`ALTER TABLE projects ADD COLUMN ports INTEGER NOT NULL DEFAULT 0`
    // By folder, not by project: two projects can be of the same repo.
    yield* sql`CREATE TABLE ports (folder TEXT PRIMARY KEY, port INTEGER NOT NULL UNIQUE)`
    // Or finding the chats of a day would read every message there is.
    yield* sql`CREATE INDEX items_by_time ON items (at, threadId)`
  }),
  '0023_newChat': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // One without a name is known by this title, and gets its own with the first message.
    yield* sql`UPDATE threads SET title = 'New chat' WHERE title = 'New thread'`
  }),
  '0024_asides': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // The threads that were made to ask another agent something.
    yield* sql`CREATE TABLE asides (threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE)`
  }),
  '0025_follow_ups': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE follow_ups (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, text TEXT NOT NULL, at INTEGER NOT NULL
    )`
  }),
  '0026_search_answers': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP VIEW item_texts`
    yield* sql`DROP TRIGGER items_added`
    yield* sql`DROP TRIGGER items_changed`
    yield* followItems
    // Only these read differently now.
    const answers = sql`SELECT seq FROM items WHERE json ->> '$.content._tag' = 'Answers'`
    yield* sql`DELETE FROM item_search WHERE rowid IN (${answers})`
    yield* sql`INSERT INTO item_search (rowid, text) SELECT seq, text FROM item_texts WHERE seq IN (${answers})`
  }),
  '0027_agents_follow_ups': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE follow_ups ADD COLUMN byAgent INTEGER NOT NULL DEFAULT 0`
  }),
  '0028_shared_seen': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // A column of its own: an older build can't read a text in `memorySeen`, and would lose every chat.
    yield* sql`ALTER TABLE threads ADD COLUMN sharedSeen TEXT`
    yield* sql`UPDATE threads SET sharedSeen = memorySeen`
  }),
  '0029_owed_checks': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE care ADD COLUMN owedSince TEXT`
  }),
  '0030_halted': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Older builds didn't note which threads were stopped, so none that is looked after may push until its user goes on.
    yield* sql`INSERT INTO settings (key, value)
      SELECT 'halted', json_group_array(threadId) FROM care WHERE pullRequest ->> '$.since' IS NOT NULL
      ON CONFLICT DO NOTHING`
  }),
  '0031_cut_off': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // What older builds said without an obstacle, and so without Go on.
    yield* sql`UPDATE items SET json = json_set(json, '$.content.obstacle', json('{"_tag":"CutOff"}'))
      WHERE json ->> '$.content._tag' = 'Notice' AND json ->> '$.status' = 'failed'
        AND json ->> '$.content.obstacle' IS NULL AND json ->> '$.content.text' IN
          ('The app was quit while the agent was working.', 'The app stopped while the agent was working.')`
  }),
  '0032_search_accents': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP TABLE item_search`
    yield* sql`CREATE VIRTUAL TABLE item_search
      USING fts5(text, content='', contentless_delete=1, tokenize='trigram remove_diacritics 1')`
    // Filled once the app is open: with many items that takes a while.
    yield* sql`INSERT INTO settings (key, value) SELECT ${UNFILLED}, 'true' WHERE EXISTS (SELECT 1 FROM items)
      ON CONFLICT DO NOTHING`
  }),
  '0033_own_conversations': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN upTo TEXT`
    yield* sql`ALTER TABLE threads ADD COLUMN away TEXT NOT NULL DEFAULT '{}'`
    yield* sql`ALTER TABLE threads ADD COLUMN copyOf TEXT`
  }),
  '0036_unread_from': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN unreadFrom TEXT`
  }),
  '0038_seen_by_follow_ups': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE follow_ups ADD COLUMN upTo TEXT`
  }),
  '0039_ran_for': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE schedules ADD COLUMN ranFor TEXT`
  }),
  '0040_asks': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN asks INTEGER`
  }),
  '0041_keep_going': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE care ADD COLUMN going TEXT`
  }),
  '0042_never_run': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE never_rules (
      id TEXT PRIMARY KEY, projectId TEXT REFERENCES projects(id) ON DELETE CASCADE, command TEXT NOT NULL,
      instead TEXT NOT NULL
    )`
  }),
  '0043_groups_and_forks': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // `pairs` stays, unused, or an older build could not start any more.
    yield* sql`CREATE TABLE compared (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, groupId TEXT NOT NULL, position INTEGER NOT NULL
    )`
    yield* sql`INSERT INTO compared SELECT one, one, 0 FROM pairs UNION ALL SELECT other, one, 1 FROM pairs`
    // `upTo`: the last item that a fork has from the chat "main".
    yield* sql`CREATE TABLE forks (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      main TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, upTo TEXT NOT NULL
    )`
  }),
  '0047_worked': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN worked TEXT`
  }),
  '0050_search_workflows': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP VIEW item_texts`
    yield* sql`DROP TRIGGER items_added`
    yield* sql`DROP TRIGGER items_changed`
    yield* followItems
  }),
  '0066_reviews': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN isReview INTEGER NOT NULL DEFAULT 0`
    // Those of before can only be told by the name that they got.
    yield* sql`UPDATE threads SET isReview = 1 WHERE title LIKE 'Review: %' AND id IN (SELECT threadId FROM asides)`
  }),
  '0070_finishes': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // Off for those that exist: the user agreed to them when they still stopped at every question.
    yield* sql`ALTER TABLE schedules ADD COLUMN finishes INTEGER NOT NULL DEFAULT 0`
    yield* sql`ALTER TABLE follow_ups ADD COLUMN finishes INTEGER NOT NULL DEFAULT 0`
  }),
  '0071_news': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // On for those that exist: a reminder says the same each time, and is meant to be heard.
    yield* sql`ALTER TABLE schedules ADD COLUMN tellsEach INTEGER NOT NULL DEFAULT 1`
    yield* sql`ALTER TABLE schedules ADD COLUMN every INTEGER`
    yield* sql`ALTER TABLE schedules ADD COLUMN last TEXT`
    yield* sql`ALTER TABLE schedules ADD COLUMN past TEXT`
  }),
  '0073_search_findings': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP VIEW item_texts`
    yield* sql`DROP TRIGGER items_added`
    yield* sql`DROP TRIGGER items_changed`
    yield* followItems
  }),
  '0075_lookouts': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE lookouts (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE, json TEXT NOT NULL
    )`
  }),
  '0076_moves': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN moves TEXT`
  }),
  '0077_second_answers': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE second_answers (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      main TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
      question TEXT NOT NULL, answer TEXT NOT NULL, isAnswered INTEGER NOT NULL DEFAULT 0
    )`
  }),
  '0079_search_sent': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`DROP VIEW item_texts`
    yield* sql`DROP TRIGGER items_added`
    yield* sql`DROP TRIGGER items_changed`
    yield* followItems
  }),
  '0081_bots': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN bots TEXT NOT NULL DEFAULT '[]'`
  }),
  '0102_review_of': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN reviewOf TEXT`
  }),
  '0103_reviewers': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE reviewers (
      projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, provider TEXT NOT NULL,
      PRIMARY KEY (projectId, provider)
    )`
  }),
  '0110_check_offers': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE projects ADD COLUMN checkOffers INTEGER NOT NULL DEFAULT 2`
    yield* sql`ALTER TABLE care ADD COLUMN offer TEXT`
  }),
  '0111_seen_pull_requests': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE seen_pull_requests (
      projectId TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, branch TEXT NOT NULL,
      number INTEGER NOT NULL, standing TEXT NOT NULL, PRIMARY KEY (projectId, branch)
    )`
  }),
  '0113_runs': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE runs (
      threadId TEXT PRIMARY KEY REFERENCES threads(id) ON DELETE CASCADE,
      account TEXT NOT NULL, at INTEGER NOT NULL, limits TEXT
    )`
  }),
  '0119_set_aside': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`CREATE TABLE set_aside (
      threadId TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE, projectId TEXT NOT NULL,
      title TEXT NOT NULL, text TEXT NOT NULL, isShown INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (threadId, title)
    )`
  }),
  '0121_shortened': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`ALTER TABLE threads ADD COLUMN short TEXT`
    yield* sql`ALTER TABLE threads ADD COLUMN wholes TEXT NOT NULL DEFAULT '[]'`
  }),
  '0123_broughtInAt': Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    // When the copy was made, to tell a conversation that went on since. Older ones don't say.
    yield* sql`ALTER TABLE brought_in ADD COLUMN at INTEGER`
  }),
}

/**
 * The migrator only looks at the newest change a database has. One that was opened by a build from before branches were
 * merged can lack an older one.
 */
const fillGaps = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const [table] = yield* sql`SELECT 1 FROM sqlite_master WHERE name = 'effect_sql_migrations'`
  if (!table) return
  const rows = yield* sql<{ id: number }>`SELECT migration_id AS id FROM effect_sql_migrations`
  const done = new Set(rows.map(({ id }) => id))
  for (const [key, migrate] of Object.entries(MIGRATIONS)) {
    const id = Number.parseInt(key, 10)
    if (done.has(id) || id > Math.max(...done)) continue
    yield* migrate
    yield* sql`INSERT INTO effect_sql_migrations ${sql.insert({ migration_id: id, name: key.slice(key.indexOf('_') + 1) })}`
  }
})

const quoted = (word: string) => `"${word.replaceAll('"', '""')}"`

const isDiskFull = (error: unknown): boolean =>
  error instanceof Error &&
  (error.message.includes('database or disk is full') ||
    (error as NodeJS.ErrnoException).code === 'ENOSPC' ||
    isDiskFull(error instanceof SqlError.SqlError ? error.reason.cause : error.cause))

/** Whether it was for want of room that nothing could start. */
export const hadNoRoom = (error: unknown, folder: string) => isDiskFull(error) || hasNoRoom(folder)

/** What to tell the user when something ended in `cause`, which may be that the database takes nothing. */
export const whyFailed = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  if (isDiskFull(error)) return 'The disk is full. Free some space, then try again.'
  if (!(error instanceof SqlError.SqlError)) return Cause.prettyErrors(cause)[0]?.message ?? 'Unknown error'
  const { cause: origin } = error.reason
  const message = origin instanceof Error ? origin.message : error.message
  return `This could not be saved. ${message}`
}

/** Local database. Failures are defects: with a broken disk or schema there is nothing useful to recover to. */
const Limits = Schema.fromJsonString(Schema.Array(UsageLimit))
const encodeLimits = Schema.encodeEffect(Limits)
/** What the plan of its account looked like when a run began. */
const Run = Schema.Struct({ account: AccountId, at: Schema.Number, limits: Limits })
export type Run = typeof Run.Type
const decodeRuns = Schema.decodeUnknownEffect(Schema.Array(Run))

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
    readonly setAllowed: (id: ProjectId, allowed: ReadonlyArray<string>) => Effect.Effect<void>
    readonly setReviewer: (id: ProjectId, provider: HostedProvider, on: boolean) => Effect.Effect<void>
    /** Of all projects, by command. */
    readonly neverRules: Effect.Effect<ReadonlyArray<NeverRule>>
    readonly saveNeverRule: (rule: NeverRule) => Effect.Effect<void>
    readonly deleteNeverRule: (id: NeverRuleId) => Effect.Effect<void>
    /** Reads all that every agent was told of the memory: for one chat there is `thread`. */
    readonly threads: Effect.Effect<ReadonlyArray<ThreadRow>>
    readonly thread: (id: ThreadId) => Effect.Effect<ThreadRow | undefined>
    /** The threads that ask another model something, to compare or for a review, and those of schedules. */
    readonly asides: Effect.Effect<ReadonlyArray<ThreadId>>
    readonly setAside: (id: ThreadId) => Effect.Effect<void>
    readonly items: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Item>>
    /** The newest item of a thread that says something, with when anything last happened. Empty when there is none. */
    readonly lastWord: (threadId: ThreadId) => Effect.Effect<ReadonlyArray<Item>>
    /** When its newest item began, in milliseconds. Null without one, or when that wasn't noted. */
    readonly lastAt: (threadId: ThreadId) => Effect.Effect<number | null>
    /** Whether a chat of the project was used here before that. One that was brought in was used elsewhere. */
    readonly hasChatBefore: (id: ProjectId, at: number) => Effect.Effect<boolean>
    /** What was saved from one time until another and has any of the texts, wherever in it. */
    readonly contentsNaming: (
      texts: ReadonlyArray<string>,
      from: number,
      until: number,
    ) => Effect.Effect<ReadonlyArray<ItemContent>>
    /** The newest message and why it got no further, of every thread that a plan limit, a quit or a crash stopped. */
    readonly stopped: Effect.Effect<ReadonlyMap<ThreadId, ReadonlyArray<Item>>>
    /** Where its tickets are. Null when the user hasn't said. */
    readonly ticketAddress: (id: ProjectId) => Effect.Effect<string | null>
    readonly addProject: (project: Project) => Effect.Effect<void>
    readonly renameProject: (id: ProjectId, name: string) => Effect.Effect<void>
    /** The agents' conversations in its folder stay behind. */
    readonly moveProject: (id: ProjectId, from: string, path: string) => Effect.Effect<void>
    /** For the same folder under another name: its threads keep their conversations. */
    readonly respellProject: (id: ProjectId, path: string) => Effect.Effect<void>
    /** The command that prepares every new worktree of a project. */
    readonly setup: (id: ProjectId) => Effect.Effect<string | null>
    readonly setSetup: (id: ProjectId, command: string | null) => Effect.Effect<void>
    /** With its threads. */
    readonly deleteProject: (id: ProjectId) => Effect.Effect<void>
    readonly saveThread: (thread: ThreadRow) => Effect.Effect<void>
    /** One that has a history already: both or neither. */
    readonly addThread: (thread: ThreadRow, items: ReadonlyArray<Item>) => Effect.Effect<void>
    readonly deleteThread: (id: ThreadId) => Effect.Effect<void>
    readonly saveItems: (threadId: ThreadId, items: ReadonlyArray<Item>) => Effect.Effect<void>
    /** Adds what is new in a running total to a turn, which is named after its message. */
    readonly countTokens: (
      turn: Pick<ThreadRow, 'account' | 'provider' | 'projectId'> & {
        readonly threadId: ThreadId
        readonly turn: ItemId
      },
      report: Extract<ProviderEvent, { _tag: 'TokensUsed' }>,
    ) => Effect.Effect<void>
    /**
     * The chats that have every one of the words, of which at least one needs three letters. First those with all of
     * them in one item, the newest such item first. Then, if there is room, those that have some elsewhere: in other
     * items, their title or the name of their project. `cut` when there may be others, `filling` while the index
     * is still without the oldest. `within` is for agents: nor do they find what the user ran, whose output comes with it.
     */
    readonly search: (
      words: ReadonlyArray<string>,
      within?: Within,
    ) => Effect.Effect<{
      readonly found: ReadonlyArray<typeof Found.Type>
      readonly cut: boolean
      readonly filling: boolean
    }>
    /** A run begins with the user's message, and ends with their next one. Forgets the one before. */
    readonly beginRun: (id: ThreadId, run: Pick<Run, 'account' | 'at'>) => Effect.Effect<void>
    /** How full the plan was then, unless another run has begun since `at`. */
    readonly noteRun: (id: ThreadId, at: number, limits: ReadonlyArray<UsageLimit>) => Effect.Effect<void>
    /** Null as well while nobody knows how full the plan was. */
    readonly runOf: (id: ThreadId) => Effect.Effect<Run | null>
    readonly settings: Effect.Effect<ReadonlyArray<typeof Setting.Type>>
    readonly saveSetting: (key: string, value: string) => Effect.Effect<void>
  }
>()('hearthside/backend/Store') {
  static readonly layerNoDeps = Layer.effect(
    Store,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const [unfilled] = yield* sql`SELECT 1 FROM settings WHERE key = ${UNFILLED}`
      let isFilled = !unfilled
      /** The newest first. What is there already was added or changed since, or before the app was quit. */
      const fill = Effect.gen(function* () {
        let last = Number.MAX_SAFE_INTEGER
        while (true) {
          const missing = yield* sql<{ seq: number }>`SELECT seq FROM items
            WHERE seq < ${last} AND NOT EXISTS (SELECT 1 FROM item_search WHERE rowid = items.seq)
            ORDER BY seq DESC LIMIT ${FILLED_AT_ONCE}`
          const oldest = missing.at(-1)
          if (!oldest) break
          last = oldest.seq
          yield* sql`INSERT OR REPLACE INTO item_search (rowid, text) SELECT seq, text FROM item_texts
            WHERE seq IN (SELECT value FROM json_each(${JSON.stringify(missing.map(({ seq }) => seq))}))`
          yield* Effect.sleep('5 millis')
        }
        yield* sql`DELETE FROM settings WHERE key = ${UNFILLED}`
        isFilled = true
      }).pipe(Effect.catchCause((cause) => Effect.logError('the search could not be filled', cause)))
      // Not while the app starts.
      if (!isFilled) yield* Effect.forkScoped(Effect.delay(fill, '2 seconds'))
      const isWithin = ({ chats, own }: Within) => {
        const seqOf = (item: ItemId) =>
          sql`(SELECT seq FROM items WHERE threadId = ${own?.id ?? null} AND id = ${item})`
        return sql.and([
          sql`items.json ->> '$.content.ran' IS NULL`,
          sql.or([
            sql`items.threadId IN (SELECT value FROM json_each(${JSON.stringify(chats)}))`,
            ...(own
              ? [sql`(items.threadId = ${own.id} AND items.seq BETWEEN ${seqOf(own.from)} AND ${seqOf(own.to)})`]
              : []),
          ]),
        ])
      }
      /** The chats with an item that has all the words. */
      const inOneItem = Effect.fnUntraced(function* (
        long: ReadonlyArray<string>,
        short: ReadonlyArray<string>,
        within: Within | undefined,
      ) {
        // What an item is, and its text, are inside its JSON: without short words, only read for the chats that are listed.
        return yield* decodeFound(
          yield* sql`WITH
            hits AS MATERIALIZED (
              SELECT items.seq, threadId, at
              FROM item_search JOIN items ON items.seq = item_search.rowid JOIN item_texts ON item_texts.seq = items.seq
              WHERE ${sql.and([
                sql`item_search MATCH ${long.map(quoted).join(' ')}`,
                ...(within ? [isWithin(within)] : []),
                ...short.map((word) => sql`instr(lower(item_texts.text), lower(${word})) > 0`),
              ])}
              ORDER BY item_search.rowid DESC LIMIT ${GROUPED}
            ),
            chats AS MATERIALIZED (
              SELECT threadId, max(at) AS newest, max(seq) AS latest, count(*) - 1 AS more FROM hits
              GROUP BY threadId ORDER BY newest DESC, latest DESC LIMIT ${LISTED + 1}
            ),
            ranked AS (
              SELECT chats.*, seq, row_number() OVER (PARTITION BY threadId ORDER BY
                json ->> '$.content._tag' IN ('UserMessage', 'AgentMessage', 'Proposal', 'Answers', 'Sent') DESC,
                hits.at DESC, seq DESC
              ) AS nth
              FROM chats JOIN hits USING (threadId) JOIN items USING (threadId, seq)
            )
            SELECT threadId, items.id AS itemId, items.at, item_texts.text, more
            FROM ranked JOIN items USING (threadId, seq) JOIN item_texts USING (seq)
            WHERE nth = 1 ORDER BY newest DESC, latest DESC`,
        )
      })
      /** The other chats that have each of the words somewhere, with the item that has the most of them. */
      const spreadOver = Effect.fnUntraced(function* (
        long: ReadonlyArray<string>,
        short: ReadonlyArray<string>,
        others: ReadonlyArray<typeof Found.Type>,
        within: Within | undefined,
      ) {
        const allowed = within && new Set([...within.chats, ...(within.own ? [within.own.id] : [])])
        const inside = within ? isWithin(within) : sql`TRUE`
        const known = new Set(others.map(({ threadId }) => threadId))
        const all = yield* sql<{ id: ThreadId; title: string; project: string }>`
          SELECT threads.id, title, name AS project FROM threads JOIN projects ON projects.id = projectId
          ORDER BY threads.rowid DESC`
        let left = all.filter(({ id }) => !known.has(id) && allowed?.has(id) !== false)
        // The longest is the rarest, mostly, and what is left of the chats is all that is looked through for the next.
        for (const word of [...long.toSorted((a, b) => b.length - a.length), ...short]) {
          const folded = fold(word)
          const isNamed = ({ project, title }: (typeof all)[number]) =>
            fold(title).includes(folded) || fold(project).includes(folded)
          const unnamed = JSON.stringify(left.flatMap((chat) => (isNamed(chat) ? [] : chat.id)))
          const rows = yield* isLong(word)
            ? sql<{ id: ThreadId }>`SELECT DISTINCT threadId AS id FROM items
                WHERE threadId IN (SELECT value FROM json_each(${unnamed})) AND ${inside}
                  AND seq IN (SELECT rowid FROM item_search WHERE item_search MATCH ${quoted(word)})`
            : sql<{ id: ThreadId }>`SELECT value AS id FROM json_each(${unnamed}) WHERE EXISTS (
                SELECT 1 FROM items JOIN item_texts USING (seq)
                WHERE threadId = value AND ${inside} AND instr(lower(text), lower(${word})) > 0
              )`
          const having = new Set(rows.map(({ id }) => id))
          left = left.filter((chat) => isNamed(chat) || having.has(chat.id))
          if (left.length === 0) return []
        }
        const found = yield* decodeFound(
          yield* sql`WITH best AS (
              SELECT items.seq, row_number() OVER (
                PARTITION BY threadId ORDER BY count(*) DESC, at DESC, items.seq DESC
              ) AS nth
              FROM json_each(${JSON.stringify(long.map(quoted))}) AS word
                CROSS JOIN item_search JOIN items ON items.seq = item_search.rowid
              WHERE item_search MATCH word.value AND ${inside}
                AND threadId IN (SELECT value FROM json_each(${JSON.stringify(left.map(({ id }) => id))}))
              GROUP BY items.seq
            )
            SELECT threadId, items.id AS itemId, at, text, 0 AS more
            FROM best JOIN items USING (seq) JOIN item_texts USING (seq)
            WHERE nth = 1 ORDER BY at DESC, seq DESC LIMIT ${LISTED + 1}`,
        )
        const inItems = new Set(found.map(({ threadId }) => threadId))
        const byName = left.flatMap(({ id }) =>
          inItems.has(id) || id === within?.own?.id ? [] : { threadId: id, itemId: null, at: null, text: '', more: 0 },
        )
        // With more than are listed, some of these have an item too, and are left out below.
        return [...found, ...byName]
      })
      const saveThread = (thread: ThreadRow) =>
        encodeThread(thread).pipe(
          Effect.flatMap(
            (row) =>
              sql`INSERT INTO threads ${sql.insert(row)} ON CONFLICT (id) DO UPDATE SET ${sql.update(row, ['id'])}`,
          ),
          Effect.asVoid,
          Effect.orDie,
        )
      const saveItems = (threadId: ThreadId, items: ReadonlyArray<Item>) =>
        Effect.forEach(
          items,
          Effect.fnUntraced(function* (item) {
            const json = yield* encodeItem(item)
            const at = item.at ?? (yield* Clock.currentTimeMillis)
            yield* sql`INSERT INTO items ${sql.insert({ threadId, id: item.id, json, at })}
              ON CONFLICT (threadId, id) DO UPDATE SET json = excluded.json`
          }),
          { discard: true },
        ).pipe(sql.withTransaction, Effect.orDie)
      return Store.of({
        accounts: sql`SELECT * FROM accounts ORDER BY rowid`.pipe(Effect.flatMap(decodeAccounts), Effect.orDie),
        addAccount: (account) => sql`INSERT INTO accounts ${sql.insert(account)}`.pipe(Effect.asVoid, Effect.orDie),
        renameAccount: (id, name) =>
          sql`UPDATE accounts SET name = ${name} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        disown: (id) =>
          sql`UPDATE threads SET providerThreadId = NULL, providerThreadOf = ${formerly(id)}, upTo = NULL
            WHERE providerThreadOf = ${id}`.pipe(
            Effect.andThen(sql`UPDATE threads SET away = json_remove(away, ${`$."${id}"`})`),
            Effect.andThen(sql`UPDATE threads SET short = NULL WHERE providerThreadOf = ${formerly(id)}`),
            Effect.andThen(sql`UPDATE threads SET wholes = (
              SELECT json_group_array(json(value)) FROM json_each(wholes) WHERE value ->> '$.account' <> ${id}
            ) WHERE wholes <> '[]'`),
            Effect.andThen(sql`UPDATE threads SET copyOf = NULL
              WHERE copyOf ->> '$.account' = ${id} AND providerThreadOf IS NULL`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        deleteAccount: (id) => sql`DELETE FROM accounts WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        // A newer version may know more of them.
        grants: sql`SELECT name FROM grants WHERE ${sql.in('name', Grant.literals)}`.pipe(
          Effect.flatMap(decodeGrants),
          Effect.map((rows) => rows.map(({ name }) => name)),
          Effect.orDie,
        ),
        setGrant: (name, on) =>
          (on
            ? sql`INSERT INTO grants ${sql.insert({ name })} ON CONFLICT DO NOTHING`
            : sql`DELETE FROM grants WHERE name = ${name}`
          ).pipe(Effect.asVoid, Effect.orDie),
        projects: sql`SELECT id, name, path, allowed, (
            SELECT json_group_array(provider) FROM reviewers
            WHERE projectId = projects.id AND ${sql.in('provider', HostedProvider.literals)}
          ) AS reviewers FROM projects ORDER BY rowid`.pipe(Effect.flatMap(decodeProjects), Effect.orDie),
        neverRules: sql`SELECT * FROM never_rules ORDER BY command COLLATE NOCASE`.pipe(
          Effect.flatMap(decodeNeverRules),
          Effect.orDie,
        ),
        saveNeverRule: (rule) =>
          sql`INSERT INTO never_rules ${sql.insert(rule)}
            ON CONFLICT (id) DO UPDATE SET ${sql.update(rule, ['id'])}`.pipe(Effect.asVoid, Effect.orDie),
        deleteNeverRule: (id) => sql`DELETE FROM never_rules WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        asides: sql<{ id: ThreadId }>`SELECT threadId AS id FROM compared WHERE position > 0
            AND groupId IN (SELECT groupId FROM compared GROUP BY groupId HAVING count(*) > 1)
          UNION SELECT threadId FROM asides`.pipe(
          Effect.map((rows) => rows.map(({ id }) => id)),
          Effect.orDie,
        ),
        setAside: (threadId) => sql`INSERT INTO asides ${sql.insert({ threadId })}`.pipe(Effect.asVoid, Effect.orDie),
        threads: sql`SELECT * FROM threads ORDER BY rowid DESC`.pipe(
          Effect.flatMap(decodeThreads),
          Effect.map((rows) => rows.map(withUltracode)),
          Effect.orDie,
        ),
        thread: (id) =>
          sql`SELECT * FROM threads WHERE id = ${id}`.pipe(
            Effect.flatMap(decodeThreads),
            Effect.map((rows) => rows.map(withUltracode)[0]),
            Effect.orDie,
          ),
        items: (threadId) =>
          sql<{ json: string }>`SELECT json FROM items WHERE threadId = ${threadId} ORDER BY seq`.pipe(
            Effect.flatMap(Effect.forEach((row) => decodeItem(row.json))),
            Effect.orDie,
          ),
        ticketAddress: (id) =>
          sql<{ address: string | null }>`SELECT ticketAddress AS address FROM projects WHERE id = ${id}`.pipe(
            Effect.map(([row]) => row?.address ?? null),
            Effect.orDie,
          ),
        lastWord: (threadId) =>
          // Only the newest are read: they can be big, and this is asked for every thread. The index has the inner part.
          // A check that failed counts until the next message or check: the rule of `isLastWord`.
          sql<{ json: string; at: number | null }>`SELECT json, (
              SELECT at FROM items WHERE seq = (SELECT max(seq) FROM items WHERE threadId = ${threadId})
            ) AS at
            FROM items AS item
            WHERE seq IN (SELECT seq FROM items WHERE threadId = ${threadId} ORDER BY seq DESC LIMIT 50) AND (
              json ->> '$.content._tag' IN ('AgentMessage', 'Proposal')
              OR (json ->> '$.content._tag' = 'Notice'
                AND (json ->> '$.status' = 'failed' OR json ->> '$.content.news'))
              OR (json ->> '$.content._tag' = 'BugSearch' AND json ->> '$.content.find' IS NOT NULL)
              OR (json ->> '$.content._tag' = 'Check' AND json ->> '$.status' = 'failed' AND NOT EXISTS (
                SELECT 1 FROM items WHERE threadId = ${threadId} AND seq > item.seq
                  AND json ->> '$.content._tag' IN ('UserMessage', 'Check')
              ))
            )
            ORDER BY seq DESC LIMIT 1`.pipe(
            Effect.flatMap(
              Effect.forEach(({ at, json }) =>
                Effect.map(decodeItem(json), (item): Item => ({ ...item, ...(at !== null && { at }) })),
              ),
            ),
            Effect.orDie,
          ),
        lastAt: (threadId) =>
          sql<{ at: number | null }>`SELECT at FROM items WHERE threadId = ${threadId} ORDER BY seq DESC LIMIT 1`.pipe(
            Effect.map(([row]) => row?.at ?? null),
            Effect.orDie,
          ),
        // A new chat made from one that was brought in has a copy of its items, with their time. Those were added only
        // after newer ones.
        hasChatBefore: (id, at) =>
          sql`SELECT 1 FROM items JOIN threads ON threads.id = threadId
            WHERE at < ${at} AND projectId = ${id} AND threadId NOT IN (SELECT threadId FROM brought_in)
              AND seq < (SELECT ifnull(min(seq), ${Number.MAX_SAFE_INTEGER}) FROM items WHERE at >= ${at}) LIMIT 1`.pipe(
            Effect.map((rows) => rows.length > 0),
            Effect.orDie,
          ),
        contentsNaming: (texts, from, until) =>
          sql<{ json: string }>`SELECT json FROM items WHERE at >= ${from} AND at < ${until}
            AND ${sql.or(texts.map((text) => sql`instr(json, ${text}) > 0`))}`.pipe(
            Effect.flatMap(Effect.forEach(({ json }) => Effect.map(decodeItem(json), ({ content }) => content))),
            Effect.orDie,
          ),
        // Like `lastWord`, but for all threads at once, as the app waits for it when it starts.
        stopped: sql<{ id: ThreadId; json: string; message: string | null }>`SELECT id, json, (
            SELECT json FROM items
            WHERE threadId = last.id AND json ->> '$.content._tag' = 'UserMessage'
            ORDER BY seq DESC LIMIT 1
          ) AS message FROM (
            SELECT id, (
              SELECT json FROM items
              WHERE seq IN (SELECT seq FROM items WHERE threadId = threads.id ORDER BY seq DESC LIMIT 50) AND (
                json ->> '$.content._tag' IN ('UserMessage', 'AgentMessage', 'Proposal')
                OR (json ->> '$.content._tag' = 'Notice' AND json ->> '$.status' = 'failed')
              )
              ORDER BY seq DESC LIMIT 1
            ) AS json FROM threads
          ) AS last WHERE json ->> '$.content.obstacle._tag' IN ('Limit', 'Busy', 'Offline', 'SignedOut', 'CutOff')`.pipe(
          Effect.flatMap(
            Effect.forEach(({ id, json, message }) =>
              Effect.map(
                Effect.forEach(message === null ? [json] : [message, json], (it) => decodeItem(it)),
                (items) => [id, items] as const,
              ),
            ),
          ),
          Effect.map((all) => new Map(all)),
          Effect.orDie,
        ),
        addProject: ({ allowed, id, name, path }) =>
          sql`INSERT INTO projects ${sql.insert({ id, name, path, allowed: JSON.stringify(allowed) })}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        setAllowed: (id, allowed) =>
          sql`UPDATE projects SET allowed = ${JSON.stringify(allowed)} WHERE id = ${id}`.pipe(
            Effect.asVoid,
            Effect.orDie,
          ),
        setReviewer: (projectId, provider, on) =>
          (on
            ? sql`INSERT INTO reviewers ${sql.insert({ projectId, provider })} ON CONFLICT DO NOTHING`
            : sql`DELETE FROM reviewers WHERE ${sql.and([sql`projectId = ${projectId}`, sql`provider = ${provider}`])}`
          ).pipe(Effect.asVoid, Effect.orDie),
        renameProject: (id, name) =>
          sql`UPDATE projects SET name = ${name} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        moveProject: (id, from, path) =>
          sql`UPDATE projects SET path = ${path} WHERE id = ${id}`.pipe(
            // Whole texts only, so not the folders in it.
            Effect.andThen(sql`UPDATE threads SET moves = replace(moves, ${JSON.stringify(from)}, ${JSON.stringify(path)})
              WHERE moves IS NOT NULL`),
            Effect.andThen(sql`UPDATE threads SET providerThreadId = NULL, context = NULL, upTo = NULL, away = '{}',
                short = NULL, wholes = '[]'
              WHERE projectId = ${id} AND worktree IS NULL`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        respellProject: (id, path) =>
          sql`UPDATE projects SET path = ${path} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        setup: (id) =>
          sql<{ setup: string | null }>`SELECT setup FROM projects WHERE id = ${id}`.pipe(
            Effect.map(([row]) => row?.setup ?? null),
            Effect.orDie,
          ),
        setSetup: (id, setup) =>
          sql`UPDATE projects SET setup = ${setup} WHERE id = ${id}`.pipe(Effect.asVoid, Effect.orDie),
        deleteProject: (id) =>
          sql`DELETE FROM items WHERE threadId IN (SELECT id FROM threads WHERE projectId = ${id})`.pipe(
            Effect.andThen(sql`DELETE FROM threads WHERE projectId = ${id}`),
            Effect.andThen(sql`DELETE FROM projects WHERE id = ${id}`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        saveThread,
        addThread: (thread, items) =>
          Effect.andThen(saveThread(thread), saveItems(thread.id, items)).pipe(sql.withTransaction, Effect.orDie),
        deleteThread: (id) =>
          sql`DELETE FROM items WHERE threadId = ${id}`.pipe(
            Effect.andThen(sql`DELETE FROM threads WHERE id = ${id}`),
            sql.withTransaction,
            Effect.asVoid,
            Effect.orDie,
          ),
        saveItems,
        beginRun: (threadId, run) =>
          sql`INSERT OR REPLACE INTO runs ${sql.insert({ threadId, ...run })}`.pipe(Effect.asVoid, Effect.orDie),
        noteRun: (id, at, limits) =>
          encodeLimits(limits).pipe(
            Effect.flatMap((json) => sql`UPDATE runs SET limits = ${json} WHERE threadId = ${id} AND at = ${at}`),
            Effect.asVoid,
            Effect.orDie,
          ),
        runOf: (id) =>
          sql`SELECT account, at, limits FROM runs WHERE threadId = ${id} AND limits IS NOT NULL`.pipe(
            Effect.flatMap(decodeRuns),
            Effect.map(([run]) => run ?? null),
            Effect.orDie,
          ),
        countTokens: Effect.fnUntraced(
          function* (turn, { conversation, first, total }) {
            const [before] = yield* decodeTotals(
              yield* sql`SELECT input, cached, output, cost FROM token_totals WHERE conversation = ${conversation}`,
            )
            yield* sql`INSERT INTO token_totals ${sql.insert({ conversation, ...total })}
              ON CONFLICT (conversation) DO UPDATE SET ${sql.update(total)}`
            const used = before ? usedSince(before, total) : first
            if (!used || used.input + used.cached + used.output === 0) return
            const at = yield* Clock.currentTimeMillis
            // A row for each day: an agent that wakes by itself has no message of its own, and may do so for days.
            const row = { ...turn, turn: `${turn.turn} ${dayOf(new Date(at))}`, at, ...used }
            yield* sql`INSERT INTO token_usage ${sql.insert(row)}
              ON CONFLICT (threadId, turn, account) DO UPDATE SET input = input + excluded.input,
                cached = cached + excluded.cached, output = output + excluded.output,
                cost = CASE WHEN excluded.cost IS NULL THEN cost ELSE coalesce(cost, 0) + excluded.cost END`
          },
          (effect) => effect.pipe(sql.withTransaction, Effect.orDie),
        ),
        search: (words, within) => {
          const [long, short] = [words.filter(isLong), words.filter((word) => !isLong(word))]
          if (long.length === 0) return Effect.succeed({ found: [], cut: false, filling: !isFilled })
          return Effect.gen(function* () {
            const inOne = yield* inOneItem(long, short, within)
            const grouped = inOne.reduce((sum, { more }) => sum + 1 + more, 0)
            const spread = inOne.length > LISTED ? [] : yield* spreadOver(long, short, inOne, within)
            const found = [...inOne, ...spread]
            const cut = found.length > LISTED || grouped === GROUPED
            return { found: found.slice(0, LISTED), cut, filling: !isFilled }
          }).pipe(Effect.orDie)
        },
        settings: sql`SELECT key, value FROM settings`.pipe(Effect.flatMap(decodeSettings), Effect.orDie),
        saveSetting: (key, value) =>
          sql`INSERT INTO settings ${sql.insert({ key, value })}
            ON CONFLICT (key) DO UPDATE SET value = excluded.value`.pipe(Effect.asVoid, Effect.orDie),
      })
    }),
  )

  static readonly layer = (filename: string) =>
    Store.layerNoDeps.pipe(
      Layer.provide(
        SqliteMigrator.layer({ loader: SqliteMigrator.fromRecord(MIGRATIONS) }).pipe(
          Layer.provide(
            Layer.effectDiscard(
              Effect.andThen(
                backUpBefore(
                  filename,
                  Object.keys(MIGRATIONS).map((key) => Number.parseInt(key, 10)),
                ),
                Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(fillGaps)),
              ),
            ),
          ),
        ),
      ),
      // Kept available, for services with a table that nothing else needs.
      Layer.provideMerge(SqliteClient.layer({ filename })),
      Layer.orDie,
    )
}
