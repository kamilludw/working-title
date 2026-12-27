import { redo, undo } from '@codemirror/commands'
import type { EditorState, TransactionSpec } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import {
  baseOf,
  bufferOf,
  GONE,
  isUnsaved,
  keepMine,
  meet,
  restored,
  saved,
  takeTheirs,
  textOf,
} from '../src/renderer/files/buffer.ts'
import { merge } from '../src/renderer/files/merge.ts'
import { FileVersion, NO_STYLE } from '../src/shared/rpc/files.ts'

const v = (text: string) => FileVersion.make(text)
const disk = (text: string, version: string) => ({ text, version: v(version), style: NO_STYLE })
const apply = (state: EditorState, spec: TransactionSpec | null) => (spec === null ? state : state.update(spec).state)
const run = (command: typeof undo, state: EditorState) => {
  let after = state
  command({ state, dispatch: (transaction) => (after = transaction.state) })
  return after
}
const merged = (base: string, mine: string, theirs: string) => {
  const changes = merge(textOf(base), textOf(mine), textOf(theirs))
  return changes && bufferOf('a', disk(mine, '1')).update({ changes }).state.doc.toString()
}

describe('two versions of a file', () => {
  it('become one when they changed different lines', () => {
    assert.strictEqual(merged('a\nb\nc\nd\n', 'A\nb\nc\nd\n', 'a\nb\nc\nD\n'), 'A\nb\nc\nD\n')
    assert.strictEqual(merged('a\nb\nc', 'new\na\nb\nc', 'a\nb\nc\nlast'), 'new\na\nb\nc\nlast')
    assert.strictEqual(merged('a\nb\nc', 'A\nb\nc', 'a\nb'), 'A\nb')
    assert.strictEqual(merged('a\nb\nc', 'a\nb\nC', 'b\nc'), 'b\nC')
    assert.strictEqual(merged('a\nb', 'a\nB', 'a\nb'), 'a\nB')
  })

  it('stay two when the changes touch', () => {
    assert.isNull(merged('a\nb\nc', 'A\nb\nc', 'AA\nb\nc'))
    assert.isNull(merged('a\nb\nc', 'A\nb\nc', 'a\nB\nc'))
    assert.isNull(merged('a\nb\nc', 'a\nx\nb\nc', 'a\ny\nb\nc'))
    assert.isNull(merged('a\nb\nc\nd', 'a\nd', 'a\nb\nx\nc\nd'))
    assert.isNull(merged('a\n', 'a\nmine\n', 'a\ntheirs\n'))
    assert.isNull(merged('a\nb', 'a\nB', ''))
  })

  // Any other seed has to do as well.
  let seed = 7
  const below = (count: number) => {
    seed = (seed * 48_271) % 2_147_483_647
    return seed % count
  }
  /** What stands before each line, and whether that is still there. The last is what stands at the end. */
  type Edits = ReadonlyArray<{ readonly before: ReadonlyArray<string>; readonly kept: boolean }>
  const edited = (length: number, who: string): Edits => {
    const every = 1 + below(12)
    return Array.from({ length: length + 1 }, (_, at) => ({
      before: below(every) === 0 ? Array.from({ length: 1 + below(3) }, (_, nth) => `${who} ${at} ${nth}`) : [],
      kept: at === length || below(every) !== 0,
    }))
  }
  const written = (base: ReadonlyArray<string>, edits: Edits) =>
    edits.flatMap(({ before, kept }, at) => [...before, ...(kept ? base.slice(at, at + 1) : [])])
  /** Without a line, it is one that is empty. */
  const text = (lines: ReadonlyArray<string>) => lines.join('\n')
  /** The places between lines that a change is at. */
  const placesOf = (edits: Edits) =>
    new Set(edits.flatMap(({ before, kept }, at) => (kept ? (before.length > 0 ? [at] : []) : [at, at + 1])))

  it('never lose a line, whatever the changes are', () => {
    let count = 0
    for (let round = 0; round < 20_000; round++) {
      const base = Array.from({ length: 1 + below(14) }, (_, at) => `line ${at}`)
      const [mine, theirs] = [edited(base.length, 'mine'), edited(base.length, 'theirs')]
      const [mineText, theirText] = [text(written(base, mine)), text(written(base, theirs))]
      const both = mine.map(({ before, kept }, at) => ({
        before: [...before, ...(theirs[at]?.before ?? [])],
        kept: kept && theirs[at]?.kept === true,
      }))
      const result = merged(text(base), mineText, theirText)
      const isApart = placesOf(mine).isDisjointFrom(placesOf(theirs))
      if (result !== null) {
        assert.strictEqual(result, text(written(base, both)))
        count++
      } else assert.isFalse(isApart && written(base, mine).length > 0 && written(base, theirs).length > 0)
    }
    assert.isAbove(count, 2_000)
  })

  it('never lose a line among many that are the same', () => {
    const lines = () => Array.from({ length: below(9) }, () => ['', '}', 'x'][below(3)] ?? '')
    const change = (base: ReadonlyArray<string>, own: string) =>
      base.flatMap((line) => [[line], [line], [line], [], [own], [line, own], [line, line]][below(7)] ?? [])
    let count = 0
    for (let round = 0; round < 20_000; round++) {
      const base = [...lines(), 'x', ...lines()]
      const [mine, theirs] = [change(base, 'mine'), change(base, 'theirs')]
      const result = merged(text(base), text(mine), text(theirs))
      if (result === null) continue
      count++
      // Lines count as often as the base has them, and what each side added and took away.
      const all = Map.groupBy([...base, ...mine, ...theirs], (line) => line).keys()
      const times = (lines: ReadonlyArray<string>, line: string) => lines.filter((other) => other === line).length
      const of = (lines: ReadonlyArray<string>) => text(lines).split('\n')
      for (const line of all)
        assert.strictEqual(
          times(result.split('\n'), line),
          times(of(mine), line) + times(of(theirs), line) - times(of(base), line),
          JSON.stringify({ base, mine, theirs, result }),
        )
    }
    assert.isAbove(count, 1_000)
  })
})

