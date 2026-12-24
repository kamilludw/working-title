import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Queue, Stream } from 'effect'
import { isNoise, Watch } from '../src/backend/Watch.ts'

const temporaryFolder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'watch-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd })
const pause = (ms: number) => Effect.promise(() => new Promise((resolve) => setTimeout(resolve, ms)))
/** What a subscriber hears, from when it is listening. */
const listen = Effect.fnUntraced(function* (folder: string) {
  const heard = yield* Queue.unbounded<void>()
  yield* (yield* Watch).changes(folder).pipe(
    Stream.runForEach(() => Queue.offer(heard, undefined)),
    Effect.forkScoped,
  )
  yield* Queue.take(heard)
  // Whatever the system still has to say about making the folder.
  yield* pause(1_000)
  yield* Queue.clear(heard)
  return heard
})

describe('Watch', () => {
  it('knows what is noise', () => {
    const paths = ['a/node_modules/b.js', '.git/objects/ab/cd', '.git/index.lock', '.git/worktrees/x/HEAD', '.DS_Store']
    assert.deepStrictEqual(paths.filter(isNoise), paths)
    assert.deepStrictEqual(['src/a.ts', '.git/index', '.git/HEAD', 'yarn.lock', 'objects/a'].filter(isNoise), [])
  })

  it.live('tells every subscriber once about a burst, and nothing about noise', () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      mkdirSync(join(folder, 'node_modules'))
      const [one, two] = [yield* listen(folder), yield* listen(folder)]
      writeFileSync(join(folder, 'node_modules', 'x.js'), '')
      yield* pause(600)
      assert.strictEqual(yield* Queue.size(one), 0)
      for (const name of ['a', 'b', 'c']) writeFileSync(join(folder, name), '')
      yield* Queue.take(one)
      yield* Queue.take(two)
      yield* pause(600)
      assert.strictEqual(yield* Queue.size(one), 0)
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )

  it.live('tells one subscriber while another is still busy with the last burst', () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      yield* (yield* Watch).changes(folder).pipe(
        Stream.runForEach(() => Effect.never),
        Effect.forkScoped,
      )
      const heard = yield* listen(folder)
      for (const name of ['a', 'b', 'c']) {
        writeFileSync(join(folder, name), '')
        yield* Queue.take(heard)
        yield* pause(300)
      }
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )

  it.live('hears a commit in a worktree, whose state is in the main repo', () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      const [main, tree] = [join(folder, 'main'), join(folder, 'tree')]
      mkdirSync(main)
      git(main, 'init', '-qb', 'main')
      git(main, 'commit', '-q', '--allow-empty', '-m', 'First')
      git(main, 'worktree', 'add', '-q', '-b', 'other', tree)
      const [inMain, inTree] = [yield* listen(main), yield* listen(tree)]
      git(tree, 'commit', '-q', '--allow-empty', '-m', 'Second')
      yield* Queue.take(inTree)
      assert.isAtMost(yield* Queue.size(inMain), 1)

      // What a push leaves behind is in the main repo too.
      yield* pause(1_000)
      yield* Queue.clear(inTree)
      git(tree, 'update-ref', 'refs/remotes/origin/other', 'HEAD')
      yield* Queue.take(inTree)

      // And so are the stashes of all of them.
      yield* pause(1_000)
      yield* Queue.clear(inTree)
      writeFileSync(join(main, 'new'), '')
      git(main, 'stash', 'push', '-qu')
      yield* Queue.take(inTree)
      writeFileSync(join(main, 'new'), '')
      git(main, 'stash', 'push', '-qu', '-m', 'Another')
      yield* pause(1_000)
      yield* Queue.clear(inTree)
      git(main, 'stash', 'drop', '-q', 'stash@{1}')
      yield* Queue.take(inTree)
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )

  it.live('stays quiet about a folder that is not there', () =>
    Effect.gen(function* () {
      const heard = yield* listen(join(yield* temporaryFolder, 'gone'))
      assert.strictEqual(yield* Queue.size(heard), 0)
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )
})
