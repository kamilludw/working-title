import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Chunk, diff } from '@codemirror/merge'
import { ChangeSet, type ChangeSpec, Text } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { applyChanges } from '../src/shared/edits.ts'
import { byLine, patchOf } from '../src/shared/lineDiff.ts'

const HOW = byLine({ scanLimit: 1_000, timeout: 60_000 })
const textOf = (lines: ReadonlyArray<string>) => Text.of([...lines])
const long = Array.from({ length: 2_500 }, (_, at) =>
  at % 7 === 0 ? '' : at % 5 === 0 ? '  }' : `  const value${at} = compute(${at % 90}, 'some text')`,
)
const edited = (count: number) =>
  long.map((line, at) => (at % (long.length / count) === 100 % (long.length / count) ? `${line} // now` : line))
/** The lines of each change, before and after. */
const linesIn = (chunks: ReadonlyArray<Chunk>, a: Text, b: Text) =>
  chunks.map(({ endA, endB, fromA, fromB, toA, toB }) => [
    fromA === toA ? null : a.sliceString(fromA, endA),
    fromB === toB ? null : b.sliceString(fromB, endB),
  ])

describe('a diff by lines', () => {
  it('finds a few changes in a long file, and many', () => {
    for (const count of [10, 250]) {
      const [before, after] = [textOf(long), textOf(edited(count))]
      const lines = linesIn(Chunk.build(before, after, HOW), before, after)
      assert.strictEqual(lines.length, count)
      for (const [old, now] of lines) assert.strictEqual(now, `${old} // now`)
    }
  })

  it('gives the letters that changed in a line', () => {
    const [change, ...others] = diff('a\nconst b = 1\nc', 'a\nconst b = 2\nc', HOW)
    assert.deepStrictEqual(others, [])
    assert.deepInclude(change, { fromA: 12, toA: 13, fromB: 12, toB: 13 })
  })

  it('makes one text of the other, whatever is at the ends', () => {
    let seed = 7
    const random = (below: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % below
    }
    const some = () =>
      Array.from({ length: random(9) }, () => ['a', 'b', '', 'c c', '}', 'é😀', '  }', '  '][random(8)]).join('\n')
    for (let round = 0; round < 5_000; round++) {
      const [before, after] = [some(), some()]
      const how = round % 2 === 0 ? HOW : byLine({ scanLimit: 1_000, timeout: 60_000 }, (line) => line.trimStart())
      const changes = diff(before, after, how).map(({ fromA, fromB, toA, toB }) => ({
        from: fromA,
        to: toA,
        insert: after.slice(fromB, toB),
      }))
      assert.strictEqual(applyChanges(before, changes), after, JSON.stringify([before, after]))
    }
  })

  it('stays whole when time is up', () => {
    const [before, after] = [long.join('\n'), edited(10).join('\n')]
    const changes = diff(before, after, byLine({ scanLimit: 1_000, timeout: 0.001 }))
    const specs = changes.map(({ fromA, fromB, toA, toB }) => ({
      from: fromA,
      to: toA,
      insert: after.slice(fromB, toB),
    }))
    assert.strictEqual(applyChanges(before, specs), after)
  })

  it('writes a patch as git does', () => {
    const dir = mkdtempSync(join(tmpdir(), 'patch-'))
    const [a, b] = [join(dir, 'a'), join(dir, 'b')]
    const git = (before: string, after: string) => {
      writeFileSync(a, before)
      writeFileSync(b, after)
      const { stdout } = spawnSync('git', ['diff', '--no-index', '--no-ext-diff', '--no-color', a, b], {
        encoding: 'utf8',
      })
      const hunks = stdout.slice(stdout.search(/^@@/m)).replace(/\n$/, '')
      // Git leaves out a count of 1, and adds the function that a hunk is in.
      return hunks.replace(
        /^@@ -(\d+)(,\d+)? \+(\d+)(,\d+)? @@.*/gm,
        (_, one, a = ',1', two, b = ',1') => `@@ -${one}${a} +${two}${b} @@`,
      )
    }
    const line = (at: number) => `line ${at}`
    const text = (...gone: ReadonlyArray<number>) =>
      Array.from({ length: 30 }, (_, at) => (gone.includes(at) ? `new ${at}` : line(at)))
    const pairs = [
      [text(), text(0)],
      [text(), text(29)],
      [text(), text(5, 12)],
      [text(), text(5, 13)],
      [text(), ['first', ...text(20)]],
      [text(), text().filter((_, at) => at !== 14)],
      [text(), []],
      [[], text()],
    ].flatMap(([before = [], after = []]) => {
      const [one, two] = [before.join('\n'), after.join('\n')]
      return [
        [one, two],
        [`${one}\n`, `${two}\n`],
        [`${one}\n`, two],
      ] as const
    })
    for (const [before, after] of pairs) assert.strictEqual(patchOf(before, after, 60_000), git(before, after))
    assert.strictEqual(patchOf('a\n', 'a\n', 60_000), '')
    rmSync(dir, { recursive: true })
  })

  it('is the same while one types as when it is made anew', () => {
    const before = textOf(long)
    let after = textOf(edited(10))
    let chunks = Chunk.build(before, after, HOW)
    const type = (change: ChangeSpec) => {
      const changes = ChangeSet.of(change, after.length)
      after = changes.apply(after)
      chunks = Chunk.updateB(chunks, before, after, changes, HOW)
      const anew = Chunk.build(before, after, HOW)
      assert.deepStrictEqual(linesIn(chunks, before, after), linesIn(anew, before, after))
    }
    // In the middle of a line, so that what is compared again begins in one.
    for (const letter of 'typed') type({ from: after.line(1_204).from + 9, insert: letter })
    type({ from: after.line(1_300).to, insert: '\nnew\nlines' })
    type({ from: after.line(600).from, to: after.line(640).from })
    type({ from: after.length, insert: '\n' })
    type({ from: 0, insert: '\n' })
  })
})
