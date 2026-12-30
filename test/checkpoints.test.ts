import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import {
  copyCheckpoints,
  findCheckpoint,
  forgetCheckpoints,
  goneSince,
  indexSince,
  isStill,
  previewRestore,
  restoreCheckpoint,
  saveCheckpoint,
  seeFiles,
} from '../src/backend/git/checkpoints.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, type PathChange, ThreadId } from '../src/shared/domain.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
const thread = ThreadId.make('t1')
const [first, second, undo] = ['item-1', 'weird id/..~^:', 'undo-1'].map((id) => ItemId.make(id)) as [
  ItemId,
  ItemId,
  ItemId,
]

/** After a look at what it would change. */
const putBack = Effect.fnUntraced(function* (
  cwd: string,
  thread: ThreadId,
  message: ItemId,
  undo: ItemId,
  onChanged?: (changes: ReadonlyArray<PathChange>) => Effect.Effect<void>,
) {
  const { changes } = yield* previewRestore(cwd, thread, message)
  return yield* restoreCheckpoint(cwd, thread, message, undo, changes, onChanged)
})

/** Tells what it said it would change. */
const restore = Effect.fnUntraced(function* (cwd: string, thread: ThreadId, message: ItemId, undo: ItemId) {
  let told: ReadonlyArray<PathChange> = []
  yield* putBack(cwd, thread, message, undo, (changes) =>
    Effect.sync(() => {
      told = changes
    }),
  )
  return told
})

