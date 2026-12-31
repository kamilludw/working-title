import { execFile, execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Fiber, Layer, type Scope, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { readCommit } from '../src/backend/draft/material.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { parseDiff, readChanges, readCommitted } from '../src/backend/git/changes.ts'
import { ownIndex, saveCheckpoint } from '../src/backend/git/checkpoints.ts'
import { fileIn, makeDiffReader, makeVersionsReader, readDiff } from '../src/backend/git/diff.ts'
import { git } from '../src/backend/git/git.ts'
import { askedIn } from '../src/backend/git/handlers.ts'
import { slowGitHandlers } from '../src/backend/git/slowHandlers.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Threads } from '../src/backend/Threads.ts'
import { type Errand, type Item, ItemId, type Place, ProjectId, ThreadId } from '../src/shared/domain.ts'
import { GO_ON } from '../src/shared/limits.ts'
import { notInIt } from '../src/shared/pullRequest.ts'
import { type ChangedFile, Commit, type Comparison, type GitAction, type Repository } from '../src/shared/rpc/git.ts'
import { beginSlowCommit } from './slowAgent.ts'
import { textDiff } from './textDiff.ts'

const trashed: Array<string> = []
const Tools = Layer.mergeAll(
  Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env)))),
  Layer.succeed(Desktop, {
    trash: (path) => Effect.sync(() => void trashed.push(path)),
    reveal: () => Effect.void,
    open: () => Effect.void,
  }),
)

/** A repo with one commit on `main`, and what a test does to it. */
const setup = Effect.gen(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'git-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const root = join(folder, 'shop')
  mkdirSync(root)
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  const write = (path: string, content: string) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@e')
  write('a.txt', 'one\ntwo\n')
  write('long.txt', '1\n2\n3\n4\n5\n6\n7\n8\n')
  write('gone.txt', 'x\n')
  write('picture.bin', 'a\0b')
  git('add', '.')
  git('commit', '-qm', 'First')
  const read = Effect.fnUntraced(function* (
    scope: 'uncommitted' | 'branch' = 'uncommitted',
    base: string | null = null,
  ) {
    const changes = yield* readChanges(root, base, scope)
    assert(changes._tag === 'Repository')
    return changes as Repository
  })
  const run = (action: GitAction) =>
    Stream.runCollect(runAction(root, action)).pipe(
      Effect.map((it) => it.map((event) => (event._tag === 'Said' ? event.text : '')).join('')),
    )
  /** Why git refuses to. */
  const refusal = (action: GitAction) =>
    Effect.map(Effect.exit(run(action)), (exit) => {
      assert(Exit.isFailure(exit))
      return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
    })
  const diff = (comparison: Comparison, path: string, from: string | null = null) =>
    makeDiffReader(root, { comparison, path, from, submodule: false })
  return { folder, root, git, write, read, run, refusal, diff }
})
const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | Desktop | Scope.Scope>,
) => it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)))

const [STAGED, UNSTAGED] = [{ _tag: 'Staged' }, { _tag: 'Unstaged' }] as const
/** Whatever there is. */
const ALL = { paths: null, open: [] }
const short = ({ from, lines, path, status }: ChangedFile) =>
  `${status} ${from === null ? '' : `${from} → `}${path}${lines ? ` +${lines.added} -${lines.removed}` : ''}`
const listed = ({ groups }: Repository) =>
  Object.fromEntries(groups.map(({ comparison, files }) => [comparison._tag, files.map(short)]))
/** What git would have to read again, and the time by which it doubts a file. */
const copyOf = (root: string) =>
  Effect.gen(function* () {
    const env = yield* ownIndex(root)
    const stale = execFileSync('git', ['diff-files', '--name-only'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    })
    return { stale: stale.trim(), at: statSync(env.GIT_INDEX_FILE).mtimeMs }
  }).pipe(Effect.scoped)

describe('the order of a list', () => {
  test('has lockfiles and generated files last, also in a commit and since a message', ({ git, read, root, write }) =>
    Effect.gen(function* () {
      const thread = ThreadId.make('t')
      const message = ItemId.make('m')
      yield* saveCheckpoint(root, thread, message)
      for (const path of ['Cargo.lock', 'b.txt', 'dist/a.js', 'z.txt']) write(path, 'x\n')
      const wanted = ['b.txt', 'z.txt', 'Cargo.lock', 'dist/a.js']
      const names = ({ groups }: Pick<Repository, 'groups'>) => groups.map(({ files }) => files.map((it) => it.path))
      assert.deepStrictEqual(names(yield* read()), [wanted])
      const turn = yield* readChanges(root, null, { thread, messages: [[message]] })
      assert.deepStrictEqual(names(turn as Repository), [wanted])
      git('add', '.')
      git('commit', '-qm', 'More')
      const [commit, parent] = ['HEAD', 'HEAD^'].map((name) => Commit.make(git('rev-parse', name)))
      const group = yield* readCommitted(root, { _tag: 'InCommit', commit: commit as Commit, parent: parent ?? null })
      assert.deepStrictEqual(names({ groups: [group] }), [wanted])
    }))
})

describe('git', () => {
  it.live('is asked again when a file was written while it read it, but not for ever', () =>
    Effect.gen(function* () {
      const said =
        'error: short read while indexing a.ts\nerror: a.ts: failed to insert into database\nfatal: cannot hash a.ts'
      const after = (failures: number) => {
        let asked = 0
        const run = () => Effect.sync(() => ({ code: asked++ < failures ? 128 : 0, stdout: 'M a.ts', stderr: said }))
        return git(['diff'], { cwd: tmpdir() }).pipe(Effect.provideService(Exec, { run }))
      }
      assert.strictEqual(yield* after(2), 'M a.ts')
      assert.include((yield* Effect.flip(after(100))).message, 'short read')
    }),
  )
})

describe('the last turn', () => {
  it.effect('goes on while the agent mends what came of it, or only goes on', () =>
    Effect.gen(function* () {
      const message = (id: string, by?: typeof Errand.Type, text = 'x'): Item => ({
        id: ItemId.make(id),
        status: 'completed',
        content: { _tag: 'UserMessage', text, ...(by && { by }) },
      })
      const goOn = (id: string) => message(id, undefined, GO_ON.text)
      const later = [
        ...[message('4', 'pullRequest'), message('5', 'followUp'), message('6', 'check')],
        ...[goOn('8'), message('9', 'limit'), message('7')],
      ]
      const events = Stream.make(
        {
          _tag: 'Snapshot' as const,
          items: [message('1'), message('2'), message('3', 'check'), goOn('0')],
          approvals: [],
          printed: [],
        },
        ...later.map((item) => ({ _tag: 'ItemUpserted' as const, item })),
      )
      const began = yield* Stream.runCollect(askedIn({ watch: () => events }, ThreadId.make('t')))
      assert.deepStrictEqual(
        began.map((turns) => turns.map((ids) => ids.join('')).join(' ')),
        ['20 1', '5 20 1', '58 20 1', '589 20 1', '7 589 20 1'],
      )
    }),
  )
})