describe('unsaved text and a change on disk', () => {
  const start = bufferOf('a.ts', disk('a\nb\nc\n', '1'))
  const mine = start.update({ changes: { from: 0, insert: 'my ' }, userEvent: 'input.type' }).state
  const theirs = disk('a\nb\nC\n', '2')

  it('are merged in one step, unsaved, that undo takes back', () => {
    const both = apply(mine, meet(mine, theirs))
    assert.strictEqual(both.doc.toString(), 'my a\nb\nC\n')
    assert.isTrue(isUnsaved(both))
    assert.isNull(baseOf(both).theirs)
    assert.strictEqual(baseOf(both).version, v('2'))

    // Now it asks, or the next save would remove what nobody may have seen go.
    const back = run(undo, both)
    assert.strictEqual(back.doc.toString(), 'my a\nb\nc\n')
    assert.deepStrictEqual(baseOf(back).theirs, theirs)
    assert.strictEqual(baseOf(back).version, v('1'))
    // Reading the same again doesn't merge again, nor does what comes next.
    assert.isNull(meet(back, theirs))
    assert.deepStrictEqual(baseOf(apply(back, meet(back, disk('a\nb\nCC\n', '3')))).theirs, disk('a\nb\nCC\n', '3'))

    const again = run(redo, back)
    assert.strictEqual(again.doc.toString(), 'my a\nb\nC\n')
    assert.isNull(baseOf(again).theirs)
    assert.strictEqual(baseOf(again).version, v('2'))
    assert.strictEqual(run(undo, run(undo, again)).doc.toString(), 'a\nb\nc\n')
  })

  it('ask once a merge is undone that was saved, or was followed by another', () => {
    const both = apply(mine, meet(mine, theirs))
    const kept = apply(both, saved(both, both, v('3')))
    assert.deepStrictEqual(baseOf(run(undo, kept)).theirs, disk('my a\nb\nC\n', '3'))

    const more = disk('a\nb\nC\nd\n', '3')
    const twice = apply(both, meet(both, more))
    assert.isNull(baseOf(twice).theirs)
    const once = run(undo, twice)
    assert.strictEqual(once.doc.toString(), 'my a\nb\nC\n')
    assert.deepStrictEqual(baseOf(once).theirs, more)
    const none = run(undo, once)
    assert.deepStrictEqual(baseOf(none).theirs, more)
    assert.deepStrictEqual(baseOf(run(redo, none)).theirs, more)
    assert.isNull(baseOf(run(redo, run(redo, none))).theirs)
    // Whoever keeps theirs has seen it.
    assert.isNull(baseOf(apply(once, keepMine(more))).theirs)
  })

  it('ask when a merge is undone while it is being saved', () => {
    const both = apply(mine, meet(mine, theirs))
    const back = run(undo, both)
    const now = apply(back, saved(back, both, v('3')))
    assert.strictEqual(now.doc.toString(), 'my a\nb\nc\n')
    assert.strictEqual(baseOf(now).version, v('1'))
    assert.deepStrictEqual(baseOf(now).theirs, disk('my a\nb\nC\n', '3'))
    // Undone and redone, it is what was sent.
    const again = run(redo, back)
    assert.isFalse(isUnsaved(apply(again, saved(again, both, v('3')))))
  })

  it('ask while there is something to redo, which a merge would end', () => {
    const undone = run(undo, mine.update({ changes: { from: 9, insert: 'long thoughts' } }).state)
    const asked = apply(undone, meet(undone, theirs))
    assert.deepStrictEqual(baseOf(asked).theirs, theirs)
    assert.include(run(redo, asked).doc.toString(), 'long thoughts')
  })

  it('keep asking while a merge can be redone, which would add its lines again', () => {
    const none = run(undo, run(undo, apply(mine, meet(mine, theirs))))
    assert.isFalse(isUnsaved(none))
    const more = disk('a\nb\nC\nd\n', '3')
    const asked = apply(none, meet(none, more))
    assert.deepStrictEqual(baseOf(asked).theirs, more)
    const again = run(redo, run(redo, asked))
    assert.strictEqual(again.doc.toString(), 'my a\nb\nC\n')
    assert.deepStrictEqual(baseOf(again).theirs, more)
  })

  it('ask when the file is gone, or what it was isn’t known', () => {
    assert.isNotNull(baseOf(apply(mine, meet(mine, GONE))).theirs)
    // Nor is no text the same as no file.
    const empty = start.update({ changes: { from: 0, to: start.doc.length } }).state
    const gone = apply(empty, meet(empty, GONE))
    assert.deepStrictEqual(baseOf(gone).theirs, GONE)
    const kept = apply(gone, keepMine(GONE))
    assert.isTrue(isUnsaved(kept))
    assert.isNull(meet(kept, GONE))
    const back = restored('a.ts', disk('my a\nb\nc\n', '1'))
    assert.isNotNull(baseOf(apply(back, meet(back, theirs))).theirs)
  })

  it('ask when the file is no text any more, once for each reason', () => {
    const [latin, folder] = ['Not UTF-8', 'A folder'].map((why) => ({ text: null, version: null, why }) as const)
    if (!latin || !folder) return assert.fail()
    const asked = apply(mine, meet(mine, latin))
    assert.deepStrictEqual(baseOf(asked).theirs, latin)
    assert.isNull(meet(asked, latin))
    assert.deepStrictEqual(baseOf(apply(asked, meet(asked, folder))).theirs, folder)
    // Also once the letters are taken back: it isn't what the disk has.
    assert.deepStrictEqual(baseOf(run(undo, asked)).theirs, latin)
    assert.isNull(baseOf(apply(asked, meet(asked, disk('a\nb\nc\n', '1')))).theirs)
    // Of a file that was gone, and kept.
    const kept = apply(mine, keepMine(GONE))
    assert.deepStrictEqual(baseOf(apply(kept, meet(kept, latin))).theirs, latin)
  })

  it('know how the file was written, also once that can’t be told any more', () => {
    const dos = { bom: true, crlf: true, mode: 0o755 }
    const styleIn = (state: EditorState) => baseOf(state).style
    const opened = bufferOf('a.bat', { ...disk('a\n', '1'), style: dos })
    const typed = opened.update({ changes: { from: 0, insert: 'my ' } }).state
    for (const other of [GONE, { ...disk('', '2'), style: { bom: null, crlf: null, mode: null } }]) {
      const asked = apply(typed, meet(typed, other))
      assert.deepStrictEqual(styleIn(asked), dos)
      assert.deepStrictEqual(styleIn(apply(asked, keepMine(other))), dos)
    }
    const unix = { bom: false, crlf: false, mode: 0o644 }
    assert.deepStrictEqual(styleIn(apply(opened, meet(opened, { ...disk('b\n', '2'), style: unix }))), unix)
    // Only the mode is another one.
    const mode = { ...disk('a\n', '1'), style: { ...dos, mode: 0o700 } }
    assert.deepStrictEqual(styleIn(apply(typed, meet(typed, mode))), mode.style)
  })

  it('leave nothing to undo when only the bytes are others', () => {
    const now = apply(mine, meet(mine, disk('a\nb\nc\n', '2')))
    assert.isNull(baseOf(now).theirs)
    assert.strictEqual(run(undo, now).doc.toString(), 'a\nb\nc\n')
  })
})