/** What a restore would change, without what it leaves as it is. */
const changesBack = (...at: Parameters<typeof previewRestore>) =>
  Effect.map(previewRestore(...at), ({ changes }) => changes)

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
  it.effect('know which files are gone: neither moved, nor ignored by now, nor there with another folder', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      write('src/moved.ts', 'one\ntwo\nthree\n')
      write('src/new.ts', 'new\n')
      write('src/ignored.ts', 'ignored\n')
      assert.deepStrictEqual(yield* goneSince(dir, thread, first), [])
      yield* saveCheckpoint(dir, thread, first)
      assert.deepStrictEqual(yield* goneSince(dir, thread, first), [])
      git('mv', 'gone.txt', 'src/gone.txt')
      write('src/gone.txt', 'something else\n')
      rmSync(join(dir, 'src/moved.ts'))
      write('src/elsewhere.ts', 'one\ntwo\nthree\n')
      write('.gitignore', 'secret\nignored.ts\n')
      rmSync(join(dir, 'src/new.ts'))
      rmSync(join(dir, 'src/deep/a.txt'))
      git('add', '.')
      git('commit', '-qm', 'Agent')
      assert.deepStrictEqual(yield* goneSince(join(dir, 'src'), thread, first), ['src/deep/a.txt', 'src/new.ts'])
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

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

      const preview = yield* changesBack(dir, thread, first)
      assert.deepStrictEqual(
        preview.map(({ kind, path }) => `${kind} ${path}`),
        ['add gone.txt', 'update kept.txt', 'delete new/file.txt', 'delete src/deep', 'add src/deep/a.txt'],
      )
      assert.strictEqual(git('status', '--porcelain'), status)

      assert.deepStrictEqual(yield* restore(dir, thread, first, undo), preview)
      assert.strictEqual(read('kept.txt'), 'mine, not committed\n')
      assert.strictEqual(read('gone.txt'), 'old\n')
      assert.strictEqual(read('src/deep/a.txt'), 'a\n')
      assert.strictEqual(read('staged ü.txt'), 'staged\n')
      assert.isNull(read('new/file.txt'))
      assert.strictEqual(read('secret'), 'after')
      assert.strictEqual(git('rev-parse', 'HEAD'), head)

      yield* restore(dir, thread, undo, second)
      assert.strictEqual(read('kept.txt'), 'agent\n')
      assert.strictEqual(read('src/deep'), 'now a file\n')
      assert.strictEqual(read('new/file.txt'), 'new\n')
      assert.isNull(read('gone.txt'))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('take the emptied folders along that came since, and no others', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      mkdirSync(join(dir, 'empty before'))
      mkdirSync(join(dir, 'src/app'))
      yield* saveCheckpoint(dir, thread, first)
      const made = ['new/a/deep/x', 'new/b/y', 'empty before/deep/x', 'with secret/x']
      for (const path of made) write(path, 'new\n')
      write('with secret/secret', 'mine\n')
      yield* restore(dir, thread, first, undo)
      assert.isFalse(existsSync(join(dir, 'new')))
      assert.deepStrictEqual(readdirSync(join(dir, 'empty before')), [])
      assert.deepStrictEqual(readdirSync(join(dir, 'with secret')), ['secret'])
      yield* restore(dir, thread, undo, second)
      for (const path of made) assert.strictEqual(read(path), 'new\n')

      // The chat's own folder, made again since.
      rmSync(join(dir, 'src/app'), { recursive: true })
      write('src/app/deep/x', 'new\n')
      yield* restore(join(dir, 'src/app'), thread, first, undo)
      assert.deepStrictEqual(readdirSync(join(dir, 'src/app')), [])

      // One from before it was noted when it was made.
      const ref = git('for-each-ref', '--format=%(refname)', 'refs/hearthside').split('\n')[0] ?? ''
      const about = JSON.stringify({ root: dir, leftOut: [], ignored: [] })
      git('update-ref', ref, git('commit-tree', `${ref}^{tree}`, '-m', about).trim())
      write('new/x', 'new\n')
      yield* restore(dir, thread, first, undo)
      assert.deepStrictEqual(readdirSync(join(dir, 'new')), [])
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  // Root may read everything.
  it.effect.skipIf(process.getuid?.() === 0)('leave new files alone that can’t be read', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* repo
      write('kept.txt', 'mine\n')
      write('private/key', 'k')
      chmodSync(join(dir, 'private/key'), 0)
      symlinkSync('nowhere', join(dir, 'dangling'))
      yield* saveCheckpoint(dir, thread, first)
      write('kept.txt', 'agent\n')
      rmSync(join(dir, 'dangling'))
      assert.deepStrictEqual(
        (yield* restore(dir, thread, first, undo)).map(({ kind, path }) => `${kind} ${path}`),
        ['add dangling', 'update kept.txt'],
      )
      assert.strictEqual(read('kept.txt'), 'mine\n')
      assert.strictEqual(lstatSync(join(dir, 'private/key')).mode & 0o777, 0)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave big new files alone, and forget a thread without the others', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      const other = ThreadId.make('t2')
      for (const path of ['dump.sql', 'other.sql']) write(path, 'x'.repeat(11 * 1024 * 1024))
      yield* saveCheckpoint(dir, thread, second)
      yield* saveCheckpoint(dir, other, first)
      write('dump.sql', 'small now')
      write('kept.txt', 'two\n')
      yield* restore(dir, thread, second, undo)
      assert.strictEqual(read('dump.sql'), 'small now')
      assert.strictEqual(read('kept.txt'), 'one\n')

      yield* forgetCheckpoints(dir, [thread])
      assert.strictEqual(git('for-each-ref', 'refs/hearthside').trim().split('\n').length, 1)
      const error = yield* Effect.flip(restore(dir, thread, second, undo))
      assert.match(error.message, /not kept/)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave out the largest new files once all are over 100 MB together, and never touch those', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      const MB = 1024 * 1024
      const grow = (path: string, size: number) => {
        write(path, '')
        // Nothing but zeros, which takes no room.
        truncateSync(join(dir, path), size)
      }
      const inCopy = (message: ItemId) => {
        const ref = `refs/hearthside/${thread}/${Buffer.from(message).toString('hex')}`
        return git('ls-tree', '-r', '--name-only', ref).split('\n').filter(Boolean)
      }
      write('note.txt', 'mine')
      write('out/a.bin', 'small')
      assert.deepStrictEqual(yield* saveCheckpoint(dir, thread, first), [])
      for (const name of ['c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']) grow(`out/${name}.bin`, 9 * MB)
      grow('out/a.bin', 10 * MB)
      grow('out/b.bin', 10 * MB)
      grow('out/too big.bin', 11 * MB)
      write('kept.txt', 'mine\n')
      // 101 MB and a bit without the one that is too big by itself.
      assert.deepStrictEqual(yield* saveCheckpoint(dir, thread, second), ['out/a.bin'])
      assert.notInclude(inCopy(second), 'out/a.bin')
      assert.includeMembers(inCopy(second), ['kept.txt', 'note.txt', 'out/b.bin', 'out/k.bin'])

      write('kept.txt', 'agent\n')
      write('note.txt', 'agent')
      const changes = yield* restore(dir, thread, second, undo)
      assert.deepStrictEqual(changes, [
        { path: 'kept.txt', kind: 'update' },
        { path: 'note.txt', kind: 'update' },
      ])
      assert.deepStrictEqual([read('kept.txt'), read('note.txt')], ['mine\n', 'mine'])

      // The first copy has it as it was.
      yield* restore(dir, thread, first, undo)
      assert.strictEqual(read('out/a.bin'), 'small')
      assert.isNull(read('out/b.bin'))

      // Nor is it deleted when it could be kept by now.
      yield* restore(dir, thread, second, undo)
      assert.strictEqual(read('out/a.bin'), 'small')
      assert.strictEqual(read('out/b.bin')?.length, 10 * MB)
      assert.isNull(yield* seeFiles(dir))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('never delete a file they left out when git calls its folder something else', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      // As on a Mac, whose disk doesn't tell `d` from `D`.
      git('config', 'core.ignorecase', 'true')
      write('d/x', 'x')
      git('add', '.')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'd')
      renameSync(join(dir, 'd'), join(dir, 'between'))
      renameSync(join(dir, 'between'), join(dir, 'D'))
      write('D/big', '')
      truncateSync(join(dir, 'D/big'), 11 * 1024 * 1024)
      yield* saveCheckpoint(dir, thread, first)
      write('D/big', 'small')
      git('add', 'D/big')
      yield* restore(dir, thread, first, undo)
      assert.strictEqual(read('D/big'), 'small')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('put back a new file that was kept with the message, however much an agent added since', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* repo
      const grow = (path: string, size: number) => {
        write(path, '')
        truncateSync(join(dir, path), size * 1024 * 1024)
      }
      write('notes.db', 'mine')
      yield* saveCheckpoint(dir, thread, first)
      grow('notes.db', 9)
      for (let index = 0; index < 13; index++) grow(`out/${index}`, 8)
      const preview = yield* changesBack(dir, thread, first)
      assert.deepInclude(preview, { path: 'notes.db', kind: 'update' })
      // The largest of the others stay, as there is no copy of them.
      assert.lengthOf(preview, 13)
      assert.deepStrictEqual(yield* restore(dir, thread, first, undo), preview)
      assert.strictEqual(read('notes.db'), 'mine')
      yield* restore(dir, thread, undo, second)
      assert.strictEqual(read('notes.db')?.length, 9 * 1024 * 1024)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave out more new files than fit on a command line, without git looking for each of them in all', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* repo
      const exec = yield* Exec
      const patterns: Array<string> = []
      const run: typeof exec.run = (command, args, options) => {
        if (args.includes('add')) patterns.push(...(options.input ?? '').split('\0').filter(Boolean))
        return exec.run(command, args, options)
      }
      const folder = `${'long '.repeat(40)}/${'name '.repeat(40)}`
      const names = Array.from({ length: 4000 }, (_, index) => `${folder}/${index}`)
      for (const name of names) {
        write(name, '')
        truncateSync(join(dir, name), 11 * 1024 * 1024)
      }
      yield* saveCheckpoint(dir, thread, first)
      write('kept.txt', 'two\n')
      write('new.txt', 'new\n')
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* changesBack(dir, thread, first), [
          { path: 'kept.txt', kind: 'update' },
          { path: 'new.txt', kind: 'delete' },
        ])
        const kept = yield* findCheckpoint(dir, thread, first)
        assert.isNotNull(kept)
        const { GIT_INDEX_FILE } = yield* indexSince(kept)
        const index = execFileSync('git', ['ls-files'], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, GIT_INDEX_FILE },
        })
        assert.deepStrictEqual(index.trim().split('\n'), [
          '.gitignore',
          'gone.txt',
          'kept.txt',
          'new.txt',
          'src/deep/a.txt',
        ])
      }).pipe(Effect.provideService(Exec, Exec.of({ run })))
      assert.isBelow(patterns.length, 5)
      assert.isFalse(yield* isStill({ root: dir, commit: 'HEAD' }))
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
      yield* restore(dir, thread, second, undo)
      assert.strictEqual(read('kept.txt'), 'two\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave alone what they could not bring back: files that grew big or came ignored', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('data.db', 'small')
      write('.env', 'old')
      write('out', 'a file')
      write('Case.txt', 'case')
      yield* saveCheckpoint(dir, thread, first)
      const big = 'x'.repeat(11 * 1024 * 1024)
      write('data.db', big)
      write('.env', 'keys')
      write('.git/info/exclude', '.env\nout/built\n')
      rmSync(join(dir, 'out'))
      write('out/built', 'built')
      write('out/new', 'new')
      renameSync(join(dir, 'Case.txt'), join(dir, 'case.txt'))
      write('kept.txt', 'two\n')

      const preview = yield* changesBack(dir, thread, first)
      assert.sameMembers(
        preview.filter(({ path }) => !/case/i.test(path)).map(({ kind, path }) => `${kind} ${path}`),
        ['update .env', 'update kept.txt', 'delete out/new'],
      )
      assert.deepStrictEqual(yield* putBack(dir, thread, first, undo), preview)
      assert.deepStrictEqual([read('.env'), read('out/built'), read('Case.txt')], ['old', 'built', 'case'])
      assert.strictEqual(read('data.db')?.length, big.length)
      yield* putBack(dir, thread, undo, second)
      assert.deepStrictEqual([read('.env'), read('out/new'), read('kept.txt')], ['keys', 'new', 'two\n'])
      assert.strictEqual(git('ls-files', 'case.txt', 'Case.txt'), '')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('keep what git ignored at the time, whatever .gitignore says by now', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('.gitignore', '.env\n*.log\nnode_modules/\n')
      git('commit', '-qam', 'Ignore')
      write('.env', 'keys')
      write('node_modules/a/index.js', 'a')
      write('logs/old.log', 'old')
      yield* saveCheckpoint(dir, thread, first)
      write('.gitignore', 'dist/\n')
      write('logs/new.txt', 'agent')
      write('new.log', 'agent')

      const preview = yield* changesBack(dir, thread, first)
      assert.deepStrictEqual(
        preview.map(({ kind, path }) => `${kind} ${path}`),
        ['update .gitignore', 'delete logs/new.txt', 'delete new.log'],
      )
      assert.deepStrictEqual(yield* restore(dir, thread, first, undo), preview)
      const kept = () => [read('.env'), read('node_modules/a/index.js'), read('logs/old.log')]
      assert.deepStrictEqual(kept(), ['keys', 'a', 'old'])
      yield* restore(dir, thread, undo, second)
      assert.deepStrictEqual([...kept(), read('logs/new.txt')], ['keys', 'a', 'old', 'agent'])

      // One from before that was noted.
      const ref = git('for-each-ref', '--format=%(refname)', 'refs/hearthside/t1').split('\n')[0] ?? ''
      const about = JSON.stringify({ root: dir, leftOut: [] })
      git('update-ref', ref, git('commit-tree', `${ref}^{tree}`, '-m', about).trim())
      assert.isNotEmpty(yield* changesBack(dir, thread, first))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('say which new files stay, as there is no copy of them', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      const grow = (path: string) => {
        write(path, '')
        truncateSync(join(dir, path), 11 * 1024 * 1024)
      }
      write('.gitignore', 'ignored/\n')
      write('grown.csv', 'small')
      grow('before.mov')
      grow('Dir/before.mov')
      grow('ignored/before.mov')
      git('init', '-q', 'repo before')
      yield* saveCheckpoint(dir, thread, first)
      assert.deepStrictEqual(yield* previewRestore(dir, thread, first), { changes: [], stays: [] })

      grow('film.mov')
      assert.deepStrictEqual(yield* previewRestore(dir, thread, first), { changes: [], stays: ['film.mov'] })
      grow('grown.csv')
      git('init', '-q', 'repo since')
      renameSync(join(dir, 'Dir'), join(dir, 'dir'))
      write('.gitignore', '')
      write('kept.txt', 'two\n')
      const { changes, stays } = yield* previewRestore(dir, thread, first)
      assert.deepStrictEqual(
        changes.map(({ path }) => path),
        ['.gitignore', 'kept.txt'],
      )
      assert.sameMembers([...stays], ['film.mov', 'grown.csv', 'repo since/'])
      yield* restore(dir, thread, first, undo)
      for (const path of stays) assert.isTrue(existsSync(join(dir, path)))
      // They were there when that was kept.
      assert.deepStrictEqual((yield* previewRestore(dir, thread, undo)).stays, [])
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('change nothing when others changed than was shown', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      yield* saveCheckpoint(dir, thread, first)
      write('kept.txt', 'agent\n')
      const shown = yield* changesBack(dir, thread, first)
      const refused = Effect.gen(function* () {
        const { message } = yield* Effect.flip(restoreCheckpoint(dir, thread, first, undo, shown))
        assert.strictEqual(message, 'The files changed meanwhile. Look again.')
        assert.strictEqual(read('kept.txt'), 'agent\n')
        assert.lengthOf(git('for-each-ref', 'refs/hearthside').trim().split('\n'), 1)
      })
      write('gone.txt', 'mine\n')
      yield* refused
      assert.strictEqual(read('gone.txt'), 'mine\n')
      write('gone.txt', 'old\n')
      write('new.txt', 'mine\n')
      yield* refused
      assert.strictEqual(read('new.txt'), 'mine\n')
      rmSync(join(dir, 'new.txt'))
      assert.deepStrictEqual(yield* restoreCheckpoint(dir, thread, first, undo, shown), shown)
      assert.strictEqual(read('kept.txt'), 'one\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('put a folder back that a link to another one took the place of', () =>
    Effect.gen(function* () {
      const { dir, read } = yield* repo
      yield* saveCheckpoint(dir, thread, first)
      renameSync(join(dir, 'src'), join(dir, 'lib'))
      symlinkSync('lib', join(dir, 'src'))
      yield* putBack(dir, thread, first, undo)
      assert.isFalse(lstatSync(join(dir, 'src')).isSymbolicLink())
      assert.deepStrictEqual([read('src/deep/a.txt'), read('lib/deep/a.txt')], ['a\n', null])
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('can be undone when putting files back failed halfway', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* repo
      yield* saveCheckpoint(dir, thread, first)
      write('a new.txt', 'new\n')
      write('fixed/new.txt', 'new\n')
      const told: Array<string> = []
      const tell = (changes: ReadonlyArray<PathChange>) =>
        Effect.sync(() => void told.push(...changes.map(({ path }) => path)))
      chmodSync(join(dir, 'fixed'), 0o555)
      const error = yield* Effect.flip(putBack(dir, thread, first, undo, tell))
      chmodSync(join(dir, 'fixed'), 0o755)
      assert.include(error.message, 'fixed/new.txt')
      assert.deepStrictEqual(told, ['a new.txt', 'fixed/new.txt'])
      assert.isNull(read('a new.txt'))
      yield* putBack(dir, thread, undo, second)
      assert.strictEqual(read('a new.txt'), 'new\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave repos inside the repo out', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      git('init', '-q', 'empty repo')
      yield* saveCheckpoint(dir, thread, first)
      git('worktree', 'add', '-q', '.claude/worktrees/w')
      write('kept.txt', 'two\n')
      write('z.txt', 'new\n')
      const changes = yield* putBack(dir, thread, first, undo)
      assert.deepStrictEqual(
        changes.map(({ path }) => path),
        ['kept.txt', 'z.txt'],
      )
      assert.strictEqual(read('kept.txt'), 'one\n')
      assert.strictEqual(read('.claude/worktrees/w/kept.txt'), 'one\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('work in a sparse checkout, also outside of what it has', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('other/tracked.txt', 'far\n')
      git('add', '.')
      git('commit', '-qm', 'Other')
      git('sparse-checkout', 'set', 'src')
      write('other/new.txt', 'one\n')
      yield* saveCheckpoint(dir, thread, first)
      rmSync(join(dir, 'other'), { recursive: true })
      assert.deepStrictEqual(yield* putBack(dir, thread, first, undo), [{ path: 'other/new.txt', kind: 'add' }])
      assert.strictEqual(read('other/new.txt'), 'one\n')
      assert.isNull(read('other/tracked.txt'))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('never replace a file that has grown too big to be kept', () =>
    Effect.gen(function* () {
      const { dir, read, write } = yield* repo
      const big = 'x'.repeat(11 * 1024 * 1024)
      write('dump.csv', 'small')
      write('data', 'a file')
      yield* saveCheckpoint(dir, thread, first)
      write('dump.csv', big)
      rmSync(join(dir, 'data'))
      write('data/dump.csv', big)
      write('kept.txt', 'two\n')
      assert.deepStrictEqual(yield* changesBack(dir, thread, first), [{ path: 'kept.txt', kind: 'update' }])
      yield* restore(dir, thread, first, undo)
      assert.strictEqual(read('kept.txt'), 'one\n')
      assert.strictEqual(read('dump.csv')?.length, big.length)
      assert.strictEqual(read('data/dump.csv')?.length, big.length)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('leave other repos in the folder alone, with or without a commit', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('was/a.txt', 'before')
      yield* saveCheckpoint(dir, thread, first)
      write('kept.txt', 'two\n')
      // Git fails to add one without a commit in place of a file that it knows.
      rmSync(join(dir, 'gone.txt'))
      const repos = ['empty', 'gone.txt', 'nested', 'was']
      for (const name of repos) {
        write(`${name}/a.txt`, 'theirs')
        git('init', '-q', name)
      }
      git('-C', 'nested', 'commit', '-q', '--allow-empty', '-m', 'x')
      assert.deepStrictEqual(yield* changesBack(dir, thread, first), [{ path: 'kept.txt', kind: 'update' }])
      yield* restore(dir, thread, first, undo)
      for (const name of repos) assert.strictEqual(read(`${name}/a.txt`), 'theirs')
      assert.strictEqual(read('kept.txt'), 'one\n')

      // Nor what is left of one.
      rmSync(join(dir, 'nested/.git'), { recursive: true })
      yield* restore(dir, thread, undo, second)
      assert.strictEqual(read('nested/a.txt'), 'theirs')
      assert.strictEqual(read('kept.txt'), 'two\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('are only for the worktree they were made in', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      const worktree = join(dir, '../', `${basename(dir)}-feature`)
      git('worktree', 'add', '-q', worktree)
      yield* saveCheckpoint(worktree, thread, first)
      git('worktree', 'remove', worktree)
      write('mine.txt', 'not committed')
      assert.match((yield* Effect.flip(previewRestore(dir, thread, first))).message, /another folder/)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('come along with a copy of the chat, and each goes with its own', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      const [copy, other] = ['t2', 't10'].map((id) => ThreadId.make(id)) as [ThreadId, ThreadId]
      const refs = () => git('for-each-ref', '--format=%(refname)', 'refs/hearthside').split('\n').filter(Boolean)
      yield* copyCheckpoints(dir, thread, copy, [first])
      assert.deepStrictEqual(refs(), [])
      yield* saveCheckpoint(dir, other, first)
      yield* saveCheckpoint(dir, thread, second)
      write('kept.txt', 'two\n')
      yield* saveCheckpoint(dir, thread, first)
      write('kept.txt', 'three\n')
      yield* copyCheckpoints(join(dir, 'src'), thread, copy, [second, undo])
      assert.lengthOf(refs(), 4)
      assert.match((yield* Effect.flip(previewRestore(dir, copy, first))).message, /not kept/)
      yield* forgetCheckpoints(dir, [thread])
      assert.lengthOf(refs(), 2)
      yield* restore(dir, copy, second, undo)
      assert.strictEqual(read('kept.txt'), 'one\n')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('go for several chats at once, and say when the folder is away', () =>
    Effect.gen(function* () {
      const { dir, git } = yield* repo
      const [other, stays] = ['t10', 't2'].map((id) => ThreadId.make(id)) as [ThreadId, ThreadId]
      for (const id of [thread, other, stays]) yield* saveCheckpoint(dir, id, first)
      yield* Effect.flip(forgetCheckpoints(join(dir, 'away'), [thread]))
      yield* forgetCheckpoints(join(dir, 'src'), [thread, other, ThreadId.make('never')])
      const left = git('for-each-ref', '--format=%(refname)', 'refs/hearthside').trim()
      assert.match(left, /^refs\/hearthside\/t2\/\S+$/)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('from before they said which folder they are of still work', () =>
    Effect.gen(function* () {
      const { dir, git, read, write } = yield* repo
      write('dump.sql', 'big then')
      const commit = git('commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'dump.sql').trim()
      git('update-ref', `refs/hearthside/${thread}/${Buffer.from(first).toString('hex')}`, commit)
      write('kept.txt', 'two\n')
      yield* restore(dir, thread, first, undo)
      assert.strictEqual(read('kept.txt'), 'one\n')
      assert.strictEqual(read('dump.sql'), 'big then')
      // A chat can have gone to a worktree since.
      const worktree = join(dir, 'tree')
      git('worktree', 'add', '-q', worktree)
      assert.match((yield* Effect.flip(previewRestore(worktree, thread, first))).message, /another folder/)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect(
    'take few calls of git, in a subfolder and a worktree too, and only for undo look for what git ignores',
    () =>
      Effect.gen(function* () {
        const { dir, git, write } = yield* repo
        write('kept.txt', 'two\n')
        write('secret', 'x')
        const worktree = join(dir, 'tree')
        git('worktree', 'add', '-qb', 'other', worktree)
        const exec = yield* Exec
        const callsOf = Effect.fnUntraced(function* <A, E, R>(what: Effect.Effect<A, E, R>) {
          const calls: Array<ReadonlyArray<string>> = []
          yield* Effect.provideService(what, Exec, {
            run: (command, args, options) => {
              calls.push(args)
              return exec.run(command, args, options)
            },
          })
          return calls
        })
        for (const cwd of [dir, join(dir, 'src'), worktree, join(worktree, 'src')]) {
          assert.lengthOf(yield* callsOf(saveCheckpoint(cwd, thread, first)), 7, cwd)
          const ref = git('for-each-ref', '--format=%(objectname) %(parent)', 'refs/hearthside').trim()
          assert.strictEqual(ref.split(' ')[1], git('rev-parse', 'HEAD').trim())
          const { root, ignored } = JSON.parse(git('log', '-1', '--format=%B', ref.split(' ')[0] ?? ''))
          assert.strictEqual(root, cwd.startsWith(worktree) ? worktree : dir)
          assert.deepStrictEqual(ignored, cwd.startsWith(worktree) ? [] : ['secret'])
        }
        const seeing = yield* callsOf(Effect.scoped(seeFiles(dir)))
        assert.isFalse(seeing.some((args) => args.includes('--directory')))
      }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('do nothing outside git', () =>
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.sync(() => mkdtempSync(join(tmpdir(), 'plain-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
      )
      yield* saveCheckpoint(dir, thread, first)
      yield* forgetCheckpoints(dir, [thread])
      yield* copyCheckpoints(dir, thread, ThreadId.make('t2'), [first])
      const why = Effect.map(Effect.flip(previewRestore(dir, thread, first)), ({ message }) => message)
      assert.strictEqual(yield* why, 'Undo needs git, and this folder isn’t in a repo.')
      execFileSync('git', ['init', '-q'], { cwd: dir })
      assert.strictEqual(yield* why, 'Undo works from the repo’s first commit on.')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('say when nothing was kept for a message', () =>
    Effect.gen(function* () {
      const { dir } = yield* repo
      const { message } = yield* Effect.flip(previewRestore(join(dir, 'src'), thread, first))
      assert.strictEqual(message, 'The files of that moment were not kept, or are of another folder.')
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
})

describe('the files that a check saw', () => {
  it.effect('are the same until one differs, whatever is staged or committed', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      write('new.txt', 'new')
      const seen = yield* seeFiles(join(dir, 'src'))
      assert(seen)
      const status = git('status', '--porcelain')
      const same = isStill(seen)
      assert.isTrue(yield* seen.isUntouched)
      assert.isTrue(yield* same)
      write('secret', 'ignored')
      assert.isTrue(yield* same)
      for (const [path, before] of [
        ['kept.txt', 'one\n'],
        ['new.txt', 'new'],
      ] as const) {
        write(path, 'now')
        assert.isFalse(yield* same, path)
        rmSync(join(dir, path))
        assert.isFalse(yield* same, path)
        write(path, before)
        assert.isTrue(yield* same, path)
      }
      write('other.txt', '')
      assert.isFalse(yield* same)
      rmSync(join(dir, 'other.txt'))
      chmodSync(join(dir, 'kept.txt'), 0o755)
      assert.isFalse(yield* same)
      chmodSync(join(dir, 'kept.txt'), 0o644)
      assert.strictEqual(git('status', '--porcelain'), status)
      git('add', '.')
      git('commit', '-qm', 'Second')
      assert.isTrue(yield* same)
      git('init', '-q', 'inside')
      assert.isFalse(yield* same)
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('were touched when one was written meanwhile, also as it was', () =>
    Effect.gen(function* () {
      const { dir, write } = yield* repo
      const touchedBy = Effect.fnUntraced(function* (change: () => void) {
        const seen = yield* seeFiles(dir)
        assert(seen)
        assert.isTrue(yield* seen.isUntouched)
        change()
        return !(yield* seen.isUntouched)
      }, Effect.scoped)
      assert.isFalse(yield* touchedBy(() => write('secret', 'x')))
      assert.isTrue(yield* touchedBy(() => write('kept.txt', 'two\n')))
      assert.isTrue(
        yield* touchedBy(() => {
          write('kept.txt', 'three\n')
          write('kept.txt', 'two\n')
        }),
      )
      assert.isTrue(yield* touchedBy(() => write('new.txt', '')))
      assert.isTrue(yield* touchedBy(() => rmSync(join(dir, 'gone.txt'))))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('are not known where git can’t tell all of them', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      write('dump.sql', 'x'.repeat(10 * 1024 * 1024 + 1))
      assert.isNull(yield* seeFiles(dir))
      rmSync(join(dir, 'dump.sql'))
      git('init', '-q', 'inside')
      assert.isNull(yield* seeFiles(dir))
      assert.isNull(yield* seeFiles(dirname(dir)))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  it.effect('are not known while git is told not to look at one', () =>
    Effect.gen(function* () {
      const { dir, git, write } = yield* repo
      const seen = yield* seeFiles(dir)
      assert(seen)
      for (const mark of ['skip-worktree', 'assume-unchanged']) {
        git('update-index', `--${mark}`, 'kept.txt')
        assert.isNull(yield* seeFiles(dir), mark)
        write('kept.txt', 'now')
        assert.isFalse(yield* isStill(seen), mark)
        write('kept.txt', 'one\n')
        git('update-index', `--no-${mark}`, 'kept.txt')
        assert.isTrue(yield* isStill(seen), mark)
      }
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
})