describe('a slow step', () => {
  const place: Place = { projectId: ProjectId.make('p'), threadId: null }
  const all = { _tag: 'Commit', message: 'Second', amend: null, all: ALL } as const
  /** With a hook that speaks, waits for the file `go-on`, and ends with `code`. */
  const slowly = Effect.fnUntraced(function* ({ git, root, write }: Effect.Success<typeof setup>, code: number) {
    writeFileSync(
      join(root, '.git/hooks/pre-commit'),
      `#!/bin/sh\necho checking\nwhile [ ! -e .git/go-on ]; do sleep 0.05; done\necho checked\nexit ${code}\n`,
    )
    chmodSync(join(root, '.git/hooks/pre-commit'), 0o755)
    write('a.txt', 'new\n')
    const handlers = yield* slowGitHandlers.pipe(
      Effect.provideService(Threads, { folderOf: () => Effect.succeed(root) } as unknown as Threads['Service']),
    )
    // The window begins it, and is gone once the hook has said something.
    yield* handlers.RunSlowly({ place, action: all }).pipe(Stream.take(1), Stream.runDrain)
    const heard = handlers.FollowRunning({ place }).pipe(
      Stream.runFold(
        () => '',
        (said, event) => said + (event._tag === 'Said' ? event.text : event._tag),
      ),
    )
    return {
      ...{ ...handlers, heard },
      running: handlers.ReadRunning({ place }),
      goOn: Effect.sync(() => write('.git/go-on', '')),
      last: () => git('log', '-1', '--format=%s'),
      status: () => git('status', '--porcelain'),
    }
  })
  const soon = (is: () => boolean) =>
    Effect.sync(is).pipe(
      Effect.tap((done) => (done ? Effect.void : Effect.sleep('50 millis'))),
      Effect.repeat({ until: (done) => done }),
    )

  test('goes on without the window, and is joined with what it said so far', (repo) =>
    Effect.gen(function* () {
      const { goOn, heard, last, running } = yield* slowly(repo, 0)
      assert.deepStrictEqual(yield* running, all)
      const joined = yield* Effect.forkChild(heard, { startImmediately: true })
      yield* goOn
      const said = yield* Fiber.join(joined)
      assert.match(said, /^checking\nchecked\n[\s\S]*Second/)
      assert.strictEqual(last(), 'Second')
      assert.isNull(yield* running)
    }))

  test('that failed with nobody there says so once', (repo) =>
    Effect.gen(function* () {
      const { goOn, heard, last, running, status } = yield* slowly(repo, 1)
      yield* goOn
      // Unstaged again, as the last thing it does.
      yield* soon(() => status() === 'M a.txt')
      const failure = yield* Effect.flip(heard)
      assert.include(failure.message, 'checked')
      assert.strictEqual(last(), 'First')
      assert.isNull(yield* running)
      assert.strictEqual(yield* heard, '')
    }))

  test('ends when it is stopped, and the next one gets its turn', (repo) =>
    Effect.gen(function* () {
      const { RunSlowly, StopRunning, goOn, last, running, status } = yield* slowly(repo, 0)
      yield* StopRunning({ place })
      assert.isNull(yield* running)
      assert.deepStrictEqual([last(), status()], ['First', 'M a.txt'])
      yield* goOn
      yield* Stream.runDrain(RunSlowly({ place, action: all }))
      assert.strictEqual(last(), 'Second')
    }))
})

