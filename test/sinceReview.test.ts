import { execFileSync } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { forgetCheckpoints, saveCheckpoint } from '../src/backend/git/checkpoints.ts'
import { seeSince } from '../src/backend/git/sinceReview.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, ThreadId } from '../src/shared/domain.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
const review = ThreadId.make('review')
const [asked, between] = [ItemId.make('asked'), ItemId.make('between')]
const atFirst = { _tag: 'Message', id: asked } as const

/** A branch with a change, as it was when a review of it was asked for. */
const reviewed = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'since-review-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd: dir, encoding: 'utf8' }).trim()
  const write = (path: string, text: string) => writeFileSync(join(dir, path), text)
  const commit = (path: string, text: string, ...more: ReadonlyArray<string>) => {
    write(path, text)
    git('add', '.')
    git('commit', '-qm', path, ...more)
  }
  git('init', '-qb', 'main')
  commit('a.txt', 'one\n')
  git('switch', '-qc', 'mine')
  commit('mine.txt', 'mine\n')
  write('new.txt', 'new\n')
  yield* saveCheckpoint(dir, review, asked)
  const see = (since: Parameters<typeof seeSince>[2] = atFirst) => seeSince(dir, review, since)
  /** The files that are new, as the reviewer sees them. */
  const seen = Effect.fnUntraced(function* (since?: Parameters<typeof seeSince>[2]) {
    const it = yield* see(since)
    if (it._tag !== 'New') return assert.fail(it._tag)
    return { ...it, files: git('diff', '--name-only', it.from, it.to).split('\n') }
  })
  return { dir, git, write, commit, see, seen }
})

const live = (name: string, test: Effect.Effect<void, unknown, Exec | import('effect').Scope.Scope>) =>
  it.live(name, () => test.pipe(Effect.scoped, Effect.provide(layer)))

describe('what is new since a review', () => {
  live(
    'is what was changed, added and committed, also when the reviewer was asked something in between',
    Effect.gen(function* () {
      const { commit, dir, seen, write } = yield* reviewed
      const afterFirst = Date.now()
      commit('mine.txt', 'mended\n')
      yield* saveCheckpoint(dir, review, between)
      write('more.txt', 'more\nlines\n')
      const first = yield* seen()
      assert.deepStrictEqual(first.files, ['mine.txt', 'more.txt'])
      assert.deepStrictEqual(first.size, { files: 2, lines: 4 })
      assert.isAtMost(first.at ?? Number.NaN, afterFirst)
      // The next round begins where this one ended.
      write('new.txt', 'newer\n')
      const second = yield* seen({ _tag: 'Snapshot', commit: first.to })
      assert.deepStrictEqual([second.from, second.files], [first.to, ['new.txt']])
      assert.isAbove(second.at ?? Number.NaN, afterFirst)
    }),
  )
  live(
    'is nothing while the files are the same, committed or not',
    Effect.gen(function* () {
      const { git, see } = yield* reviewed
      assert.strictEqual((yield* see())._tag, 'Same')
      git('add', '.')
      git('commit', '-qm', 'As it was')
      assert.strictEqual((yield* see())._tag, 'Same')
    }),
  )
  live(
    'has no work of others: not after a rebase, a merge, a pull or a picked commit',
    Effect.gen(function* () {
      const { commit, git, see } = yield* reviewed
      git('add', '.')
      git('commit', '-qm', 'All')
      const mine = git('rev-parse', 'HEAD')
      git('switch', '-q', 'main')
      commit('theirs.txt', 'theirs\n')
      git('switch', '-q', 'mine')
      const steps = [
        ['rebase', '-q', 'main'],
        ['merge', '-q', '--no-edit', 'main'],
        ['pull', '-q', '--no-rebase', '--no-edit', '.', 'main'],
        ['cherry-pick', 'main'],
      ]
      for (const step of steps) {
        git(...step)
        commit('mine.txt', `after ${step[0]}\n`)
        assert.strictEqual((yield* see())._tag, 'Unsure', step[0])
        git('reset', '-q', '--hard', mine)
      }
    }),
  )
  live(
    'has no work of others while a merge or a picked commit is not finished',
    Effect.gen(function* () {
      const { commit, git, see, write } = yield* reviewed
      git('switch', '-q', 'main')
      commit('mine.txt', 'theirs\n')
      git('switch', '-q', 'mine')
      for (const step of [
        ['merge', '-q', 'main'],
        ['cherry-pick', 'main'],
      ]) {
        assert.throws(() => git(...step))
        write('mine.txt', 'both\n')
        git('add', 'mine.txt')
        assert.strictEqual((yield* see())._tag, 'Unsure', step[0])
        git('reset', '-q', '--hard')
      }
    }),
  )
  live(
    'is still told after an amend, on another branch from there, and on main after a push',
    Effect.gen(function* () {
      const { commit, dir, git, seen } = yield* reviewed
      commit('mine.txt', 'mended\n', '--amend')
      assert.deepStrictEqual((yield* seen()).files, ['mine.txt'])
      git('switch', '-qc', 'renamed')
      commit('mine.txt', 'better\n')
      assert.deepStrictEqual((yield* seen()).files, ['mine.txt'])
      git('switch', '-q', 'main')
      git('switch', '-q', 'renamed')
      assert.deepStrictEqual((yield* seen()).files, ['mine.txt'])
      git('init', '-q', '--bare', join(dir, '.git/remote'))
      git('push', '-q', join(dir, '.git/remote'), 'HEAD:main')
      assert.deepStrictEqual((yield* seen()).files, ['mine.txt'])
    }),
  )
  live(
    'nobody can tell without the first snapshot, or when it is of another folder',
    Effect.gen(function* () {
      const { dir, git, see, write } = yield* reviewed
      write('new.txt', 'newer\n')
      assert.strictEqual((yield* see({ _tag: 'Message', id: between }))._tag, 'Unsure')
      assert.strictEqual((yield* see({ _tag: 'Snapshot', commit: 'a'.repeat(40) }))._tag, 'Unsure')
      assert.strictEqual((yield* see({ _tag: 'Snapshot', commit: git('rev-parse', 'HEAD') }))._tag, 'Unsure')
      const other = join(dir, '.git/other')
      git('worktree', 'add', '-q', other, 'main')
      assert.strictEqual((yield* seeSince(other, review, atFirst))._tag, 'Unsure')
      assert.strictEqual((yield* seeSince(tmpdir(), review, atFirst))._tag, 'Unsure')
    }),
  )
  live(
    'keeps the two snapshots that a request names, and no others, until the chat is deleted',
    Effect.gen(function* () {
      const { dir, git, seen, write } = yield* reviewed
      const kept = () => git('for-each-ref', '--format=%(objectname)', 'refs/hearthside/').split('\n').filter(Boolean)
      const [first] = kept()
      write('new.txt', 'second\n')
      const one = yield* seen()
      // Never sent.
      write('new.txt', 'third\n')
      const two = yield* seen()
      assert.sameMembers(kept(), [first ?? '', two.to])
      write('new.txt', 'fourth\n')
      const three = yield* seen({ _tag: 'Snapshot', commit: two.to })
      assert.sameMembers(kept(), [first ?? '', two.to, three.to])
      assert.notInclude(kept(), one.to)
      yield* forgetCheckpoints(dir, [review])
      assert.deepStrictEqual(kept(), [])
    }),
  )
})
