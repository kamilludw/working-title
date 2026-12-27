import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { findReplaceable, replaceIn } from '../src/backend/files/replace.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { backFrom, keysAfter, keysOf, stepFor } from '../src/renderer/files/replacing.ts'
import { applyChanges } from '../src/shared/edits.ts'
import { inverseOf, matcherFor, replaceableIn, replacementFor } from '../src/shared/replace.ts'
import { FileVersion, type SearchOptions, WHOLE } from '../src/shared/rpc/files.ts'

const PLAIN: SearchOptions = { matchCase: false, wholeWord: false, regex: false }
const all = (text: string, query: string, typed: string, options: Partial<SearchOptions> = {}) => {
  const chosen = { ...PLAIN, ...options }
  const matches = replaceableIn(text, matcherFor(query, chosen), null)
  const changes = matches.map((match) => ({
    from: match.from,
    to: match.from + match.old.length,
    insert: replacementFor(match, typed, chosen.regex),
  }))
  return { matches, changes, text: applyChanges(text, changes) }
}

describe('replacing', () => {
  it('finds as the search does', () => {
    assert.strictEqual(all('Cat cat\r\nconcat', 'cat', 'dog').text, 'dog dog\r\ncondog')
    assert.strictEqual(all('Cat cat\nconcat', 'cat', 'dog', { matchCase: true }).text, 'Cat dog\ncondog')
    assert.strictEqual(all('Cat cat\nconcat', 'cat', 'dog', { wholeWord: true }).text, 'dog dog\nconcat')
    assert.strictEqual(all('a.b(c) axb', 'a.b(c)', '$1').text, '$1 axb')
    assert.strictEqual(all('aaa', 'x*', '-', { regex: true }).text, 'aaa')
    assert.throws(() => matcherFor('(', { ...PLAIN, regex: true }), SyntaxError)
  })

  it('puts groups in', () => {
    const swap = (typed: string) => all('get(a, b)', '(\\w), (\\w)(x)?', typed, { regex: true }).text
    assert.strictEqual(swap('$2, $1'), 'get(b, a)')
    assert.strictEqual(swap('$3$&$$1'), 'get(a, b$1)')
    // The first and a 2, and nothing that isn't there.
    assert.strictEqual(swap('$12 $9 $0'), 'get(a2 $9 $0)')
  })

  it('shows what is around a match', () => {
    const { matches } = all(`  ${'x'.repeat(60)}cat!\n  cat`, 'cat', '')
    assert.deepStrictEqual(
      matches.map(({ after, before, line }) => [line, before, after]),
      [
        [1, `…${'x'.repeat(40)}`, '!'],
        [2, '', ''],
      ],
    )
  })

  it('can be taken back', () => {
    const { changes, matches, text } = all('one two one\none', 'one', 'three')
    assert.strictEqual(text, 'three two three\nthree')
    const back = inverseOf(
      changes,
      matches.map(({ old }) => old),
    )
    assert.strictEqual(applyChanges(text, back), 'one two one\none')
  })

  it('leaves out the same match when a deletion right beside it is taken back', () => {
    const was = 'foofoofoo'
    const fileOf = (text: string, version: string) => ({
      path: 'a.ts',
      source: { _tag: 'Disk' as const, version: FileVersion.make(version) },
      matches: all(text, 'foo', '').matches,
    })
    for (const kept of [0, 1, 2]) {
      const before = fileOf(was, '1')
      const step = stepFor(before, '', false, (index) => index === kept)
      const now = fileOf(applyChanges(was, step.changes), '2')
      const undo = backFrom(step, now.source)
      const left = keysAfter(new Set([keysOf(before)[kept] ?? '']), [undo], [now])
      assert.deepStrictEqual([...left], keysOf(now))

      const again = fileOf(applyChanges('foo', undo.changes), '3')
      const leftAgain = keysAfter(left, [backFrom(undo, again.source)], [again])
      assert.deepStrictEqual([...leftAgain], [keysOf(before)[kept]])
    }
  })
})

const Tools = Exec.layer.pipe(Layer.provideMerge(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))

