import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, type Scope } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { saveCheckpoint } from '../src/backend/git/checkpoints.ts'
import { readDiff } from '../src/backend/git/diff.ts'
import { readMovedLines } from '../src/backend/git/movedLines.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, ThreadId } from '../src/shared/domain.ts'
import { Commit, type Comparison } from '../src/shared/rpc/git.ts'
import type { Lines } from '../src/shared/rpc/parts.ts'

const Tools = Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))
const UNSTAGED = { _tag: 'Unstaged' } as const

const sum = (last: string) => [
  'export const sumOf = (cart: Cart) => {',
  '  const prices = cart.items.map(({ price }) => price)',
  '  const total = prices.reduce((sum, price) => sum + price, 0)',
  `  return ${last}`,
  '}',
]
const REST = ['export const one = "the first of them"', 'export const two = "the second of them"']
const text = (...lines: ReadonlyArray<string>) => `${lines.join('\n')}\n`

const test = (
  name: string,
  body: (repo: {
    readonly root: string
    readonly git: (...args: ReadonlyArray<string>) => string
    readonly write: (path: string, content: string) => void
    /** The texts of the lines that moved, on each side of a file's diff. */
    readonly moved: (
      comparison: Comparison,
      path: string,
    ) => Effect.Effect<{ removed: Array<string>; added: Array<string> }, unknown, Exec>
  }) => Effect.Effect<void, unknown, Exec | Scope.Scope>,
) =>
  it.live(name, () =>
    Effect.gen(function* () {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'moved-')))
      yield* Effect.addFinalizer(() => Effect.sync(() => rmSync(root, { recursive: true, force: true })))
      const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
      const write = (path: string, content: string) => writeFileSync(join(root, path), content)
      git('init', '-qb', 'main')
      git('config', 'user.name', 'T')
      git('config', 'user.email', 't@e')
      // Whatever the user prefers to see.
      git('config', 'color.diff.old', 'magenta')
      git('config', 'diff.noprefix', 'true')
      git('config', 'diff.interHunkContext', '9')
      write('cart.ts', text(...sum('total'), '', ...REST))
      git('add', '.')
      git('commit', '-qm', 'First')
      const moved = Effect.fnUntraced(function* (comparison: Comparison, path: string) {
        const diff = yield* readDiff(root, { comparison, path, from: null, submodule: false })
        assert(diff._tag === 'Text')
        const { after, before, ids } = diff
        const all = yield* readMovedLines(root, comparison)
        const it = all.find((it) => it.before === ids.before && it.after === ids.after)
        const pick = (text: string | null, lines: ReadonlyArray<Lines> = []) =>
          lines.flatMap(({ from, to }) => (text ?? '').split('\n').slice(from, to))
        return { removed: pick(before, it?.removed), added: pick(after, it?.added) }
      })
      yield* body({ root, git, write, moved })
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

describe('lines that only moved', () => {
  test('to a file that git does not know yet, but for the one that changed', ({ git, moved, root, write }) =>
    Effect.gen(function* () {
      const [thread, message] = [ThreadId.make('t'), ItemId.make('m')]
      yield* saveCheckpoint(root, thread, message)
      const kept = git('for-each-ref', '--format=%(objectname)', 'refs/hearthside').split('\n')[0] ?? ''
      write('cart.ts', text(...REST))
      write('sum.ts', text('import type { Cart } from "./cart.ts"', '', ...sum('Math.round(total)')))
      const head = Commit.make(git('rev-parse', 'HEAD'))
      const all = [
        UNSTAGED,
        { _tag: 'SinceBase', commit: head } as const,
        { _tag: 'SinceMessage', commit: Commit.make(kept) } as const,
      ]
      for (const comparison of all) {
        const { added } = yield* moved(comparison, 'sum.ts')
        assert.deepStrictEqual(added.slice(0, 3), sum('').slice(0, 3), comparison._tag)
        assert.notInclude(added.join('\n'), 'Math.round')
        assert.notInclude(added.join('\n'), 'import')
        const { removed } = yield* moved(comparison, 'cart.ts')
        assert.deepStrictEqual(removed.slice(0, 3), sum('').slice(0, 3))
        assert.notInclude(removed.join('\n'), 'return total')
      }
      // The user's own index knows nothing of it.
      assert.strictEqual(git('status', '--porcelain', 'sum.ts'), '?? sum.ts')
      git('add', '.')
      assert.deepStrictEqual((yield* moved({ _tag: 'Staged' }, 'sum.ts')).added.slice(0, 3), sum('').slice(0, 3))
      git('commit', '-qm', 'Second')
      const commit = Commit.make(git('rev-parse', 'HEAD'))
      const { added } = yield* moved({ _tag: 'InCommit', commit, parent: head }, 'sum.ts')
      assert.deepStrictEqual(added.slice(0, 3), sum('').slice(0, 3))
    }))
  test('within a file, with another indentation, and without an end', ({ moved, write }) =>
    Effect.gen(function* () {
      const inner = sum('total').map((line) => `    ${line}`)
      write('cart.ts', text(...REST, 'namespace Sums {', ...inner, '}').trimEnd())
      const { added, removed } = yield* moved(UNSTAGED, 'cart.ts')
      assert.includeMembers(added, inner.slice(0, 4))
      assert.includeMembers(removed, sum('total').slice(0, 4))
      assert.notInclude(added, 'namespace Sums {')
    }))
  test('are not two that were swapped', ({ moved, write }) =>
    Effect.gen(function* () {
      const [one = '', two = ''] = REST
      write('cart.ts', text(...sum('total'), '', two, one))
      assert.deepStrictEqual(yield* moved(UNSTAGED, 'cart.ts'), { removed: [], added: [] })
    }))
  test('are found by their place, whatever is written in them', ({ git, moved, write }) =>
    Effect.gen(function* () {
      const odd = [
        '@@ -1,3 +1,3 @@ a line that looks like one of git',
        '-- a comment in SQL, say',
        '\\ No newline at all',
      ]
      write('a.sql', text(...odd, ...REST))
      git('add', '.')
      git('commit', '-qm', 'Odd')
      write('a.sql', text(...REST))
      write('b.sql', text('select 1', ...odd))
      assert.deepStrictEqual((yield* moved(UNSTAGED, 'b.sql')).added, odd)
      assert.deepStrictEqual((yield* moved(UNSTAGED, 'a.sql')).removed, odd)
    }))
})