describe('changes', () => {
  it('are read from git, whatever the names', () => {
    const output =
      ':100644 100644 a b R90\0:old\0a\tb\0:100644 000000 a 0 D\0-\0' + '1\t2\t\0:old\0a\tb\0' + '0\t3\t-\0'
    assert.deepStrictEqual(parseDiff(output).map(short), ['renamed :old → a\tb +1 -2', 'deleted - +0 -3'])
    assert.deepStrictEqual(parseDiff(''), [])
  })

  test('tell staged from unstaged, and every kind of file', ({ git, read, root, write }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(listed(yield* read()), {})
      write('a.txt', 'one\nTWO\n')
      git('add', 'a.txt')
      write('a.txt', 'one\nTWO\nthree\n')
      git('mv', 'long.txt', 'with space ü.txt')
      rmSync(join(root, 'gone.txt'))
      writeFileSync(join(root, 'picture.bin'), 'a\0c')
      write('new/deep/file.ts', 'a\nb')
      symlinkSync('a.txt', join(root, 'link'))
      const nested = join(root, 'nested')
      mkdirSync(nested)
      execFileSync('git', ['init', '-q'], { cwd: nested })
      const changes = yield* read()
      assert.deepStrictEqual(listed(changes), {
        Staged: ['modified a.txt +1 -1', 'renamed long.txt → with space ü.txt +0 -0'],
        Unstaged: [
          'modified a.txt +1 -0',
          'deleted gone.txt +0 -1',
          'untracked link',
          'untracked new/deep/file.ts +2 -0',
          'modified picture.bin',
        ],
      })
      assert.strictEqual(changes.branch, 'main')
      assert.strictEqual(changes.message, 'First')
      assert.strictEqual(((yield* readChanges(join(root, 'new'), null, 'uncommitted')) as Repository).prefix, 'new/')
    }))

  test('come with the message of the right commit, also when that was made meanwhile', ({ git, read, root }) =>
    Effect.gen(function* () {
      // Git runs this in the middle of `git status`.
      const hook = join(root, '.git/meanwhile')
      const commit = 'git update-ref HEAD $(git commit-tree -p HEAD -m Second "HEAD^{tree}")'
      writeFileSync(hook, `#!/bin/sh\nsleep 0.3\n${commit}\nexit 1\n`)
      chmodSync(hook, 0o755)
      git('config', 'core.fsmonitor', hook)
      const { commit: seen, message } = yield* read()
      git('config', 'core.fsmonitor', 'false')
      assert.strictEqual(message, git('log', '-1', '--format=%B', seen ?? '').trim())
      assert.strictEqual(message, 'Second')
    }))

  test('are never those from before and after a file was staged at once', ({ git, read, root, write }) =>
    Effect.gen(function* () {
      const twice: Array<string> = []
      // Staged at another moment of the read each time.
      for (let after = 0; after < 100; after += 4) {
        write('a.txt', `${after}\n`)
        write('new.txt', `${after}\n`)
        const reading = yield* Effect.forkChild(read())
        yield* Effect.sleep(after)
        // Git may just be noting what it found.
        yield* Effect.promise(() =>
          promisify(execFile)('sh', ['-c', 'until git add . 2>&1; do :; done'], { cwd: root }),
        )
        const { groups } = yield* Fiber.join(reading)
        const [staged = [], unstaged = []] = groups.map(({ files }) => files.map(({ path }) => path))
        twice.push(...unstaged.filter((path) => staged.includes(path)).map((path) => `${path} after ${after} ms`))
        git('reset', '-q')
      }
      assert.deepStrictEqual(twice, [])
    }))

  test('are read without locking the index, which would stop somebody who commits', ({ diff, read, root, write }) =>
    Effect.gen(function* () {
      const index = join(root, '.git/index')
      // Only its time is another: git would like to note that down.
      const earlier = new Date(Date.now() - 60_000)
      utimesSync(join(root, 'a.txt'), earlier, earlier)
      write('long.txt', 'other\n')
      const before = statSync(index, { bigint: true })
      const { groups } = yield* read()
      yield* diff({ _tag: 'Unstaged' }, 'a.txt')
      yield* readCommit(root, null, true)
      const after = statSync(index, { bigint: true })
      assert.deepStrictEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs])
      assert.deepStrictEqual(
        groups.flatMap(({ files }) => files.map(({ path }) => path)),
        ['long.txt'],
      )
    }))

  test('compare a file that was only written again once, and miss nothing for that', ({ git, read, root, write }) =>
    Effect.gen(function* () {
      const files = Effect.map(read(), listed)
      const copy = copyOf(root)
      const rewrite = (path: string) => {
        const earlier = new Date(Date.now() - 60_000)
        utimesSync(join(root, path), earlier, earlier)
      }
      // Its name has the letters by which git marks its list of new files.
      write('COUNTRY.txt', '')
      git('add', '.')
      git('commit', '-qm', 'Country')
      rewrite('a.txt')
      assert.strictEqual((yield* copy).stale, 'a.txt')
      // It is kept in whole seconds, so the next one must not begin meanwhile. A timer can be a little early.
      if (Date.now() % 1_000 > 500) yield* Effect.sleep(1_050 - (Date.now() % 1_000))
      const began = Date.now()
      assert.deepStrictEqual(yield* files, {})
      const kept = yield* copy
      assert.strictEqual(kept.stale, '')
      // Not when git wrote it: a file may have changed after git had read it, but in the same second.
      assert.isAtMost(kept.at, began)

      write('a.txt', 'one\nTWO\n')
      assert.deepStrictEqual(yield* files, { Unstaged: ['modified a.txt +1 -1'] })
      write('a.txt', 'one\ntwo\n')
      assert.deepStrictEqual(yield* files, {})
      write('a.txt', 'ONE\ntwo\n')
      assert.deepStrictEqual(yield* files, { Unstaged: ['modified a.txt +1 -1'] })

      // An agent stages: what was kept is of another index.
      rewrite('long.txt')
      git('add', 'a.txt')
      assert.deepStrictEqual(yield* files, { Staged: ['modified a.txt +1 -1'] })
      git('rm', '-q', '--cached', 'gone.txt')
      assert.deepStrictEqual(yield* files, {
        Staged: ['modified a.txt +1 -1', 'deleted gone.txt +0 -1'],
        Unstaged: ['untracked gone.txt +1 -0'],
      })
    }))

  test('compare such a file only once for the last turn too', ({ root, write }) =>
    Effect.gen(function* () {
      const [thread, message] = [ThreadId.make('t'), ItemId.make('1')]
      yield* saveCheckpoint(root, thread, message)
      const files = Effect.map(readChanges(root, null, { thread, messages: [[message]] }), (changes) => {
        assert(changes._tag === 'Repository' && changes.turn)
        return listed(changes)
      })
      const earlier = new Date(Date.now() - 60_000)
      utimesSync(join(root, 'a.txt'), earlier, earlier)
      assert.strictEqual((yield* copyOf(root)).stale, 'a.txt')
      assert.deepStrictEqual(yield* files, {})
      assert.strictEqual((yield* copyOf(root)).stale, '')
      write('a.txt', 'ONE\ntwo\n')
      assert.deepStrictEqual(yield* files, { SinceMessage: ['modified a.txt +1 -1'] })
    }))

  test('are not read by a list of new files that git kept for another time', ({ git, read, root, write }) =>
    Effect.gen(function* () {
      git('config', 'core.untrackedCache', 'true')
      git('config', 'status.showUntrackedFiles', 'all')
      git('add', '.')
      write('notes/old', '')
      // Git doubts its list of a folder that changed in the same second as the index.
      yield* Effect.sleep(1020 - (Date.now() % 1000))
      write('notes/new', '')
      rmSync(join(root, 'notes/new'))
      git('status')
      git('status')
      renameSync(join(root, 'notes/old'), join(root, 'notes/new'))
      yield* Effect.sleep(1100)
      utimesSync(join(root, 'a.txt'), new Date(), new Date())
      const wanted = { Unstaged: ['untracked notes/new +0 -0'] }
      assert.deepStrictEqual(listed(yield* read()), wanted)
      assert.deepStrictEqual(listed(yield* read()), wanted)
    }))

  test('wait for another git to be done with the index', ({ git, root, run, write }) =>
    Effect.gen(function* () {
      const lock = join(root, '.git/index.lock')
      write('a.txt', 'other\n')
      writeFileSync(lock, '')
      const staging = yield* Effect.forkChild(run({ _tag: 'Stage', paths: ['a.txt'] }))
      yield* Effect.sleep(300)
      rmSync(lock)
      yield* Fiber.join(staging)
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'a.txt')
      const afterLock = Effect.fnUntraced(function* (step: ReturnType<typeof run>) {
        writeFileSync(lock, '')
        const waiting = yield* Effect.forkChild(step)
        yield* Effect.sleep(300)
        rmSync(lock)
        yield* Fiber.join(waiting)
      })
      yield* afterLock(run({ _tag: 'Commit', message: 'Other', amend: null, all: null }))
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Other')
      write('a.txt', 'third\n')
      yield* afterLock(run({ _tag: 'Stash', name: '' }))
      assert.strictEqual(git('status', '--short'), '')
    }))

  test('wait only once more for an index that stays locked, to unstage what was not committed', ({
    refusal,
    root,
    write,
  }) =>
    Effect.gen(function* () {
      write('a.txt', 'other\n')
      writeFileSync(join(root, '.git/index.lock'), '')
      const exec = yield* Exec
      let resets = 0
      const counting = Exec.of({
        run: (command, args, options) => {
          if (args.includes('reset')) resets++
          return exec.run(command, args, options)
        },
      })
      const why = yield* refusal({ _tag: 'Commit', message: 'Other', amend: null, all: ALL }).pipe(
        Effect.provideService(Exec, counting),
      )
      assert.include(why, 'index.lock')
      // As often as each git is asked again, which takes a second.
      assert.strictEqual(resets, 11)
    }))

  test('work outside a repo, before the first commit and on a loose commit', ({
    folder,
    git,
    read,
    root,
    run,
    write,
  }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* readChanges(folder, null, 'uncommitted'), { _tag: 'NoRepository' })
      git('checkout', '-q', '--detach')
      assert.strictEqual((yield* read()).branch, null)
      git('checkout', '-q', '--orphan', 'fresh')
      write('b.txt', 'b\n')
      const changes = yield* read()
      assert.deepStrictEqual([changes.branch, changes.commit, changes.base], ['fresh', null, null])
      assert.include(listed(changes).Staged ?? [], 'added a.txt +2 -0')
      yield* run({ _tag: 'Unstage', paths: ['a.txt'] })
      assert.include(listed(yield* read()).Unstaged ?? [], 'untracked a.txt +2 -0')
      assert.isTrue(existsSync(join(root, 'a.txt')))
    }))

  test('of a whole branch start where it left its base', ({ git, read, write }) =>
    Effect.gen(function* () {
      git('checkout', '-qb', 'feature')
      write('b.txt', 'b\n')
      git('add', '.')
      git('commit', '-qm', 'Second')
      write('a.txt', 'one\n')
      git('checkout', '-q', 'main')
      write('elsewhere.txt', '')
      git('add', 'elsewhere.txt')
      git('commit', '-qm', 'Elsewhere')
      git('checkout', '-q', 'feature')
      const changes = yield* read('branch')
      assert.deepStrictEqual(listed(changes), { SinceBase: ['modified a.txt +0 -1', 'added b.txt +1 -0'] })
      assert.deepStrictEqual(changes.base, { from: 'main', ahead: 1, behind: 1 })
      // Out of git's hands, but still there.
      git('rm', '-q', '--cached', 'a.txt')
      assert.deepStrictEqual(listed(yield* read('branch')).SinceBase, ['untracked a.txt +1 -0', 'added b.txt +1 -0'])
      // What the thread says goes first, unless it is gone.
      assert.strictEqual((yield* read('branch', 'feature')).base?.from, 'feature')
      assert.strictEqual((yield* read('branch', '--all')).base?.from, 'main')
    }))

  test('of a branch whose base has a tag of the same name are those since the base', ({ git, read, write }) =>
    Effect.gen(function* () {
      const commit = (name: string) => {
        write(name, '')
        git('add', '.')
        git('commit', '-qm', name)
      }
      git('checkout', '-qb', 'v2.3')
      commit('parent.txt')
      git('checkout', '-qb', 'feature')
      commit('own.txt')
      git('tag', 'v2.3', 'main')
      const changes = yield* read('branch', 'v2.3')
      assert.deepStrictEqual(changes.base, { from: 'v2.3', ahead: 1, behind: 0 })
      assert.deepStrictEqual(listed(changes), { SinceBase: ['added own.txt +0 -0'] })
    }))

  test('stages those of many files that are still there', ({ git, run, write, refusal }) =>
    Effect.gen(function* () {
      write('a.txt', 'changed\n')
      write('new.txt', 'new\n')
      // One that the agent made and removed again since the list was read, and one that came since.
      write('came.txt', 'came\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt', 'made.tmp', 'new.txt'] })
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'a.txt\nnew.txt')
      // Never all, as git does when it gets no names.
      assert.include(yield* refusal({ _tag: 'Stage', paths: ['made.tmp', 'made2.tmp'] }), 'made.tmp')
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'a.txt\nnew.txt')
    }))

  test('have a file that was moved without git as one', ({ diff, git, read, root, run, write }) =>
    Effect.gen(function* () {
      git('checkout', '-qb', 'feature')
      renameSync(join(root, 'long.txt'), join(root, 'moved [1].txt'))
      write('moved [1].txt', '1\n2\n3\n4\nfive\n6\n7\n8\n')
      rmSync(join(root, 'gone.txt'))
      write('new.txt', 'nothing like it\n')
      const index = readFileSync(join(root, '.git/index'))
      const files = ['deleted gone.txt +0 -1', 'renamed long.txt → moved [1].txt +1 -1', 'untracked new.txt +1 -0']
      assert.deepStrictEqual(listed(yield* read()), { Unstaged: files })
      assert.deepStrictEqual(listed(yield* read('branch', 'main')), { SinceBase: files })
      assert.isTrue(readFileSync(join(root, '.git/index')).equals(index))
      assert.deepInclude(yield* diff(UNSTAGED, 'moved [1].txt', 'long.txt'), { before: '1\n2\n3\n4\n5\n6\n7\n8\n' })

      yield* run({ _tag: 'Stage', paths: ['long.txt', 'moved [1].txt'] })
      assert.deepStrictEqual(listed(yield* read()), {
        Staged: ['renamed long.txt → moved [1].txt +1 -1'],
        Unstaged: ['deleted gone.txt +0 -1', 'untracked new.txt +1 -0'],
      })
    }))

  test('since a message leave out what was there before it, and have commits and new files', ({
    diff,
    git,
    root,
    write,
  }) =>
    Effect.gen(function* () {
      const [thread, message] = [ThreadId.make('t1'), ItemId.make('m1')]
      const since = (message: ItemId | null) =>
        Effect.map(readChanges(root, null, { thread, messages: message ? [[message]] : [] }), (changes) => {
          assert(changes._tag === 'Repository')
          return changes
        })
      write('a.txt', 'mine\n')
      write('notes.txt', 'mine\n')
      write('draft.txt', 'one\n')
      write('cache/deep.txt', 'x\n')
      write('dump.sql', 'x'.repeat(11 * 1024 * 1024))
      yield* saveCheckpoint(root, thread, message)
      const before = yield* since(message)
      assert.deepStrictEqual([before.groups, before.turn], [[], 'm1'])

      write('draft.txt', 'one\ntwo\n')
      write('dump.sql', 'smaller')
      renameSync(join(root, 'long.txt'), join(root, 'longer.txt'))
      rmSync(join(root, 'cache'), { recursive: true })
      write('cache', 'a file now\n')
      write('b.txt', 'b\n')
      git('add', 'b.txt', 'a.txt')
      git('commit', '-qm', 'By the agent')
      write('new.txt', 'new\n')
      mkdirSync(join(root, 'nested'))
      execFileSync('git', ['init', '-q'], { cwd: join(root, 'nested') })
      const status = git('status', '--porcelain')
      const { groups } = yield* since(message)
      assert.deepStrictEqual(groups[0]?.files.map(short), [
        'added b.txt +1 -0',
        'added cache +1 -0',
        'deleted cache/deep.txt +0 -1',
        'modified draft.txt +1 -0',
        'renamed long.txt → longer.txt +0 -0',
        'added new.txt +1 -0',
      ])
      // Looking changes nothing.
      assert.strictEqual(git('status', '--porcelain'), status)
      const { comparison } = groups[0] ?? assert.fail()
      assert.deepStrictEqual(yield* diff(comparison, 'draft.txt'), textDiff('one\n', 'one\ntwo\n'))

      const unknown = yield* since(ItemId.make('m2'))
      assert.deepStrictEqual([unknown.groups, unknown.turn], [[], null])
      assert.isNull((yield* since(null)).turn)
    }))

  test('since a message are those since an earlier one when it only asked', ({ root, write }) =>
    Effect.gen(function* () {
      const thread = ThreadId.make('t1')
      const messages: Array<ReadonlyArray<ItemId>> = []
      const send = (id: string) => {
        messages.unshift([ItemId.make(id)])
        return saveCheckpoint(root, thread, ItemId.make(id))
      }
      const turn = Effect.map(readChanges(root, null, { thread, messages }), (changes) => {
        assert(changes._tag === 'Repository')
        return [changes.turn, ...changes.groups.flatMap(({ files }) => files.map(short))]
      })
      yield* send('ask')
      yield* send('ask again')
      assert.deepStrictEqual(yield* turn, ['ask again'])
      yield* send('write one')
      write('one.txt', 'one\n')
      yield* send('why?')
      assert.deepStrictEqual(yield* turn, ['write one', 'added one.txt +1 -0'])
      // Nothing was kept for it, as at a time without git.
      messages.splice(1, 0, [ItemId.make('lost')])
      yield* send('and why?')
      assert.deepStrictEqual(yield* turn, ['write one', 'added one.txt +1 -0'])
      write('two.txt', 'two\n')
      assert.deepStrictEqual(yield* turn, ['and why?', 'added two.txt +1 -0'])
      // Undone, what is left is of the round before.
      rmSync(join(root, 'two.txt'))
      assert.deepStrictEqual(yield* turn, ['write one', 'added one.txt +1 -0'])
    }))

  test('since a message are those since Go on when nothing was kept here for the message', ({ git, root, write }) =>
    Effect.gen(function* () {
      const thread = ThreadId.make('t1')
      const [asked, goOn, later, why] = ['asked', 'go on', 'later', 'why?'].map((id) => ItemId.make(id))
      assert(asked && goOn && later && why)
      const tree = join(root, '.git/its-own')
      git('worktree', 'add', '-q', '-b', 'its-own', tree)
      const turn = (...messages: ReadonlyArray<ReadonlyArray<ItemId>>) =>
        Effect.map(readChanges(tree, null, { thread, messages }), (changes) => {
          assert(changes._tag === 'Repository')
          return changes.turn && [changes.turn, ...changes.groups.flatMap(({ files }) => files.map(short))]
        })
      // The agent went to a worktree of its own after the message.
      write('mine.txt', 'mine\n')
      yield* saveCheckpoint(root, thread, asked)
      writeFileSync(join(tree, 'before.txt'), 'x\n')
      assert.isNull(yield* turn([asked]))
      yield* saveCheckpoint(tree, thread, goOn)
      writeFileSync(join(tree, 'one.txt'), 'one\n')
      yield* saveCheckpoint(tree, thread, later)
      assert.deepStrictEqual(yield* turn([asked, goOn, later]), ['asked', 'added one.txt +1 -0'])
      // Also as the round before a question.
      yield* saveCheckpoint(tree, thread, why)
      assert.deepStrictEqual(yield* turn([why], [asked, goOn, later]), ['asked', 'added one.txt +1 -0'])
    }))

  test('since a message name every conflict, also one that left the file as it was', ({ git, root, write }) =>
    Effect.gen(function* () {
      const [thread, message] = [ThreadId.make('t1'), ItemId.make('m1')]
      const as = ['-c', 'user.name=T', '-c', 'user.email=t@e']
      git('checkout', '-qb', 'theirs')
      write('a.txt', 'theirs\n')
      git(...as, 'commit', '-qam', 'Theirs')
      git('checkout', '-q', '-')
      write('a.txt', 'ours\n')
      git(...as, 'commit', '-qam', 'Ours')
      yield* saveCheckpoint(root, thread, message)
      try {
        git(...as, 'merge', '-q', 'theirs')
      } catch {}
      const read = Effect.map(readChanges(root, null, { thread, messages: [[message]] }), (changes) => {
        assert(changes._tag === 'Repository')
        return changes.groups.flatMap(({ files }) => files.map(({ path, status }) => `${status} ${path}`))
      })
      assert.deepStrictEqual(yield* read, ['conflicted a.txt'])
      write('a.txt', 'ours\n')
      assert.deepStrictEqual(yield* read, ['conflicted a.txt'])
    }))
})

