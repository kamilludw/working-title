import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Queue, Stream } from 'effect'
import { following, Watcher } from '../src/backend/files/Watcher.ts'
import { isNoise, Watch } from '../src/backend/Watch.ts'
import { soon } from './soon.ts'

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

/** Every way to watch a folder, begun and ended. `folder` has a folder `in` with a link to `folder`. */
const openAndLeave = (folder: string) =>
  Effect.gen(function* () {
    yield* Stream.runHead((yield* Watch).changes(folder))
    yield* (yield* Watcher).changes(folder)
    yield* (yield* following(join(folder, 'in'), 'link')).look
    // Of its own, so that it ends at once.
  }).pipe(Effect.scoped, Effect.provide([Watch.layer, Watcher.layer]))
const linkedFolder = Effect.tap(temporaryFolder, (folder) =>
  Effect.sync(() => {
    mkdirSync(join(folder, 'in'))
    symlinkSync(folder, join(folder, 'in', 'link'))
  }),
)

describe('Watch', () => {
  it('knows what is noise', () => {
    const own = ['.git/refs/hearthside', '.git/refs/hearthside/chat/message']
    const paths = ['a/node_modules/b.js', '.git/objects/ab/cd', '.git/index.lock', '.git/worktrees/x/HEAD', '.DS_Store']
    assert.deepStrictEqual([...paths, ...own].filter(isNoise), [...paths, ...own])
    const refs = ['.git/refs', '.git/refs/heads/main', '.git/refs/heads/hearthside', '.git/refs/stash']
    const others = ['src/a.ts', '.git/index', '.git/HEAD', 'yarn.lock', 'objects/a', 'refs/hearthside/a']
    assert.deepStrictEqual([...refs, ...others].filter(isNoise), [])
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

  it.live('stays quiet about the undo points of the app, but hears of a branch', () =>
    Effect.gen(function* () {
      const folder = yield* temporaryFolder
      git(folder, 'init', '-qb', 'main')
      git(folder, 'commit', '-q', '--allow-empty', '-m', 'First')
      const heard = yield* listen(folder)
      for (const message of ['one', 'two']) git(folder, 'update-ref', `refs/hearthside/chat/${message}`, 'HEAD')
      yield* pause(1_000)
      assert.strictEqual(yield* Queue.size(heard), 0)
      git(folder, 'update-ref', 'refs/heads/other', 'HEAD')
      yield* Queue.take(heard).pipe(soon)
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )

  it.live('stays quiet about a folder that is not there', () =>
    Effect.gen(function* () {
      const heard = yield* listen(join(yield* temporaryFolder, 'gone'))
      assert.strictEqual(yield* Queue.size(heard), 0)
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )

  it.live('misses nothing when another folder is opened or left right after it', () =>
    Effect.gen(function* () {
      const [folder, other] = [yield* temporaryFolder, yield* linkedFolder]
      const heard = yield* listen(folder)
      for (let round = 0; round < 20; round++) {
        writeFileSync(join(folder, `${round}`), '')
        yield* openAndLeave(other)
        yield* Queue.take(heard).pipe(soon)
        yield* pause(200)
        yield* Queue.clear(heard)
      }
    }).pipe(Effect.scoped, Effect.provide(Watch.layer)),
  )
})

describe('Watcher', () => {
  it.live('names every file while other folders are opened and left', () =>
    Effect.gen(function* () {
      const [folder, other] = [yield* temporaryFolder, yield* linkedFolder]
      const named = new Set<string>()
      yield* (yield* (yield* Watcher).changes(folder)).pipe(
        Stream.runForEach((paths) => Effect.sync(() => paths.forEach((path) => named.add(path)))),
        Effect.forkScoped,
      )
      yield* pause(600)
      const written: Array<string> = []
      const writing = yield* Effect.forkScoped(
        Effect.forever(
          Effect.suspend(() => {
            const name = `${written.length}`
            writeFileSync(join(folder, name), '')
            written.push(name)
            return pause(3)
          }),
        ),
      )
      for (let round = 0; round < 10; round++) {
        yield* pause(100)
        yield* openAndLeave(other)
      }
      yield* Fiber.interrupt(writing)
      const missed = () => written.filter((name) => !named.has(name))
      yield* pause(50).pipe(Effect.repeat({ until: () => missed().length === 0 }), Effect.timeoutOption('5 seconds'))
      assert.isAbove(written.length, 20)
      assert.deepStrictEqual(missed(), [])
    }).pipe(Effect.scoped, Effect.provide(Watcher.layer)),
  )
})
