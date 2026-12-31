import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { assert, describe, it } from 'vitest'
import { newSince, takeOut, thingsIn } from '../src/renderer/whatsNew.ts'

const TEXT = `# New

About - this: list.

- Keep going: say “work until 10”
-
- Find: ⌘K: chats
`

describe('what is new', () => {
  it('reads a name and a place from each line, and keeps the place of what was taken out', () => {
    assert.deepStrictEqual(thingsIn(TEXT), [
      { name: 'Keep going', where: 'say “work until 10”' },
      null,
      { name: 'Find', where: '⌘K: chats' },
    ])
  })

  it('gives what was not shown yet, the newest first', () => {
    const things = thingsIn(TEXT)
    const names = (shown: number) => newSince(things, shown).map(({ name }) => name)
    assert.deepStrictEqual([names(0), names(1), names(3), names(9)], [['Find', 'Keep going'], ['Find'], [], []])
  })

  it('asks for several to be taken out at once', () => {
    const things = newSince(thingsIn(TEXT), 0)
    assert.strictEqual(
      takeOut(things),
      'Take these out of the app:\n- Find: ⌘K: chats\n- Keep going: say “work until 10”',
    )
    assert.strictEqual(takeOut(things.slice(1)), 'Take this out of the app:\n- Keep going: say “work until 10”')
  })

  it('has a short line for each', () => {
    const things = thingsIn(readFileSync(join(import.meta.dirname, '../docs/new.md'), 'utf8'))
    assert.isAtLeast(things.length, 15)
    for (const thing of things) if (thing) assert.isBelow(`${thing.name} ${thing.where}`.length, 100, thing.name)
  })
})
