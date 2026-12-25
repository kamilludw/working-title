import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { diffLines } from '../../shared/diffLines.ts'
import { type FileChange, ItemId, type ProjectId, ThreadId } from '../../shared/domain.ts'
import type { Commit } from '../../shared/rpc/git.ts'
import type { Writer } from '../../shared/rpc/history.ts'
import { isLong } from '../../shared/search.ts'
import { parseDiff } from './changes.ts'
import { git } from './git.ts'

/** What is read at most. Whatever is bigger was made by a tool, or says no more. */
const MAX_FILES = 50
const MAX_LINES = 5_000
const MAX_MATCHES = 5_000
const MAX_CHANGES = 500
const MAX_CHANGE = 200_000
const SHOWN = 3
/** How much of what a chat wrote has to be in the commit, or of the commit in what the chat wrote. */
const SHARE = 0.6
/** Less than this can be the same by chance. */
const MIN_LETTERS = 20

/** What is left of a line however it is formatted. Nothing of one that only has brackets. */
const bare = (line: string) => {
  const text = line.replace(/[\s'"`;,]+/g, '')
  return /[\p{L}\p{N}]/u.test(text) ? text : ''
}
type Lines = ReadonlySet<string>
const allOf = (lines: ReadonlyArray<string>): Lines => new Set(lines.map(bare).filter((text) => text !== ''))

/** By path, what a commit adds and didn't just move or format. None for a merge. */
const readAdded = Effect.fnUntraced(function* (root: string, commit: Commit) {
  const plain = ['diff-tree', '--root', '-r', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv']
  const env = { GIT_LITERAL_PATHSPECS: '1' }
  const files = parseDiff(yield* git([...plain, '--raw', '--numstat', '-z', commit], { cwd: root }))
    .filter(({ lines, path }) => isLong(path) && lines !== null && lines.added > 0 && lines.added <= MAX_LINES)
    .slice(0, MAX_FILES)
  if (files.length === 0) return new Map<string, Lines>()
  const paths = files.map(({ path }) => path)
  const diff = yield* git([...plain, '--no-color', '-p', '-U0', commit, '--', ...paths], { cwd: root, env })
  const parts = diff.split(/^diff --git .*\n/m).slice(1)
  // A file that became a link has two.
  if (parts.length !== paths.length) return new Map<string, Lines>()
  return new Map(
    paths.map((path, nth) => {
      const lines = (parts[nth] ?? '').replace(/^.*?(?=^@@ )/ms, '').split('\n')
      const those = (sign: string) => allOf(lines.flatMap((line) => (line.startsWith(sign) ? line.slice(1) : [])))
      return [path, those('+').difference(those('-'))]
    }),
  )
})

const writtenIn = ({ diff, kind }: FileChange) =>
  allOf(diffLines(kind, diff).flatMap(({ kind, text }) => (kind === 'added' ? text.slice(1) : [])))
const lettersIn = (lines: Iterable<string>) => [...lines].reduce((sum, line) => sum + line.length, 0)

interface Change {
  readonly threadId: ThreadId
  readonly itemId: ItemId
  readonly changes: ReadonlyArray<FileChange>
}
/** The chats that wrote what a commit adds, those that wrote last first, each with the change that has the most of it. */
export const writersOf = (
  added: ReadonlyMap<string, Lines>,
  /** The newest first. */
  changes: ReadonlyArray<Change>,
): ReadonlyArray<Writer> => {
  const inCommit = lettersIn([...added.values()].flatMap((lines) => [...lines]))
  return [...Map.groupBy(changes, ({ threadId }) => threadId)].flatMap(([threadId, own]) => {
    /** With their paths, as two files can have the same line. */
    const [written, kept] = [new Set<string>(), new Set<string>()]
    let best = { itemId: null as ItemId | null, letters: 0 }
    for (const { changes, itemId } of own) {
      let letters = 0
      for (const change of changes)
        for (const [path, lines] of added) {
          if (change.path !== path && !change.path.endsWith(`/${path}`)) continue
          for (const line of writtenIn(change)) {
            written.add(`${path}\n${line}`)
            if (!lines.has(line)) continue
            kept.add(`${path}\n${line}`)
            letters += line.length
          }
        }
      if (letters > best.letters) best = { itemId, letters }
    }
    const [all, there] = [written, kept].map((lines) =>
      lettersIn([...lines].map((it) => it.slice(it.indexOf('\n') + 1))),
    )
    if (best.itemId === null || all === undefined || there === undefined || there < MIN_LETTERS) return []
    return there >= SHARE * all || there >= SHARE * inCommit ? [{ threadId, itemId: best.itemId }] : []
  })
}

const Row = Schema.Struct({
  threadId: ThreadId,
  itemId: ItemId,
  at: Schema.NullOr(Schema.Number),
  changes: Schema.fromJsonString(
    Schema.Array(
      Schema.Struct({ path: Schema.String, kind: Schema.Literals(['add', 'delete', 'update']), diff: Schema.String }),
    ),
  ),
})
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

export const findWriters = Effect.fnUntraced(function* (projectId: ProjectId, root: string, commit: Commit) {
  const sql = yield* SqlClient.SqlClient
  const added = yield* readAdded(root, commit)
  if (added.size === 0) return []
  const committed = Number(yield* git(['log', '--max-count=1', '--format=%ct', commit, '--'], { cwd: root }))
  const paths = [...added.keys()].map((path) => `"${path.replaceAll('"', '""')}"`).join(' OR ')
  const rows = yield* sql`SELECT threadId, items.id AS itemId, at, json ->> '$.content.changes' AS changes
    FROM items JOIN threads ON threads.id = threadId
    WHERE seq IN (SELECT rowid FROM item_search WHERE item_search MATCH ${paths} ORDER BY rowid DESC LIMIT ${MAX_MATCHES})
      AND projectId = ${projectId} AND length(json) < ${MAX_CHANGE}
      AND json ->> '$.content._tag' = 'FileChange' AND json ->> '$.status' = 'completed'
      AND (at IS NULL OR at < ${(committed + 1) * 1000})
    ORDER BY at DESC, seq DESC LIMIT ${MAX_CHANGES}`.pipe(Effect.flatMap(decodeRows), Effect.orDie)
  // A fork has the changes of the chat it was made from, which was there first.
  const once = new Map(rows.map((row) => [`${row.at} ${row.itemId}`, row]))
  return writersOf(added, [...once.values()]).slice(0, SHOWN)
})