describe('replacing in files', () => {
  const setup = Effect.acquireRelease(
    Effect.sync(() => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'replace-')))
      execFileSync('git', ['init', '-q'], { cwd: root })
      return root
    }),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )

  it.live('stops an expression that would take for ever', () =>
    Effect.gen(function* () {
      const root = yield* setup
      // Git finds the call and is done; what comes after it takes JavaScript ages.
      writeFileSync(join(root, 'a.ts'), `run(); ${'some words '.repeat(6)}\n`)
      const slow = { ...PLAIN, regex: true }
      const { message } = yield* Effect.flip(findReplaceable(root, WHOLE, '(\\w+\\s*)+\\(', slow))
      assert.strictEqual(message, 'This expression takes too long.')
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

  it.live('finds no more than can be shown', () =>
    Effect.gen(function* () {
      const root = yield* setup
      // One line for git.
      writeFileSync(join(root, 'a.js'), 'e'.repeat(5_000))
      const { capped, files } = yield* findReplaceable(root, WHOLE, 'e', PLAIN)
      assert.isTrue(capped)
      assert.strictEqual(files[0]?.matches.length, 2_000)
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

  it.live('names the files that it has to leave out', () =>
    Effect.gen(function* () {
      const root = yield* setup
      const write = (path: string, text: string | Uint8Array) => writeFileSync(join(root, path), text)
      write('a.ts', 'price\n')
      write('big.json', `price\n${'x'.repeat(2 * 1024 * 1024)}`)
      write('excel.csv', Buffer.from('caf\u00e9;price\n', 'latin1'))
      write('b.ts', 'the cost\n')
      const found = yield* findReplaceable(root, WHOLE, 'price', PLAIN)
      assert.deepStrictEqual(
        found.files.map(({ path }) => path),
        ['a.ts'],
      )
      assert.deepStrictEqual(found.skipped, [
        { path: 'big.json', why: 'big.json: Larger than 2 MB, so only to read.' },
        { path: 'excel.csv', why: 'excel.csv: Not UTF-8, so only to read.' },
      ])
      const other = yield* findReplaceable(root, WHOLE, '(?=cost)', { ...PLAIN, regex: true })
      assert.deepStrictEqual(other, {
        files: [],
        skipped: [{ path: 'b.ts', why: 'b.ts: Its matches can’t be replaced.' }],
        capped: false,
      })
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

  it.live('changes those that are as they were found', () =>
    Effect.gen(function* () {
      const root = yield* setup
      const write = (path: string, text: string) => writeFileSync(join(root, path), text)
      const read = (path: string) => readFileSync(join(root, path), 'utf8')
      write('.gitignore', 'ignored\n')
      write('ignored', 'price\n')
      write('a.ts', 'price\r\nPRICE price\r\n')
      write('b.ts', 'price\n')
      const { capped, files } = yield* findReplaceable(root, WHOLE, 'price', { ...PLAIN, matchCase: true })
      assert.isFalse(capped)
      assert.deepStrictEqual(
        files.map(({ matches, path }) => [path, matches.map(({ from, line }) => [line, from])]),
        [
          [
            'a.ts',
            [
              [1, 0],
              [2, 12],
            ],
          ],
          ['b.ts', [[1, 0]]],
        ],
      )

      write('b.ts', 'the price\n')
      const wanted = files.map(({ matches, path, version }) => ({
        path,
        version,
        changes: matches.map(({ from, old }) => ({ from, to: from + old.length, insert: 'cost' })),
      }))
      const why = (path: string) => `${path}: no`
      const [a] = wanted
      assert(a)
      const outside = { ...a, path: '../a.ts' }
      const result = yield* Effect.promise(() => replaceIn(root, [...wanted, outside], why))
      assert.deepStrictEqual(
        result.done.map(({ path }) => path),
        ['a.ts'],
      )
      assert.deepStrictEqual(result.refused, [
        { path: 'b.ts', why: 'b.ts has changed since.' },
        { path: '../a.ts', why: '../a.ts: no' },
      ])
      assert.strictEqual(read('a.ts'), 'cost\r\nPRICE cost\r\n')
      assert.strictEqual(read('b.ts'), 'the price\n')
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )
})
