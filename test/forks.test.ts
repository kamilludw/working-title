import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { previewRestore, restoreCheckpoint } from '../src/backend/git/checkpoints.ts'
import { findStart, keepStart, layStart, mergeFork } from '../src/backend/git/forks.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, type PathChange, ThreadId } from '../src/shared/domain.ts'
import { Rejected } from '../src/shared/rejected.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
const [main, fork] = [ThreadId.make('main'), ThreadId.make('fork')]
const undo = ItemId.make('merged')

/** A repo with work that isn't committed, and a fork's worktree with the same files. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'forks-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const [here, there] = [join(dir, 'main'), join(dir, 'fork')]
  mkdirSync(join(here, 'old'), { recursive: true })
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd, encoding: 'utf8' })
  git(here, 'init', '-qb', 'main')
  writeFileSync(join(here, '.gitignore'), '*.env\n')
  writeFileSync(join(here, 'a.txt'), '1\n2\n3\n4\n5\n6\n7\n8\n9\n')
  writeFileSync(join(here, 'old/moved.txt'), 'one\ntwo\nthree\nfour\n')
  writeFileSync(join(here, 'gone.txt'), 'gone\n')
  writeFileSync(join(here, 'deleted.txt'), '')
  git(here, 'add', '.')
  git(here, 'commit', '-qm', 'First')
  writeFileSync(join(here, 'staged.txt'), 'staged\n')
  git(here, 'add', 'staged.txt')
  writeFileSync(join(here, 'a.txt'), 'one\n2\n3\n4\n5\n6\n7\n8\n9\n')
  writeFileSync(join(here, 'new.txt'), 'new\n')
  rmSync(join(here, 'deleted.txt'))
  const status = git(here, 'status', '--porcelain')
  yield* keepStart(here, [fork])
  git(here, 'worktree', 'add', '-qb', 'try', there)
  const start = yield* findStart(there, fork)
  assert.isNotNull(start)
  if (start) yield* layStart(there, start)
  // The main chat keeps its own as they are.
  assert.strictEqual(git(here, 'status', '--porcelain'), status)
  const write = (path: string, text: string | Buffer) => writeFileSync(join(there, path), text)
  const read = (path: string) => readFileSync(join(here, path), 'utf8')
  let told: ReadonlyArray<PathChange> = []
  const merge = (onChanged: Effect.Effect<void, Rejected> = Effect.void) =>
    mergeFork({ id: fork, folder: there }, { id: main, folder: here, undo }, (changes) => {
      told = changes
      return onChanged
    })
  return { git, here, there, merge, read, status, told: () => told, write }
})

describe('forks', () => {
  it.live('begin with the files as they are, also new ones and without deleted ones', () =>
    Effect.gen(function* () {
      const { git, here, there } = yield* setup
      assert.deepStrictEqual(
        ['a.txt', 'new.txt', 'staged.txt'].map((path) => readFileSync(join(there, path), 'utf8')),
        ['a.txt', 'new.txt', 'staged.txt'].map((path) => readFileSync(join(here, path), 'utf8')),
      )
      assert.isFalse(existsSync(join(there, 'deleted.txt')))
      assert.strictEqual(git(there, 'rev-list', '--count', 'HEAD').trim(), '1')
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )

  it.live('bring back new, changed, moved, deleted and binary files, also from commits', () =>
    Effect.gen(function* () {
      const { git, here, merge, read, status, there, told, write } = yield* setup
      const image = Buffer.from([0, 1, 2, 255, 0])
      write('image.bin', image)
      git(there, 'add', '.')
      git(there, 'commit', '-qm', 'Work')
      write('a.txt', 'one\n2\n3\n4\n5\n6\n7\n8\nnine\n')
      write('new.txt', 'newer\n')
      write('added.txt', 'added\n')
      renameSync(join(there, 'old/moved.txt'), join(there, 'moved.txt'))
      rmSync(join(there, 'gone.txt'))
      // Meanwhile the main chat went on elsewhere, also in the file that moved.
      writeFileSync(join(here, 'mine.txt'), 'mine\n')
      writeFileSync(join(here, 'a.txt'), 'ONE\n2\n3\n4\n5\n6\n7\n8\n9\n')
      writeFileSync(join(here, 'old/moved.txt'), 'one\ntwo\nthree\n4\n')
      yield* merge()
      assert.deepStrictEqual(['a.txt', 'new.txt', 'added.txt', 'mine.txt', 'moved.txt', 'staged.txt'].map(read), [
        ...['ONE\n2\n3\n4\n5\n6\n7\n8\nnine\n', 'newer\n', 'added\n', 'mine\n', 'one\ntwo\nthree\n4\n', 'staged\n'],
      ])
      assert.deepStrictEqual(readFileSync(join(here, 'image.bin')), image)
      assert.deepStrictEqual([existsSync(join(here, 'gone.txt')), existsSync(join(here, 'old'))], [false, false])
      assert.deepStrictEqual(
        told().map(({ kind, path }) => `${kind} ${path}`),
        [
          ...['update a.txt', 'add added.txt', 'delete gone.txt', 'add image.bin', 'add moved.txt'],
          ...['update new.txt', 'delete old/moved.txt'],
        ],
      )
      // What is staged and committed stays.
      assert.include(git(here, 'status', '--porcelain'), 'A  staged.txt')
      assert.strictEqual(git(here, 'rev-list', '--count', 'HEAD').trim(), '1')

      const { changes } = yield* previewRestore(here, main, undo)
      yield* restoreCheckpoint(here, main, undo, ItemId.make('again'), changes)
      rmSync(join(here, 'mine.txt'))
      writeFileSync(join(here, 'old/moved.txt'), 'one\ntwo\nthree\nfour\n')
      assert.strictEqual(git(here, 'status', '--porcelain'), status)
      assert.strictEqual(read('a.txt'), 'ONE\n2\n3\n4\n5\n6\n7\n8\n9\n')
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )

  it.live('change nothing when both changed the same lines, or something is in the way', () =>
    Effect.gen(function* () {
      const { git, here, merge, read, there, write } = yield* setup
      const refused = Effect.map(Effect.flip(merge()), ({ message }) => message)
      write('added.txt', 'added\n')
      write('a.txt', 'fork\n2\n3\n4\n5\n6\n7\n8\n9\n')
      writeFileSync(join(here, 'a.txt'), 'main\n2\n3\n4\n5\n6\n7\n8\n9\n')
      const before = git(here, 'status', '--porcelain')
      assert.strictEqual(yield* refused, 'Both chats changed a.txt. Nothing was merged.')
      assert.strictEqual(git(here, 'status', '--porcelain'), before)
      write('a.txt', 'one\n2\n3\n4\n5\n6\n7\n8\n9\n')

      write('my.env', 'theirs\n')
      git(there, 'add', '-f', 'my.env')
      writeFileSync(join(here, 'my.env'), 'mine\n')
      assert.strictEqual(yield* refused, 'This would overwrite my.env. Move your own away first.')
      assert.deepStrictEqual([read('my.env'), existsSync(join(here, 'added.txt'))], ['mine\n', false])
      git(there, 'rm', '-qf', 'my.env')

      write('huge.bin', '')
      truncateSync(join(there, 'huge.bin'), 11 * 1024 * 1024)
      assert.include(yield* refused, 'Can’t merge huge.bin')
      rmSync(join(there, 'huge.bin'))

      git(here, 'update-index', '--skip-worktree', 'gone.txt')
      writeFileSync(join(here, 'gone.txt'), 'only here\n')
      write('gone.txt', 'fork\n')
      assert.strictEqual(yield* refused, 'This would overwrite gone.txt. Move your own away first.')
      assert.strictEqual(read('gone.txt'), 'only here\n')
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )

  it.live('take the files back when the rest of the merge fails', () =>
    Effect.gen(function* () {
      const { git, here, merge, read, status, there, write } = yield* setup
      mkdirSync(join(there, 'deep'))
      write('deep/added.txt', 'added\n')
      write('new.txt', 'newer\n')
      const failed = yield* Effect.flip(merge(Effect.fail(new Rejected({ message: 'No room.' }))))
      assert.strictEqual(failed.message, 'No room.')
      assert.strictEqual(git(here, 'status', '--porcelain'), status)
      assert.deepStrictEqual([read('new.txt'), existsSync(join(here, 'deep'))], ['new\n', false])
    }).pipe(Effect.scoped, Effect.provide(layer)),
  )
})