describe('diffs', () => {
  test('have the right two sides', ({ diff, git, root, write }) =>
    Effect.gen(function* () {
      write('a.txt', 'staged\n')
      git('add', '.')
      write('a.txt', 'file\n')
      assert.deepStrictEqual(yield* diff(STAGED, 'a.txt'), textDiff('one\ntwo\n', 'staged\n'))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'a.txt'), textDiff('staged\n', 'file\n'))
      renameSync(join(root, 'long.txt'), join(root, '-odd [name]*.txt'))
      git('add', '-A')
      const renamed = yield* diff(STAGED, '-odd [name]*.txt', 'long.txt')
      assert(renamed?._tag === 'Text')
      assert.strictEqual(renamed.before, renamed.after)
      rmSync(join(root, 'gone.txt'))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'gone.txt'), textDiff('x\n', null))
      write('new.txt', '')
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.txt'), textDiff(null, ''))
      symlinkSync('/etc/passwd', join(root, 'link'))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'link'), textDiff(null, '/etc/passwd'))
    }))

  test('are only read again when something changed', ({ diff, write }) =>
    Effect.gen(function* () {
      write('a.txt', 'one\n')
      const read = diff(UNSTAGED, 'a.txt')
      assert.isNotNull(yield* read)
      assert.isNull(yield* read)
      write('a.txt', 'other\n')
      assert.deepStrictEqual(yield* read, textDiff('one\ntwo\n', 'other\n'))
    }))

  test('leave out what is no text or too long', ({ diff, write }) =>
    Effect.gen(function* () {
      write('picture.bin', 'a\0c')
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'picture.bin'), { _tag: 'Binary' })
      write('a.txt', 'x'.repeat(1024 * 1024 + 1))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'a.txt'), { _tag: 'TooLarge' })
    }))

  test('of a picture have it as it was and is, byte for byte', ({ git, root, write }) =>
    Effect.gen(function* () {
      const bytes = (first: number) => Buffer.from([first, 0, ...Array.from({ length: 256 }, (_, byte) => 255 - byte)])
      const save = (path: string, content: Buffer) => writeFileSync(join(root, path), content)
      const picture = (type: string, content: Buffer) => ({
        url: `data:image/${type};base64,${content.toString('base64')}`,
        size: content.length,
      })
      /** With the version that the list knows it by. */
      const diff = Effect.fnUntraced(function* (comparison: Comparison, path: string, from: string | null = null) {
        const of = { comparison, path, from, submodule: false }
        const found = yield* makeDiffReader(root, of)
        if (found?._tag !== 'Image') return found
        const { version, ...picture } = found
        assert.deepStrictEqual(yield* makeVersionsReader(root, [of]), [version])
        return picture
      })
      save('new.png', bytes(1))
      const added = { _tag: 'Image', before: null, after: picture('png', bytes(1)) } as const
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.png'), added)
      git('add', '.')
      assert.deepStrictEqual(yield* diff(STAGED, 'new.png'), added)
      git('commit', '-qm', 'Pictures')
      save('new.png', bytes(2))
      const changed = { _tag: 'Image', before: picture('png', bytes(1)), after: picture('png', bytes(2)) } as const
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.png'), changed)
      // Of another kind by its new name.
      renameSync(join(root, 'new.png'), join(root, 'new.webp'))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.png'), { ...changed, after: null })
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.webp', 'new.png'), {
        ...changed,
        after: picture('webp', bytes(2)),
      })

      save('new.png', Buffer.concat([bytes(1), Buffer.alloc(1024 * 1024)]))
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.png'), { _tag: 'TooLarge' })
      // As Git LFS has it in the repo.
      write('new.png', 'version https://git-lfs.github.com/spec/v1\n')
      assert.deepStrictEqual(yield* diff(UNSTAGED, 'new.png'), { _tag: 'Binary' })
    }))

  test('of a submodule say which commits it moved over', ({ folder, git, read, root }) =>
    Effect.gen(function* () {
      execFileSync('git', ['clone', '-q', root, join(folder, 'part')])
      git('-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', join(folder, 'part'), 'part')
      git('commit', '-qm', 'With a part')
      const part = { cwd: join(root, 'part') }
      writeFileSync(join(root, 'part', 'untracked.txt'), '')
      assert.deepStrictEqual(listed(yield* read()), {})
      const as = ['-c', 'user.name=T', '-c', 'user.email=t@e']
      execFileSync('git', [...as, 'commit', '-q', '--allow-empty', '-m', 'Moved on'], part)
      const file = (yield* read()).groups[0]?.files[0]
      assert.deepStrictEqual([file?.path, file?.submodule], ['part', true])
      const diff = yield* makeDiffReader(root, { comparison: UNSTAGED, path: 'part', from: null, submodule: true })
      assert(diff?._tag === 'Submodule')
      assert.include(diff.log, '> Moved on')
      // Whatever the user prefers to see.
      for (const [name, value] of [
        ['color.ui', 'always'],
        ['diff.external', '/usr/bin/true'],
      ] as const) {
        git('config', name, value)
        const other = yield* makeDiffReader(root, { comparison: UNSTAGED, path: 'part', from: null, submodule: true })
        assert.deepStrictEqual(other, diff, name)
        git('config', '--unset', name)
      }
    }))

  test('never leave the repo or show git’s own files', ({ folder, root }) =>
    Effect.gen(function* () {
      symlinkSync(folder, join(root, 'out'))
      for (const path of ['../x', '/etc/passwd', '.git/config', 'sub/.GIT/config', 'out/x', ''])
        assert.isTrue(Exit.isFailure(yield* Effect.exit(fileIn(root, path))), path)
      assert.strictEqual(yield* fileIn(root, 'no/such/file'), join(root, 'no/such/file'))
    }))
})

