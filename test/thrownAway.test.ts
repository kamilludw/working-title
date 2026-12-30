import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { previewRestore, restoreCheckpoint } from '../src/backend/git/checkpoints.ts'
import { keepLost, lostSince, mayThrowAway, seeUncommitted } from '../src/backend/git/thrownAway.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ItemId, ThreadId } from '../src/shared/domain.ts'

const layer = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(process.env as Env))))
const thread = ThreadId.make('t1')
const [line, undo] = [ItemId.make('line'), ItemId.make('undo')]

/** A repo with two files that are committed, one of which has changes, and a new one. */
const repo = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'thrown-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const write = (path: string, text: string) => writeFileSync(join(dir, path), text)
  const read = (path: string) => (existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : null)
  const sh = (command: string) => {
    try {
      execFileSync('/bin/sh', ['-c', command], { cwd: dir, stdio: 'ignore' })
    } catch {
      // Some are to fail.
    }
  }
  sh('git init -qb main; git config user.name t; git config user.email t@e')
  for (const folder of ['docs', 'src']) mkdirSync(join(dir, folder))
  write('docs/report.md', 'old')
  write('src/cart.ts', 'old')
  sh('git add -A; git commit -qm x; git branch other')
  write('docs/report.md', 'mine')
  write('new.txt', 'new')
  /** What a command line threw away. */
  const lost = Effect.fnUntraced(function* (command: string) {
    const seen = yield* seeUncommitted(dir)
    sh(command)
    return seen && { seen, paths: yield* lostSince(seen) }
  })
  return { dir, write, read, sh, lost }
})

describe('what a git command threw away', () => {
  it('is only looked for after the commands that can', () => {
    for (const command of [
      'git restore docs/',
      'git -C sub reset --hard && pnpm test',
      'cd a; git checkout -- .',
      'git clean -fd',
      'git switch -f main',
      'git cherry-pick --no-commit x; git restore .',
    ])
      assert.isTrue(mayThrowAway(command), command)
    for (const command of [
      'git status',
      'npm run clean',
      'git add -A && git commit -m x && git checkout main',
      'git stash; git checkout main',
      'legit restore',
    ])
      assert.isFalse(mayThrowAway(command), command)
  })

  it.live('is named, comes back without the rest, and goes again', () =>
    Effect.gen(function* () {
      const { dir, lost, read, write } = yield* repo
      const found = yield* lost('git restore docs/')
      assert.deepStrictEqual(found?.paths, ['docs/report.md'])
      if (!found) return
      yield* keepLost(found.seen, thread, line, found.paths)
      write('docs/report.md', 'later')
      write('src/cart.ts', 'edited afterwards')
      rmSync(join(dir, 'new.txt'))
      const { changes, stays } = yield* previewRestore(dir, thread, line)
      assert.deepStrictEqual([changes, stays], [[{ path: 'docs/report.md', kind: 'update' }], []])
      yield* restoreCheckpoint(dir, thread, line, undo, changes)
      assert.deepStrictEqual(
        [read('docs/report.md'), read('src/cart.ts'), read('new.txt')],
        ['mine', 'edited afterwards', null],
      )
      // Undoing that is about the same files only.
      write('src/cart.ts', 'edited again')
      const back = yield* previewRestore(dir, thread, undo)
      assert.deepStrictEqual(back.changes, [{ path: 'docs/report.md', kind: 'update' }])
      yield* restoreCheckpoint(dir, thread, undo, ItemId.make('again'), back.changes)
      assert.deepStrictEqual([read('docs/report.md'), read('src/cart.ts')], ['later', 'edited again'])
    }).pipe(Effect.provide(layer), Effect.scoped),
  )

  const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
    ['git reset --hard && false', ['docs/report.md']],
    ['git clean -fd', ['new.txt']],
    ['git reset -q --hard; git clean -fdq', ['docs/report.md', 'new.txt']],
    ['git checkout -qf other', ['docs/report.md']],
    ['git checkout -q other', []],
    ['git reset -q', []],
    ['git add -A; git restore --staged .', []],
    ['rm src/cart.ts; git restore src/', []],
    // Git ignores the new file from here on, but it is still there.
    ["printf 'new.txt' > .gitignore; git checkout -q other", []],
  ]
  for (const [command, paths] of cases)
    it.live(`after ${command}: ${paths.join(', ') || 'nothing'}`, () =>
      Effect.gen(function* () {
        assert.deepStrictEqual((yield* (yield* repo).lost(command))?.paths, paths)
      }).pipe(Effect.provide(layer), Effect.scoped),
    )

  it.live('is nothing without anything that isn’t committed, or outside git', () =>
    Effect.gen(function* () {
      const { dir, lost, sh } = yield* repo
      sh('git add -A; git commit -qm y; rm src/cart.ts')
      assert.isNull(yield* lost('git restore .'))
      rmSync(join(dir, '.git'), { recursive: true })
      assert.isNull(yield* seeUncommitted(dir))
    }).pipe(Effect.provide(layer), Effect.scoped),
  )
})
