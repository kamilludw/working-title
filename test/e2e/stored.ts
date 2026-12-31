import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { ItemContent, ItemStatus } from '../../src/shared/domain.ts'
import { expect, type Hearthside } from './harness.ts'

export type Said = readonly [ItemContent, ItemStatus?]
/** Puts these in the only chat, a second apart, and starts the app again. */
export const store = async (hearthside: Hearthside, items: ReadonlyArray<Said>) => {
  await hearthside.send('hello')
  await expect(hearthside.transcript()).toContainText('Echo: hello')
  await hearthside.app.close()
  const db = new DatabaseSync(join(hearthside.home, 'data', 'data.db'))
  const add = db.prepare('INSERT INTO items (threadId, id, json) SELECT id, ?, ? FROM threads')
  const from = Date.now() - items.length * 1_000
  db.exec('BEGIN')
  for (const [at, [content, status = 'completed']] of items.entries())
    add.run(`stored-${at}`, JSON.stringify({ id: `stored-${at}`, status, content, at: from + at * 1_000 }))
  db.exec('COMMIT')
  db.close()
  await hearthside.launch()
}