describe('saved text and changes on disk in several places', () => {
  const lines = Array.from({ length: 100 }, (_, at) => `line ${at + 1}`)
  const written = (over: Readonly<Record<number, string>>) => lines.map((line, at) => over[at + 1] ?? line).join('\n')
  const at = (state: EditorState) => state.doc.lineAt(state.selection.main.head).text

  it('leave the cursor in its line, and what was typed there to undo', () => {
    const start = bufferOf('a.ts', disk(written({}), '1'))
    const from = start.doc.line(50).from
    const spec = { changes: { from, insert: 'MINE ' }, selection: { anchor: from + 7 }, userEvent: 'input.type' }
    const typed = start.update(spec).state
    const mine = apply(typed, saved(typed, typed, v('2')))
    const theirs = written({ 10: 'ten\nand more', 50: 'MINE line 50', 90: 'ninety', 100: 'the end' })
    const now = apply(mine, meet(mine, disk(theirs, '3')))
    assert.strictEqual(now.doc.toString(), theirs)
    assert.isFalse(isUnsaved(now))
    assert.strictEqual(at(now), 'MINE line 50')
    const back = run(undo, now)
    assert.strictEqual(back.doc.toString(), theirs.replace('MINE ', ''))

    // Reload is one step of its own.
    const reloaded = apply(typed, takeTheirs(typed, disk(theirs, '3')))
    assert.strictEqual(at(reloaded), 'MINE line 50')
    assert.isFalse(isUnsaved(reloaded))
    assert.strictEqual(run(undo, reloaded).doc.toString(), typed.doc.toString())
  })

  it('leave the cursor at its letter when only its line changed', () => {
    const start = bufferOf('a.ts', disk(written({}), '1'))
    const there = start.update({ selection: { anchor: start.doc.line(50).from + 6 } }).state
    const now = apply(there, meet(there, disk(written({ 50: 'a line 50' }), '2')))
    assert.strictEqual(now.selection.main.head, there.selection.main.head + 2)
  })

  it('leave a line whole when a new one above begins the same', () => {
    const add = (state: EditorState, line: string) =>
      state.update({
        changes: { from: state.doc.length, insert: line },
        selection: { anchor: state.doc.length },
        userEvent: 'input.type',
      }).state
    const typed = add(bufferOf('todo.txt', disk('- Buy milk\n', '1')), '- Call Ann\n')
    const mine = apply(typed, saved(typed, typed, v('2')))
    const now = apply(mine, meet(mine, disk('- Buy milk\n- Pay rent\n- Call Ann\n', '3')))
    assert.strictEqual(at(now), '- Call Ann')
    assert.strictEqual(run(undo, now).doc.toString(), '- Buy milk\n- Pay rent\n')
  })

  it('leave the cursor at its letter, and that to undo, when its line is wrapped, opened or joined', () => {
    for (const [line, theirs, left] of [
      ['foo(a, b)', 'foo(a,\n  bXY)', 'foo(a,\n  b)'],
      ['run()', 'run(XY) {\n}', 'run() {\n}'],
      ['foo(a,\n  b)', 'foo(a, bXY)', 'foo(a, b)'],
    ] as const)
      for (const end of ['z\n', 'zz\n']) {
        const start = bufferOf('a.ts', disk(`a\n${line}\nm\nz\n`, '1'))
        const from = 2 + line.length - 1
        const spec = { changes: { from, insert: 'XY' }, selection: { anchor: from + 2 }, userEvent: 'input.type' }
        const typed = start.update(spec).state
        const mine = apply(typed, saved(typed, typed, v('2')))
        const now = apply(mine, meet(mine, disk(`a\n${theirs}\nm\n${end}`, '3')))
        assert.strictEqual(now.doc.toString(), `a\n${theirs}\nm\n${end}`)
        assert.strictEqual(now.doc.sliceString(0, now.selection.main.head).slice(-2), 'XY', theirs)
        assert.strictEqual(run(undo, now).doc.toString(), `a\n${left}\nm\n${end}`)
      }
  })

  it('leave whole what ⌘Z leaves, wherever the user’s new line was begun', () => {
    // After ↵ at the end of a line, or with ↵ at the end of the new one.
    for (const [from, insert] of [
      [1, '\nmine'],
      [2, 'mine\n'],
    ] as const) {
      const start = bufferOf('a.txt', disk('a\nb\nc', '1'))
      const typed = start.update({ changes: { from, insert }, userEvent: 'input.type' }).state
      const mine = apply(typed, saved(typed, typed, v('2')))
      for (const [theirs, left] of [
        ['a\nnew\nmine\nb\nc', 'a\nnew\nb\nc'],
        ['a\nmine\nnew\nb\nc', 'a\nnew\nb\nc'],
        ['a\nnew\nmine\nnew too\nb\nc', 'a\nnew\nnew too\nb\nc'],
        ['A\nmine\nb', 'A\nb'],
      ] as const) {
        const now = apply(mine, meet(mine, disk(theirs, '3')))
        assert.strictEqual(now.doc.toString(), theirs)
        assert.strictEqual(run(undo, now).doc.toString(), left, JSON.stringify([insert, theirs]))
      }
    }
    for (const [from, insert] of [
      [1, '\nmine\nmine too'],
      [2, 'mine\nmine too\n'],
    ] as const) {
      const start = bufferOf('a.txt', disk('a\nb\nc', '1'))
      const typed = start.update({ changes: { from, insert }, userEvent: 'input.type' }).state
      const mine = apply(typed, saved(typed, typed, v('2')))
      for (const theirs of ['a\nnew\nmine\nmine too\nb\nc', 'a\nmine\nnew\nmine too\nb\nc']) {
        const now = apply(mine, meet(mine, disk(theirs, '3')))
        assert.strictEqual(now.doc.toString(), theirs)
        assert.strictEqual(run(undo, now).doc.toString(), 'a\nnew\nb\nc', JSON.stringify([insert, theirs]))
      }
    }
  })

  it('join no lines when ⌘Z takes out a line break beside a new line', () => {
    for (const [from, insert, theirs, left] of [
      // ↵ at the end of a line, with the agent's line below and above the empty one.
      [1, '\n', 'a\n\nnew\nb\nc', 'a\nnew\nb\nc'],
      [1, '\n', 'a\nnew\n\nb\nc', 'a\nnew\nb\nc'],
      // Twice at the start of one, with the agent's line between them.
      [2, '\n\n', 'a\n\nnew\n\nb\nc', 'a\nnew\nb\nc'],
    ] as const) {
      const start = bufferOf('a.txt', disk('a\nb\nc', '1'))
      const typed = start.update({ changes: { from, insert }, userEvent: 'input.type' }).state
      const mine = apply(typed, saved(typed, typed, v('2')))
      const now = apply(mine, meet(mine, disk(theirs, '3')))
      assert.strictEqual(now.doc.toString(), theirs)
      assert.strictEqual(run(undo, now).doc.toString(), left, JSON.stringify([insert, theirs]))
    }
  })

  it('join no lines when ⌘Z takes out a line break right after a line that was removed', () => {
    for (const [text, from, theirs, left] of [
      ['a\nfoobar\nz\n', 5, 'a\nbar\nz\n', 'a\nbar\nz\n'],
      ['if (x) {\n  a(); b()\n}\n', 15, 'if (x) {\n b()\n}\n', 'if (x) {\n b()\n}\n'],
    ] as const) {
      const start = bufferOf('a.txt', disk(text, '1'))
      const typed = start.update({ changes: { from, insert: '\n' }, userEvent: 'input.type' }).state
      const mine = apply(typed, saved(typed, typed, v('2')))
      const now = apply(mine, meet(mine, disk(theirs, '3')))
      assert.strictEqual(now.doc.toString(), theirs)
      assert.strictEqual(run(undo, now).doc.toString(), left)
    }
  })

  it('leave no blank line when ⌘Z takes out what was typed at the end of the file, and lines came after it', () => {
    for (const insert of ['\n', '\nmine\n']) {
      const start = bufferOf('a.txt', disk('a\nb\n', '1'))
      const typed = start.update({ changes: { from: 4, insert }, userEvent: 'input.type' }).state
      const mine = apply(typed, saved(typed, typed, v('2')))
      const theirs = `a\nb\n${insert}new\n`
      const now = apply(mine, meet(mine, disk(theirs, '3')))
      assert.strictEqual(now.doc.toString(), theirs)
      assert.strictEqual(run(undo, now).doc.toString(), 'a\nb\nnew\n', JSON.stringify(insert))
    }
  })

  it('join no lines, wherever at the end of a line something was typed and a new line came', () => {
    let seed = 5
    const below = (count: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % count
    }
    for (let round = 0; round < 5_000; round++) {
      const lines = Array.from({ length: 1 + below(5) }, (_, at) => (below(4) === 0 ? '' : `line ${at}`))
      let mine = bufferOf('a', disk(lines.join('\n'), '1'))
      for (let times = 1 + below(2); times > 0; times--) {
        const { from, to } = mine.doc.line(1 + below(mine.doc.lines))
        const insert = ['\n', '\n\n', 'my', 'my\n', '\nmy', '\nmy\n'][below(6)] ?? ''
        mine = mine.update({ changes: { from: below(2) === 0 ? from : to, insert }, userEvent: 'input.type' }).state
      }
      const written = apply(mine, saved(mine, mine, v('2')))
      const theirs = mine.doc.toString().split('\n')
      theirs.splice(below(theirs.length + 1), 0, 'new')
      const now = apply(written, meet(written, disk(theirs.join('\n'), '3')))
      assert.strictEqual(now.doc.toString(), theirs.join('\n'))
      const back = run(undo, run(undo, now)).doc.toString()
      const [before, after] = [lines, back.split('\n')].map((all) => all.filter((line) => line !== '').sort())
      assert.deepStrictEqual(after, [...(before ?? []), 'new'].sort(), JSON.stringify({ lines, theirs, back }))
    }
  })

  it('leave a cursor in its line, wherever in that it is', () => {
    const start = bufferOf('a.ts', disk('load()\nrun()\n\nend', '1'))
    const inLine = (anchor: number, text: string, unsaved: boolean) => {
      const there = start.update({
        selection: { anchor },
        ...(unsaved && { changes: { from: 15, insert: 'my ' } }),
      }).state
      const now = apply(there, meet(there, disk(text, '2')))
      return `${at(now)}|${now.selection.main.head - now.doc.lineAt(now.selection.main.head).from}`
    }
    assert.strictEqual(inLine(7, 'load()\ncheck()\nrun()\n\nend', false), 'run()|0')
    assert.strictEqual(inLine(13, 'load()\nrun()\ncheck()\n\nend', false), '|0')
    assert.strictEqual(inLine(16, 'load()\nrun()\n\nend\nmore', false), 'end|2')
    assert.strictEqual(inLine(17, 'load()\nrun()\n\nend\nmore', false), 'end|3')
    // Merged with unsaved text.
    assert.strictEqual(inLine(7, 'load()\ncheck()\nrun()\n\nend', true), 'run()|0')
    // In the line itself it stays at the start.
    assert.strictEqual(inLine(7, 'load()\nawait run()\n\nend', false), 'await run()|0')
  })

  it('give exactly what the disk has', () => {
    let seed = 11
    const below = (count: number) => {
      seed = (seed * 48_271) % 2_147_483_647
      return seed % count
    }
    const some = () => Array.from({ length: below(12) }, () => ['', 'a', 'b\r', 'c\rd', '}'][below(5)] ?? '').join('\n')
    for (let round = 0; round < 5_000; round++) {
      const [old, text] = [some(), some()]
      const start = bufferOf('a', disk(old, '1'))
      const there = start.update({ selection: { anchor: below(start.doc.length + 1) } }).state
      const now = apply(there, meet(there, disk(text, '2')))
      assert.isTrue(now.doc.eq(textOf(text)), JSON.stringify({ old, text, now: now.doc.toString() }))
      assert.isFalse(isUnsaved(now))
    }
  })

  it('are taken as one when there are too many different lines to compare', () => {
    const many = Array.from({ length: 60_000 }, (_, nth) => `line ${nth}`)
    const [old, now] = [many.join('\n'), many.toReversed().join('\n')]
    const start = bufferOf('a', disk(old, '1'))
    assert.strictEqual(apply(start, meet(start, disk(now, '2'))).doc.toString(), now)
  })
})
