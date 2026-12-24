import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { forgetCheckpoints, previewRestore, restoreCheckpoint, saveCheckpoint } from '../src/backend/git/checkpoints.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, ThreadId } from '../src/shared/domain.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
const thread = ThreadId.make('t1')
const [first, second, undo] = ['item-1', 'weird id/..~^:', 'undo-1'].map((id) => ItemId.make(id)) as [
  ItemId,
  ItemId,
  ItemId,
]

const repo = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'checkpoints-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd: dir, encoding: 'utf8' })
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const read = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null)
  git('init', '-qb', 'main')
  write('.gitignore', 'secret\n')
  write('kept.txt', 'one\n')
  write('gone.txt', 'old\n')
  write('src/deep/a.txt', 'a\n')
  git('add', '.')
  git('commit', '-qm', 'First')
  return { dir, git, write, read }
})

describe('checkpoints', () => {
  it.effect('put back files from before a message, and forward again, leaving branch, index and ignored files', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('kept.txt', 'mine, not committed\n')
      write('staged ü.txt', 'staged\n')
      git('add', 'staged ü.txt')
      write('secret', 'before')
      yield* saveCheckpoint(join(dir, 'src'), thread, first)

      // What an agent does in a turn, commits included.
      write('kept.txt', 'agent\n')
      write('new/file.txt', 'new\n')
      rmSync(join(dir, 'gone.txt'))
      rmSync(join(dir, 'src/deep'), { recursive: true })
      write('src/deep', 'now a file\n')
      write('secret', 'after')
      git('commit', '-qam', 'Agent')
      const [status, head] = [git('status', '--porcelain'), git('rev-parse', 'HEAD')]

      const preview = yield* previewRestore(dir, thread, first)
      assert.deepStrictEqual(
        preview.map(({ kind, path }) => `${kind} ${path}`),
        ['add gone.txt', 'update kept.txt', 'delete new/file.txt', 'delete src/deep', 'add src/deep/a.txt'],
      )
      assert.strictEqual(git('status', '--porcelain'), status)

      assert.deepStrictEqual(yield* restoreCheckpoint(dir, thread, first, undo), preview)
      assert.strictEqual(read('kept.txt'), 'mine, not committed\n')
      assert.strictEqual(read('gone.txt'), 'old\n')
      assert.strictEqual(read('src/deep/a.txt'), 'a\n')
      assert.strictEqual(read('staged ü.txt'), 'staged\n')
      assert.isNull(read('new/file.txt'))
      assert.strictEqual(read('secret'), 'after')
      assert.strictEqual(git('rev-parse', 'HEAD'), head)

      yield* restoreCheckpoint(dir, thread, undo, second)
      assert.strictEqual(read('kept.txt'), 'agent\n')
      assert.strictEqual(read('src/deep'), 'now a file\n')
      assert.strictEqual(read('new/file.txt'), 'new\n')
      assert.isNull(read('gone.txt'))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave big new files alone, and forget a thread without the others', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      const other = ThreadId.make('t2')
      write('dump.sql', 'x'.repeat(11 * 1024 * 1024))
      yield* saveCheckpoint(dir, thread, second)
      yield* saveCheckpoint(dir, other, first)
      write('dump.sql', 'small now')
      write('kept.txt', 'two\n')
      yield* restoreCheckpoint(dir, thread, second, undo)
      assert.strictEqual(read('dump.sql'), 'small now')
      assert.strictEqual(read('kept.txt'), 'one\n')

      yield* forgetCheckpoints(dir, thread)
      assert.strictEqual(git('for-each-ref', 'refs/hearthside').trim().split('\n').length, 1)
      const error = yield* Effect.flip(restoreCheckpoint(dir, thread, second, undo))
      assert.match(error.message, /not kept/)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('see an edit that git’s index can’t tell from the file before it', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      git('config', 'core.trustctime', 'false')
      const at = new Date('2026-01-01')
      const set = (path: string) => utimesSync(join(dir, path), at, at)
      set('kept.txt')
      git('add', 'kept.txt')
      // The same size and time, but the index is no newer, which makes git look inside.
      write('kept.txt', 'two\n')
      set('kept.txt')
      set('.git/index')
      yield* saveCheckpoint(dir, thread, second)
      write('kept.txt', 'three\n')
      yield* restoreCheckpoint(dir, thread, second, undo)
      assert.strictEqual(read('kept.txt'), 'two\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('do nothing outside git', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'plain-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* saveCheckpoint(dir, thread, first)
      yield* forgetCheckpoints(dir, thread)
      assert.strictEqual((yield* Effect.flip(previewRestore(dir, thread, first)))._tag, 'Rejected')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
})