describe('git actions', () => {
  test('make the first commit of a repo from everything', ({ git, refusal, root, run, write }) =>
    Effect.gen(function* () {
      rmSync(join(root, '.git'), { recursive: true })
      git('init', '-qb', 'main')
      git('config', 'user.name', 'T')
      git('config', 'user.email', 't@e')
      write('.git/hooks/pre-commit', '#!/bin/sh\nexit 1\n')
      chmodSync(join(root, '.git/hooks/pre-commit'), 0o755)
      const first = { _tag: 'Commit', message: 'First', amend: null, all: ALL } as const
      yield* refusal(first)
      assert.strictEqual(git('ls-files'), '')
      rmSync(join(root, '.git/hooks/pre-commit'))
      yield* run(first)
      assert.strictEqual(git('status', '--porcelain'), '')
      assert.strictEqual(git('ls-files').split('\n').length, 4)
    }))

  test('stage what is outside of a sparse checkout too', ({ git, run, write }) =>
    Effect.gen(function* () {
      git('sparse-checkout', 'set', 'x')
      write('y/new', 'new\n')
      write('y/newer', 'new\n')
      yield* run({ _tag: 'Stage', paths: ['y/new'] })
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'y/new')
      yield* run({ _tag: 'Stage', paths: null })
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'y/new\ny/newer')
    }))

  test('commit all that changed outside of a sparse checkout too, but nothing that is only missing there', ({
    git,
    root,
    run,
    write,
  }) =>
    Effect.gen(function* () {
      write('lib/l.txt', 'l\n')
      write('lib/other.txt', 'o\n')
      git('add', '.')
      git('commit', '-qm', 'Lib')
      git('sparse-checkout', 'set', 'app')
      assert.isFalse(existsSync(join(root, 'lib')))
      write('lib/l.txt', 'mine\n')
      yield* run({ _tag: 'Commit', message: 'All', amend: null, all: ALL })
      assert.strictEqual(git('status', '--porcelain'), '')
      assert.strictEqual(git('show', '--name-status', '--format=', 'HEAD'), 'M\tlib/l.txt')
      write('a.txt', 'mine\n')
      write('lib/l.txt', 'more\n')
      yield* run({ _tag: 'Commit', message: 'All', amend: null, all: ALL })
      assert.strictEqual(git('show', '--name-only', '--format=', 'HEAD'), 'a.txt\nlib/l.txt')
    }))

  test('stash nothing when that would delete ignored files in place of a tracked one', ({
    git,
    refusal,
    root,
    run,
    write,
  }) =>
    Effect.gen(function* () {
      write('.git/info/exclude', '*.log\n')
      write('new.txt', 'new\n')
      rmSync(join(root, 'a.txt'))
      write('a.txt/x.log', 'mine\n')
      const stash = { _tag: 'Stash', name: '' } as const
      assert.include(yield* refusal(stash), 'overwrite a.txt/x.log')
      assert.isTrue(existsSync(join(root, 'new.txt')))
      renameSync(join(root, 'a.txt'), join(root, 'logs'))
      yield* run(stash)
      assert.strictEqual(git('status', '--porcelain'), '')
      assert.isTrue(existsSync(join(root, 'logs/x.log')))
    }))

  test('commit no more than the user saw', ({ git, read, refusal, root, run, write }) =>
    Effect.gen(function* () {
      write('a.txt', 'seen\n')
      write('long.txt', 'one\n')
      renameSync(join(root, 'picture.bin'), join(root, 'image.bin'))
      const versionOf = Effect.map(
        makeVersionsReader(root, [{ comparison: UNSTAGED, path: 'a.txt', from: null, submodule: false }]),
        ([version]) => version ?? assert.fail(),
      )
      const commit = (version: string, ...paths: ReadonlyArray<string>) => {
        const all = { paths, open: [{ path: 'a.txt', from: null, version }] }
        return { _tag: 'Commit', message: 'Seen', amend: null, all } as const
      }
      const listed = ['a.txt', 'long.txt', 'picture.bin', 'image.bin']
      const seen = yield* versionOf
      const changed = 'The files changed meanwhile. Look again.'

      write('secret.env', 'KEY=1\n')
      assert.strictEqual(yield* refusal(commit(seen, ...listed)), changed)
      git('add', 'secret.env')
      assert.strictEqual(yield* refusal(commit(seen, ...listed)), changed)
      git('rm', '-qf', 'secret.env')
      write('a.txt', 'not seen\n')
      assert.strictEqual(yield* refusal(commit(seen, ...listed)), changed)
      assert.deepStrictEqual(
        (yield* read()).groups.map(({ comparison }) => comparison._tag),
        ['Unstaged'],
      )
      // Not open, so it was only a name. One that is gone from the list takes nothing along.
      write('long.txt', 'two\n')
      yield* run(commit(yield* versionOf, ...listed, 'gone since.txt'))
      assert.strictEqual(git('status', '--porcelain'), '')
      assert.strictEqual(git('show', 'HEAD:a.txt'), 'not seen')
    }))

  test('push a branch that has the name of a tag', ({ folder, git, run }) =>
    Effect.gen(function* () {
      execFileSync('git', ['init', '-q', '--bare', join(folder, 'server.git')])
      git('remote', 'add', 'origin', join(folder, 'server.git'))
      git('checkout', '-qb', 'v2')
      git('tag', 'v2')
      yield* run({ _tag: 'Push', branch: 'v2' })
      git('commit', '-q', '--allow-empty', '-m', 'More')
      yield* run({ _tag: 'Push', branch: 'v2' })
      assert.strictEqual(git('rev-parse', 'refs/remotes/origin/v2'), git('rev-parse', 'HEAD'))
    }))

  test('push only the branch, however git is told to push', ({ folder, git, run }) =>
    Effect.gen(function* () {
      execFileSync('git', ['init', '-q', '--bare', join(folder, 'server.git')])
      git('remote', 'add', 'origin', join(folder, 'server.git'))
      const other = git('rev-parse', 'HEAD')
      git('branch', 'other')
      git('push', '-q', 'origin', 'other')
      git('checkout', '-qb', 'mine')
      yield* run({ _tag: 'Push', branch: 'mine' })
      git('branch', '-f', 'other', git('commit-tree', '-p', 'HEAD', '-m', 'Not yet', 'HEAD^{tree}').trim())
      for (const how of ['nothing', 'matching', 'upstream']) {
        git('config', 'push.default', how)
        git('commit', '-q', '--allow-empty', '-m', how)
        yield* run({ _tag: 'Push', branch: 'mine' })
        assert.strictEqual(git('rev-parse', 'origin/mine'), git('rev-parse', 'HEAD'))
        assert.strictEqual(git('rev-parse', 'origin/other'), other)
      }
    }))

  test('pull with changes in the folder, also when git is told to rebase', ({ git, root, run, write }) =>
    Effect.gen(function* () {
      write('b.txt', 'b\n')
      git('add', '.')
      git('commit', '-qm', 'Second')
      git('branch', 'theirs')
      git('reset', '-q', '--hard', 'HEAD^')
      git('config', 'pull.rebase', 'true')
      git('config', 'branch.main.remote', '.')
      git('config', 'branch.main.merge', 'refs/heads/theirs')
      write('a.txt', 'mine\n')
      yield* run({ _tag: 'Pull' })
      assert.strictEqual(git('rev-parse', 'main'), git('rev-parse', 'theirs'))
      assert.strictEqual(readFileSync(join(root, 'a.txt'), 'utf8'), 'mine\n')
    }))

  test('pull when another git has the index as the fetch ends', ({ folder, git, run }) =>
    Effect.gen(function* () {
      const server = join(folder, 'server.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server])
      git('remote', 'add', 'origin', server)
      git('commit', '-q', '--allow-empty', '-m', 'Theirs')
      git('push', '-qu', 'origin', 'main')
      git('reset', '-q', '--hard', 'HEAD~1')
      const lock = '.git/index.lock'
      const pack = `touch ${lock}; (sleep 0.5; rm ${lock}) > /dev/null 2>&1 & git upload-pack`
      git('config', 'remote.origin.uploadpack', pack)
      yield* run({ _tag: 'Pull' })
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Theirs')
    }))

  test('push no other branch than the one that was shown', ({ folder, git, refusal, run }) =>
    Effect.gen(function* () {
      const server = join(folder, 'server.git')
      execFileSync('git', ['init', '-q', '--bare', server])
      git('remote', 'add', 'origin', server)
      git('checkout', '-qb', 'secret')
      assert.strictEqual(yield* refusal({ _tag: 'Push', branch: 'main' }), 'main is no longer checked out here.')
      assert.strictEqual(git('ls-remote', 'origin'), '')
      yield* run({ _tag: 'Push', branch: 'secret' })
      // It has an upstream now, so git would know by itself where to push.
      git('commit', '-q', '--allow-empty', '-m', 'More')
      assert.strictEqual(yield* refusal({ _tag: 'Push', branch: 'main' }), 'main is no longer checked out here.')
      assert.strictEqual(git('rev-list', '--count', 'origin/secret..secret'), '1')
    }))

  test('read messages without what git says about signatures', ({ git, read, root }) =>
    Effect.gen(function* () {
      const key = join(root, '.git/key')
      execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key])
      git('config', 'gpg.format', 'ssh')
      git('config', 'user.signingKey', key)
      git('commit', '-q', '-S', '--allow-empty', '-m', 'Signed')
      git('config', 'log.showSignature', 'true')
      assert.strictEqual((yield* read()).message, 'Signed')
    }))

  test('stage, unstage, restore and trash exactly the file they get', ({ git, read, refusal, root, run, write }) =>
    Effect.gen(function* () {
      for (const name of ['*', 'b.txt', '-f']) write(name, 'x\n')
      yield* run({ _tag: 'Stage', paths: ['*', '-f'] })
      assert.deepStrictEqual(listed(yield* read()), {
        Staged: ['added * +1 -0', 'added -f +1 -0'],
        Unstaged: ['untracked b.txt +1 -0'],
      })
      yield* run({ _tag: 'Unstage', paths: ['*'] })
      assert.deepStrictEqual(listed(yield* read()).Staged, ['added -f +1 -0'])
      write('a.txt', 'oops\n')
      yield* run({ _tag: 'Restore', path: 'a.txt' })
      assert.notInclude(git('status', '--short'), 'a.txt')
      yield* run({ _tag: 'Trash', path: 'b.txt' })
      assert.deepStrictEqual(trashed, [join(root, 'b.txt')])
      assert.include(yield* refusal({ _tag: 'Trash', path: 'a.txt' }), 'no longer untracked')
      yield* refusal({ _tag: 'Trash', path: '../shop/b.txt' })
      assert.strictEqual(trashed.length, 1)
    }))

  test('never lose a file that is newer than the list', ({ git, refusal, root, run, write }) =>
    Effect.gen(function* () {
      const read = (path: string) => readFileSync(join(root, path), 'utf8')
      rmSync(join(root, 'gone.txt'))
      yield* run({ _tag: 'Undelete', path: 'gone.txt' })
      assert.strictEqual(read('gone.txt'), 'x\n')
      // An agent made it again after the user saw that it was deleted.
      write('gone.txt', 'new\n')
      assert.include(yield* refusal({ _tag: 'Undelete', path: 'gone.txt' }), 'already exists')
      assert.strictEqual(read('gone.txt'), 'new\n')
      rmSync(join(root, 'gone.txt'))
      write('gone.txt/inside', 'new\n')
      yield* refusal({ _tag: 'Undelete', path: 'gone.txt' })
      assert.strictEqual(read('gone.txt/inside'), 'new\n')
      // Git only knows its name, and would empty it.
      write('intended.txt', 'new\n')
      git('add', '-N', 'intended.txt')
      yield* refusal({ _tag: 'Restore', path: 'intended.txt' })
      assert.strictEqual(read('intended.txt'), 'new\n')
      // Only files, never all that is in a folder.
      write('src/a.ts', 'old\n')
      git('add', 'src')
      write('src/a.ts', 'new\n')
      yield* refusal({ _tag: 'Restore', path: 'src' })
      assert.strictEqual(read('src/a.ts'), 'new\n')
    }))

  test('only amend the commit that the user saw', ({ git, read, refusal, run, write }) =>
    Effect.gen(function* () {
      const { commit } = yield* read()
      write('b.txt', 'b\n')
      git('add', '.')
      git('commit', '-qm', 'By an agent')
      const amend = { _tag: 'Commit', message: 'Better', amend: commit, all: null } as const
      assert.include(yield* refusal(amend), 'has changed since')
      yield* run({ ...amend, amend: (yield* read()).commit })
      assert.strictEqual(git('log', '--format=%s'), 'Better\nFirst')
    }))

  for (const [what, all, seconds] of [
    ['', null, 0.6],
    // Longer than a step waits before its checks, but not than staging waits after them.
    [', nor while everything is staged', ALL, 1.6],
  ] as const)
    test(`don’t amend a commit that an agent is still making${what}`, ({ git, read, refusal, root, write }) =>
      Effect.gen(function* () {
        git('commit', '-q', '--allow-empty', '-m', 'Mine')
        const { commit } = yield* read()
        write('a.txt', 'agent\n')
        beginSlowCommit(root, seconds)
        write('mine.txt', 'mine\n')
        assert.include(yield* refusal({ _tag: 'Commit', message: 'Better', amend: commit, all }), 'has changed since')
        assert.strictEqual(git('log', '--format=%s'), 'Agent work\nMine\nFirst')
        assert.strictEqual(git('status', '--porcelain'), '?? mine.txt')
      }))

  test('know the changes of a file again, wherever they are listed', ({ git, root, write }) =>
    Effect.gen(function* () {
      const [commit] = git('rev-parse', 'HEAD').split('\n')
      const of = (comparison: Comparison, path: string) => ({ comparison, path, from: null, submodule: false })
      const base = { _tag: 'SinceBase', commit: Commit.make(commit ?? '') } as const
      const paths = ['a.txt', 'gone.txt', 'new.txt']
      const read = makeVersionsReader(
        root,
        paths.map((path) => of(UNSTAGED, path)),
      )
      write('a.txt', 'one\n')
      rmSync(join(root, 'gone.txt'))
      write('new.txt', 'new\n')
      const first = yield* read
      assert.strictEqual(new Set(first).size, 3)
      // Written again, but the same.
      write('a.txt', 'two\n')
      const [changed, ...others] = yield* read
      write('a.txt', 'one\n')
      assert.notStrictEqual(changed, first[0])
      assert.deepStrictEqual(others, first.slice(1))
      assert.deepStrictEqual(yield* read, first)

      const since = makeVersionsReader(
        root,
        paths.map((path) => of(base, path)),
      )
      assert.deepStrictEqual(yield* since, first)
      git('add', '-A')
      const staged = yield* makeVersionsReader(
        root,
        paths.map((path) => of(STAGED, path)),
      )
      assert.deepStrictEqual(staged, first)
      git('commit', '-qm', 'Second')
      assert.deepStrictEqual(yield* since, first)
      // One that can't be read says nothing about the others.
      write('locked.txt', 'x\n')
      chmodSync(join(root, 'locked.txt'), 0o000)
      write('a.txt', 'two\n')
      const [open, locked] = yield* makeVersionsReader(root, [of(base, 'a.txt'), of(base, 'locked.txt')])
      assert.strictEqual(open, changed)
      assert.isNull(locked)
    }))

  test('know the changes of a file again in a repo with longer names, once staged', ({ folder }) =>
    Effect.gen(function* () {
      const root = join(folder, 'longer')
      execFileSync('git', ['init', '-q', '--object-format=sha256', '-b', 'main', root])
      const git = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e', ...args], { cwd: root })
      git('commit', '-q', '--allow-empty', '-m', 'First')
      writeFileSync(join(root, 'new.txt'), 'new\n')
      const read = (comparison: Comparison) =>
        Effect.gen(function* () {
          const of = { path: 'new.txt', from: null, comparison, submodule: false }
          const [listed] = yield* makeVersionsReader(root, [of])
          const shown = yield* readDiff(root, of)
          assert(shown._tag === 'Text')
          assert.strictEqual(shown.version, listed)
          return listed
        })
      const before = yield* read(UNSTAGED)
      git('add', '.')
      assert.strictEqual(yield* read(STAGED), before)
    }))

  test('stop a hook with all that it started', ({ root, run, write }) =>
    Effect.gen(function* () {
      const hook = join(root, '.git/hooks/pre-commit')
      writeFileSync(hook, '#!/bin/sh\nsh -c "touch started; sleep 2; touch late"\n')
      chmodSync(hook, 0o755)
      write('a.txt', 'x\n')
      const commit = yield* Effect.forkScoped(run({ _tag: 'Commit', message: 'x', amend: null, all: ALL }))
      while (!existsSync(join(root, 'started'))) yield* Effect.sleep(50)
      yield* Fiber.interrupt(commit)
      yield* Effect.sleep(2_500)
      assert.isFalse(existsSync(join(root, 'late')))
    }))

  test('commit what is staged, or everything but repos inside, and amend', ({ git, read, root, run, write }) =>
    Effect.gen(function* () {
      write('b.txt', 'b\n')
      write('c.txt', 'c\n')
      git('add', 'b.txt')
      yield* run({ _tag: 'Commit', message: '# Not a comment\n\nBody', amend: null, all: null })
      assert.strictEqual(git('show', '--format=%B', '--name-only'), '# Not a comment\n\nBody\n\n\nb.txt')
      git('worktree', 'add', '-q', 'trees/one')
      rmSync(join(root, 'gone.txt'))
      yield* run({ _tag: 'Commit', message: 'Better', amend: (yield* read()).commit, all: ALL })
      assert.strictEqual(git('show', '--format=%s', '--name-only'), 'Better\n\nb.txt\nc.txt\ngone.txt')
      assert.strictEqual(git('rev-list', '--count', 'HEAD'), '2')
      assert.deepStrictEqual(listed(yield* read()), {})
    }))

  test('run no hooks on a fork’s branch in the project folder', ({ folder, git, root, run, write }) =>
    Effect.gen(function* () {
      const ran = join(folder, 'ran')
      const hooks = ['post-index-change', 'pre-commit', 'post-merge', 'post-rewrite']
      for (const name of hooks) {
        write(`.hooks/${name}`, `#!/bin/sh\necho ${name} >> '${ran}'\n`)
        chmodSync(join(root, '.hooks', name), 0o755)
      }
      git('add', '.')
      git('commit', '-qm', 'Hooks')
      git('branch', 'pr-8-fix')
      git('config', 'branch.pr-8-fix.merge', 'refs/pull/8/head')
      write('new.txt', 'x\n')
      write('a.txt', 'main\ntwo\n')
      git('add', '.')
      git('commit', '-qm', 'More')
      git('branch', 'base')
      git('switch', '-q', 'pr-8-fix')
      const work = Effect.gen(function* () {
        // Whatever the test does itself.
        git('config', 'core.hooksPath', '.hooks')
        write('long.txt', 'new\n')
        yield* run({ _tag: 'Stage', paths: ['long.txt'] })
        yield* run({ _tag: 'Commit', message: 'Two', amend: null, all: null })
        write('long.txt', 'newer\n')
        yield* run({ _tag: 'Stash', name: '' })
        yield* run({ _tag: 'Update', base: 'base', how: 'merge' })
        git('config', '--unset', 'core.hooksPath')
      })
      yield* work
      // While a rebase is stopped, no branch is checked out.
      git('reset', '-q', '--hard', 'main~1')
      write('a.txt', 'theirs\ntwo\n')
      git('commit', '-qam', 'Theirs')
      git('config', 'core.hooksPath', '.hooks')
      yield* run({ _tag: 'Update', base: 'base', how: 'rebase' })
      write('a.txt', 'both\ntwo\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Continue' })
      git('config', '--unset', 'core.hooksPath')
      assert.strictEqual(git('branch', '--show-current'), 'pr-8-fix')
      assert.isFalse(existsSync(ran))

      git('switch', '-qc', 'mine', 'main~1')
      yield* work
      assert.sameMembers(
        [...new Set(readFileSync(ran, 'utf8').trim().split('\n'))],
        ['post-index-change', 'pre-commit', 'post-merge'],
      )
    }))

  test('tell what a hook says, and leave nothing staged after it refused', ({ read, refusal, root, write }) =>
    Effect.gen(function* () {
      const hook = join(root, '.git/hooks/pre-commit')
      writeFileSync(hook, '#!/bin/sh\necho checking\nprintf "\\033[31mno good\\033[0m\\n" >&2\nexit 1\n')
      chmodSync(hook, 0o755)
      write('a.txt', 'x\n')
      const reason = yield* refusal({ _tag: 'Commit', message: 'x', amend: null, all: ALL })
      assert.strictEqual(reason, 'checking\nno good')
      assert.deepStrictEqual(Object.keys(listed(yield* read())), ['Unstaged'])
    }))

  test('don’t commit conflicts', ({ diff, git, read, refusal, run, write }) =>
    Effect.gen(function* () {
      git('checkout', '-qb', 'other')
      write('a.txt', 'theirs\n')
      git('commit', '-qam', 'Theirs')
      git('checkout', '-q', 'main')
      write('a.txt', 'ours\n')
      git('commit', '-qam', 'Ours')
      try {
        git('merge', '-q', 'other')
      } catch {}
      assert.deepStrictEqual(listed(yield* read()), { Unstaged: ['conflicted a.txt +4 -0'] })
      const conflict = yield* diff(UNSTAGED, 'a.txt')
      assert(conflict?._tag === 'Text')
      assert.strictEqual(conflict.before, 'ours\n')
      assert.include(yield* refusal({ _tag: 'Commit', message: 'x', amend: null, all: ALL }), 'a.txt')
      assert.deepStrictEqual(listed(yield* read()), { Unstaged: ['conflicted a.txt +4 -0'] })
      write('a.txt', 'both\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Commit', message: 'Merge', amend: null, all: null })
      assert.strictEqual(git('rev-list', '--count', '--merges', 'HEAD'), '1')
    }))

  test('tells a branch that was rewritten here from one that others went on with', ({ folder, git, read }) =>
    Effect.gen(function* () {
      const server = join(folder, 'server.git')
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server])
      git('remote', 'add', 'origin', server)
      const commit = (message: string) => git('commit', '-q', '--allow-empty', '-m', message)
      git('checkout', '-qb', 'feature')
      commit('First')
      git('push', '-qu', 'origin', 'feature')
      const parted = { from: 'origin/feature', ahead: 1, behind: 1 }
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'Better')
      const amended = yield* read()
      assert.deepStrictEqual(amended.upstream, { ...parted, replaced: true })
      // A push would be refused, but its pull request lacks the commit all the same.
      assert.isNull(amended.unpushed)
      assert.strictEqual(notInIt(amended), 'Not in it: 1 unpushed commit')
      git('push', '-qf')
      const theirs = git('commit-tree', '-p', 'feature', '-m', 'Theirs', 'feature^{tree}').trim()
      git('push', '-q', 'origin', `${theirs}:feature`)
      assert.deepStrictEqual((yield* read()).upstream, { ...parted, ahead: 0, replaced: false })
      commit('Mine')
      assert.deepStrictEqual((yield* read()).upstream, { ...parted, replaced: false })
      // Amending what nobody has yet changes nothing about that.
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'Mine too')
      assert.deepStrictEqual((yield* read()).upstream, { ...parted, replaced: false })
    }))

  test('push a branch to its own name, pull and fetch', ({ folder, git, read, refusal, root, run, write }) =>
    Effect.gen(function* () {
      assert.include(yield* refusal({ _tag: 'Push', branch: 'main' }), 'no remote')
      assert.isNull((yield* read()).unpushed)
      const [server, colleague] = [join(folder, 'server.git'), join(folder, 'colleague')]
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server])
      git('remote', 'add', 'origin', server)
      yield* run({ _tag: 'Push', branch: 'main' })
      assert.deepStrictEqual((yield* read()).upstream, { from: 'origin/main', ahead: 0, behind: 0, replaced: false })
      // Follows `origin/main`, as every branch that is made from it.
      git('checkout', '-qb', 'feature', 'origin/main')
      git('commit', '-q', '--allow-empty', '-m', 'Second')
      assert.strictEqual((yield* read()).unpushed, 1)
      // Nor does it matter that main went on meanwhile.
      const aside = git('commit-tree', '-p', 'main', '-m', 'Aside', 'main^{tree}').trim()
      git('push', '-q', 'origin', `${aside}:main`)
      assert.deepStrictEqual((yield* read()).upstream, { from: 'origin/main', ahead: 1, behind: 1, replaced: false })
      assert.strictEqual((yield* read()).unpushed, 1)
      yield* run({ _tag: 'Push', branch: 'feature' })
      assert.strictEqual((yield* read()).unpushed, 0)
      assert.strictEqual((yield* read()).upstream?.from, 'origin/feature')
      assert.strictEqual(git('rev-parse', 'origin/main').trim(), aside)

      execFileSync('git', ['clone', '-q', '-b', 'feature', server, colleague])
      const theirs = (...args: ReadonlyArray<string>) =>
        execFileSync('git', ['-c', 'user.name=C', '-c', 'user.email=c@e', ...args], { cwd: colleague })
      theirs('commit', '-q', '--allow-empty', '-m', 'Third')
      theirs('push', '-q')
      yield* run({ _tag: 'Fetch' })
      assert.deepStrictEqual((yield* read()).upstream, { from: 'origin/feature', ahead: 0, behind: 1, replaced: false })
      yield* run({ _tag: 'Pull' })
      assert.strictEqual((yield* read()).upstream?.behind, 0)
      yield* run({ _tag: 'Pull' })
      // One that git ignores here, and that came to be there.
      writeFileSync(join(colleague, '.env'), 'example\n')
      theirs('add', '.')
      theirs('commit', '-qm', 'Theirs')
      theirs('push', '-q')
      write('.git/info/exclude', '.env\n')
      write('.env', 'mine\n')
      assert.include(yield* refusal({ _tag: 'Pull' }), 'overwrite .env')
      assert.strictEqual(readFileSync(join(root, '.env'), 'utf8'), 'mine\n')
      assert.strictEqual((yield* read()).upstream?.behind, 1)
      rmSync(join(root, '.env'))
      yield* run({ _tag: 'Pull' })
      assert.strictEqual(readFileSync(join(root, '.env'), 'utf8'), 'example\n')
      // One that was made from another branch follows that, but git only pushes there when told to.
      git('checkout', '-qb', 'stacked', 'origin/feature')
      git('commit', '-q', '--allow-empty', '-m', 'Fourth')
      git('push', '-q', 'origin', `${aside}:refs/heads/feature`, '--force')
      assert.strictEqual((yield* read()).unpushed, 4)
      git('config', 'push.default', 'upstream')
      assert.isNull((yield* read()).unpushed)
      git('config', '--unset', 'push.default')
      yield* run({ _tag: 'Push', branch: 'stacked' })
      assert.deepStrictEqual((yield* read()).upstream, { from: 'origin/stacked', ahead: 0, behind: 0, replaced: false })
      assert.strictEqual(git('rev-parse', 'origin/feature').trim(), aside)
      git('checkout', '-q', 'feature')
      git('push', '-q', '--force')
      // Merged and deleted there.
      git('update-ref', '-d', 'refs/remotes/origin/feature')
      assert.isNull((yield* read()).unpushed)
      yield* run({ _tag: 'Fetch' })
      assert.strictEqual((yield* read()).unpushed, 0)
      git('commit', '-q', '--amend', '--allow-empty', '-m', 'Mine')
      assert.isNull((yield* read()).unpushed)
      assert.include(yield* refusal({ _tag: 'Push', branch: 'feature' }), 'rejected')
      assert.include(yield* refusal({ _tag: 'Pull' }), 'fast-forward')
      git('checkout', '-qb', 'pr-12-theirs', '--no-track')
      git('config', 'branch.pr-12-theirs.remote', 'origin')
      git('config', 'branch.pr-12-theirs.merge', 'refs/pull/12/head')
      assert.isNull((yield* read()).unpushed)
      assert.include(yield* refusal({ _tag: 'Push', branch: 'pr-12-theirs' }), 'from a fork')
      git('checkout', '-q', '--detach')
      assert.include(yield* refusal({ _tag: 'Push', branch: 'stacked' }), 'Check out a branch')
      write('a.txt', '')
    }))
})
