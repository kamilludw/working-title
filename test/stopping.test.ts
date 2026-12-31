import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Fiber, Layer, Schedule, type Scope, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { runBranchAction } from '../src/backend/git/branches.ts'
import { Stopping } from '../src/backend/git/git.ts'
import { slowGitHandlers } from '../src/backend/git/slowHandlers.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Threads } from '../src/backend/Threads.ts'
import { type Place, ProjectId } from '../src/shared/domain.ts'
import { Commit } from '../src/shared/rpc/git.ts'
import type { SlowAction, SlowEvent } from '../src/shared/rpc/slowGit.ts'
import { beginSlowCommit } from './slowAgent.ts'

const Tools = Layer.mergeAll(
  Exec.layer.pipe(
    Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ ...process.env, GIT_EDITOR: 'false' } as Env))),
  ),
  Layer.succeed(Desktop, { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }),
)
const place: Place = { projectId: ProjectId.make('p'), threadId: null }
const NAMES = Array.from({ length: 12 }, (_, index) => `f${index}.txt`)
/** What each of them costs to write, as with LFS or a busy disk. */
const COST = 50
/** Hooks here sleep for 30 seconds, and a busy Mac takes some for git itself. */
const AT_ONCE = 15_000

/** On `main`, with other files on `feature`, one of them new, that take a while to write. */
const setup = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'stopping-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const write = (path: string, text: string) => writeFileSync(join(root, path), text)
  /** Null without one, also while git replaces it. */
  const text = (path: string) => {
    try {
      return readFileSync(join(root, path), 'utf8').trim()
    } catch {
      return null
    }
  }
  const commit = (word: string) => {
    for (const name of NAMES) write(name, `${word}\n`)
    git('add', '.')
    git('commit', '-qm', word)
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@e')
  write('a.txt', 'main\n')
  commit('main')
  git('switch', '-qc', 'feature')
  write('added.txt', 'feature\n')
  commit('feature')
  git('switch', '-q', 'main')
  git('config', 'filter.slow.smudge', `sleep ${COST / 1000}; cat`)
  git('config', 'filter.slow.clean', 'cat')
  write('.git/info/attributes', 'f*.txt filter=slow\n')
  const handlers = yield* slowGitHandlers.pipe(
    Effect.provideService(Threads, { folderOf: () => Effect.succeed(root) } as unknown as Threads['Service']),
  )
  /** Begins it, stops it when `when` is over, and tells what the window hears, and how long the end took. */
  const stopped = Effect.fnUntraced(function* (action: SlowAction, when: Effect.Effect<unknown>) {
    const events: Array<SlowEvent> = []
    const listening = yield* handlers.RunSlowly({ place, action }).pipe(
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      Effect.forkChild({ startImmediately: true }),
    )
    yield* when
    const at = performance.now()
    yield* handlers.StopRunning({ place })
    const exit = yield* Fiber.await(listening)
    return {
      took: performance.now() - at,
      isStopped: Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
      message:
        Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
          ? (Cause.prettyErrors(exit.cause)[0]?.message ?? '')
          : '',
      done: events.filter(({ _tag }) => _tag !== 'Said'),
    }
  })
  /** Which commit the files are those of. Fails when they are of both. */
  const filesOf = () => {
    const words = new Set(NAMES.map(text))
    assert.strictEqual(words.size, 1, [...words].join())
    assert.strictEqual(text('added.txt'), words.has('feature') ? 'feature' : null)
    return [...words][0]
  }
  const hook = (name: string, script: string) =>
    writeFileSync(join(root, '.git/hooks', name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  return { root, git, write, text, stopped, filesOf, hook }
})
type Repo = Effect.Success<typeof setup>
const test = (name: string, body: (repo: Repo) => Effect.Effect<void, unknown, Exec | Desktop | Scope.Scope>) =>
  it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)))

const to = (stash: boolean): SlowAction => ({ _tag: 'Switch', name: 'feature', isRemote: false, stash })
const update: SlowAction = { _tag: 'Update', base: 'feature', how: 'merge' }
const there = (path: string) =>
  Effect.sync(() => existsSync(path)).pipe(Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }))

/** From the first moment to after the last one. */
const everyMoment = (
  last: number,
  body: (repo: Repo, wait: Effect.Effect<void>) => Effect.Effect<void, unknown, Exec | Desktop>,
) =>
  Effect.forEach(
    Array.from({ length: 12 }, (_, index) => Math.round((last * index) / 11)),
    (ms) =>
      setup.pipe(
        Effect.flatMap((repo) => body(repo, Effect.sleep(ms))),
        Effect.mapError((error) => new Error(`after ${ms} ms`, { cause: error })),
        Effect.scoped,
        Effect.provide(Tools),
      ),
    { concurrency: 3, discard: true },
  )
/** Everything is committed, and git waits for nothing. */
const isClean = ({ git, root }: Repo) => {
  assert.strictEqual(git('status', '--porcelain'), '')
  const left = ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].filter((name) => existsSync(join(root, '.git', name)))
  assert.deepStrictEqual(left, [])
}

describe('a Stop at any moment', () => {
  it.live('of a switch leaves one branch or the other', () =>
    everyMoment(1500, (repo, wait) =>
      Effect.gen(function* () {
        const end = yield* repo.stopped(to(false), wait)
        assert.strictEqual(end.message, '')
        assert.strictEqual(repo.filesOf(), repo.git('branch', '--show-current'))
        assert.strictEqual(end.isStopped, repo.filesOf() === 'main')
        isClean(repo)
      }),
    ),
  )

  it.live('of “Stash and switch” leaves the changes in the folder, or the other branch', () =>
    everyMoment(2500, (repo, wait) =>
      Effect.gen(function* () {
        const { git, stopped, text, write } = repo
        for (const name of NAMES) write(name, 'mine\n')
        write('a.txt', 'staged\n')
        git('add', 'a.txt')
        write('new.txt', 'new\n')
        const before = git('status', '--porcelain')
        const end = yield* stopped(to(true), wait)
        assert.strictEqual(end.message, '')
        if (git('branch', '--show-current') === 'feature') {
          assert.strictEqual(repo.filesOf(), 'feature')
          assert.match(git('stash', 'list'), /Before switching to feature$/)
          return isClean(repo)
        }
        assert.isTrue(end.isStopped)
        assert.deepStrictEqual([...NAMES, 'a.txt', 'new.txt'].map(text), [...NAMES.map(() => 'mine'), 'staged', 'new'])
        assert.strictEqual(git('status', '--porcelain'), before)
        assert.strictEqual(git('stash', 'list'), '')
      }),
    ),
  )

  for (const kind of ['fast-forward', 'merge', 'pull', 'pick'] as const)
    it.live(`of a ${kind} leaves all of it or nothing`, () =>
      everyMoment(1800, (repo, wait) =>
        Effect.gen(function* () {
          const { filesOf, git, stopped, text } = repo
          if (kind === 'merge') git('commit', '-q', '--allow-empty', '-m', 'Mine')
          if (kind === 'pull') {
            git('config', 'branch.main.remote', '.')
            git('config', 'branch.main.merge', 'refs/heads/feature')
          }
          const pick: SlowAction = { _tag: 'CherryPick', commit: Commit.make(git('rev-parse', 'feature')) }
          const before = git('rev-parse', 'HEAD')
          const end = yield* stopped(kind === 'pull' ? { _tag: 'Pull' } : kind === 'pick' ? pick : update, wait)
          assert.strictEqual(end.message, '')
          assert.strictEqual(filesOf(), git('rev-parse', 'HEAD') === before ? 'main' : 'feature')
          assert.strictEqual(text('a.txt'), 'main')
          // With its way back.
          if (filesOf() === 'feature' && !end.isStopped && kind !== 'pull') assert.strictEqual(end.done.length, 1)
          isClean(repo)
        }),
      ),
    )
})

describe('a Stop', () => {
  test('that comes before it has begun is heard', (repo) =>
    Effect.gen(function* () {
      const end = yield* repo.stopped(to(false), Effect.void)
      assert.isTrue(end.isStopped)
      assert.strictEqual(repo.filesOf(), 'main')
    }))

  test('of a switch that waited for an agent’s commit leaves whole files', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, root, stopped, text, write } = repo
      write('a.txt', 'agent\n')
      beginSlowCommit(root, 0.6)
      const isWriting = Effect.sync(() => NAMES.some((name) => text(name) === 'feature')).pipe(
        Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }),
      )
      const end = yield* stopped(to(false), isWriting)
      assert.strictEqual(end.message, '')
      assert.strictEqual(git('branch', '--show-current'), 'feature')
      assert.strictEqual(filesOf(), 'feature')
      isClean(repo)
    }))

  test('ends a hook at once when git is done with the files, and tells the way back', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped } = repo
      const began = join(root, '.git/began')
      for (const name of ['post-checkout', 'post-merge']) hook(name, 'touch .git/began\nsleep 30')
      git('commit', '-q', '--allow-empty', '-m', 'Mine')
      const merged = yield* stopped(update, there(began))
      assert.isBelow(merged.took, AT_ONCE)
      assert.deepStrictEqual([merged.message, merged.done.map(({ _tag }) => _tag)], ['', ['Moved']])
      assert.strictEqual(filesOf(), 'feature')
      isClean(repo)

      git('-c', 'core.hooksPath=/dev/null', 'switch', '-q', '--detach', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'Loose')
      const loose = git('rev-parse', 'HEAD')
      rmSync(began)
      const switched = yield* stopped(to(false), there(began))
      assert.isBelow(switched.took, AT_ONCE)
      assert.deepStrictEqual(switched.done, [{ _tag: 'Done', way: { _tag: 'Loose', commit: Commit.make(loose) } }])
      isClean(repo)
    }))

  test('ends a hook before the commit of a merge at once, and takes the merge out again', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped } = repo
      hook('pre-merge-commit', 'touch .git/began\nsleep 30')
      git('commit', '-q', '--allow-empty', '-m', 'Mine')
      const end = yield* stopped(update, there(join(root, '.git/began')))
      assert.isBelow(end.took, AT_ONCE)
      assert.isTrue(end.isStopped)
      assert.strictEqual(filesOf(), 'main')
      isClean(repo)
    }))

  test('in a hook puts what somebody staged meanwhile in a stash', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped, text, write } = repo
      const meddled = there(join(root, '.git/began')).pipe(
        Effect.andThen(
          Effect.sync(() => {
            write('agent.txt', 'agent\n')
            write('a.txt', 'agent\n')
            write('f0.txt', 'agent\n')
            git('add', 'agent.txt', 'a.txt')
          }),
        ),
      )
      const pick: SlowAction = { _tag: 'CherryPick', commit: Commit.make(git('rev-parse', 'feature')) }
      git('commit', '-q', '--allow-empty', '-m', 'Mine')
      for (const [action, name, stash] of [
        [update, 'pre-merge-commit', 'Before aborting the merge'],
        [pick, 'prepare-commit-msg', 'Before aborting the cherry-pick'],
      ] as const) {
        hook(name, 'touch .git/began\nsleep 30')
        const end = yield* stopped(action, meddled)
        assert.strictEqual(end.message, `Your changes are in the stash “${stash}”.`)
        for (const path of ['agent.txt', 'a.txt', 'f0.txt'])
          assert.strictEqual(git('show', `stash@{0}:${path}`), 'agent')
        assert.strictEqual(filesOf(), 'main')
        assert.strictEqual(text('a.txt'), 'main')
        isClean(repo)
        rmSync(join(root, '.git/began'))
      }
    }))

  test('in a hook after the commit of a pick or a revert ends that as well, and it can be undone', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped } = repo
      const began = join(root, '.git/began')
      const old = Commit.make(git('rev-parse', 'HEAD'))
      const commit = Commit.make(git('rev-parse', 'feature'))
      for (const _tag of ['CherryPick', 'Revert'] as const) {
        const [before, after] = _tag === 'Revert' ? ['feature', 'main'] : ['main', 'feature']
        if (_tag === 'Revert') git('-c', 'filter.slow.smudge=cat', 'merge', '-q', '--ff-only', 'feature')
        const from = _tag === 'Revert' ? commit : old
        hook('post-commit', 'touch .git/began\nsleep 30')
        const end = yield* stopped({ _tag, commit }, there(began))
        assert.isBelow(end.took, AT_ONCE)
        assert.strictEqual(filesOf(), after)
        isClean(repo)
        const tip = Commit.make(git('rev-parse', 'HEAD'))
        const way = { _tag: 'Tip', branch: 'main', from: tip, to: from, files: true } as const
        assert.deepStrictEqual(end.done, [{ _tag: 'Done', way }])
        const back = yield* stopped({ _tag: 'GoBack', way }, Effect.sleep(3_000))
        assert.strictEqual(back.message, '')
        assert.strictEqual(filesOf(), before)
        rmSync(began)
      }
    }))

  test('ends the hook of a pick at once, also after an earlier unstash', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped, write } = repo
      write('a.txt', 'mine\n')
      git('stash', 'push', '-qm', 'Mine')
      git('stash', 'pop', '-q')
      assert.isTrue(existsSync(join(root, '.git/AUTO_MERGE')))
      hook('prepare-commit-msg', 'touch .git/began\nsleep 30')
      const pick: SlowAction = { _tag: 'CherryPick', commit: Commit.make(git('rev-parse', 'feature')) }
      const end = yield* stopped(pick, there(join(root, '.git/began')))
      assert.isBelow(end.took, AT_ONCE)
      assert.isTrue(end.isStopped)
      assert.strictEqual(filesOf(), 'main')
      assert.strictEqual(git('status', '--porcelain'), 'M a.txt')
      assert.isFalse(existsSync(join(root, '.git/CHERRY_PICK_HEAD')))
    }))

  test('of a rebase leaves whole files, and an abort brings all back', () =>
    everyMoment(3000, (repo, wait) =>
      Effect.gen(function* () {
        const { filesOf, git, root, stopped, text, write } = repo
        const OWN = Array.from({ length: 12 }, (_, index) => `f-own${index}.txt`)
        for (const half of [OWN.slice(0, 6), OWN.slice(6)]) {
          for (const name of half) write(name, 'own\n')
          git('add', '.')
          git('commit', '-qm', 'Own')
        }
        const before = git('rev-parse', 'HEAD')
        const end = yield* stopped({ _tag: 'Update', base: 'feature', how: 'rebase' }, wait)
        assert.strictEqual(end.message, '')
        filesOf()
        assert.isFalse(existsSync(join(root, '.git/index.lock')))
        assert.notInclude(git('status', '--porcelain'), '??')
        if (existsSync(join(root, '.git/rebase-merge'))) {
          git('config', 'filter.slow.smudge', 'cat')
          yield* Stream.runDrain(runAction(root, { _tag: 'Abort' }))
          assert.strictEqual(git('rev-parse', 'HEAD'), before)
          assert.strictEqual(filesOf(), 'main')
        }
        assert.deepStrictEqual(new Set(OWN.map(text)), new Set(['own']))
        assert.strictEqual(git('stash', 'list'), '')
        isClean(repo)
      }),
    ))

  test('ends a hook of a rebase at once, and an abort brings all back', (repo) =>
    Effect.gen(function* () {
      const { filesOf, git, hook, root, stopped, write } = repo
      write('own.txt', 'own\n')
      git('add', '.')
      git('commit', '-qm', 'Own')
      const began = join(root, '.git/began')
      for (const name of ['pre-rebase', 'post-checkout', 'prepare-commit-msg']) {
        hook(name, 'touch .git/began\nsleep 30')
        const end = yield* stopped({ _tag: 'Update', base: 'feature', how: 'rebase' }, there(began))
        assert.isBelow(end.took, AT_ONCE, name)
        assert.isTrue(end.isStopped, name)
        filesOf()
        rmSync(join(root, '.git/hooks', name))
        rmSync(began)
        if (existsSync(join(root, '.git/rebase-merge'))) yield* Stream.runDrain(runAction(root, { _tag: 'Abort' }))
        assert.strictEqual(filesOf(), 'main', name)
        assert.strictEqual(git('stash', 'list'), '', name)
        isClean(repo)
      }
      // By then all is done.
      hook('post-rewrite', 'touch .git/began\nsleep 30')
      const end = yield* stopped({ _tag: 'Update', base: 'feature', how: 'rebase' }, there(began))
      assert.isBelow(end.took, AT_ONCE)
      assert.deepStrictEqual([end.message, end.done.map(({ _tag }) => _tag)], ['', ['Moved']])
      assert.strictEqual(git('branch', '--show-current'), 'main')
      assert.strictEqual(filesOf(), 'feature')
      assert.isFalse(existsSync(join(root, '.git/rebase-merge')))
      isClean(repo)
    }))

  test('of a stash lets all of it get there, and all of it come back', ({ filesOf, git, root, stopped, text, write }) =>
    Effect.gen(function* () {
      for (const name of NAMES) write(name, 'mine\n')
      const isStashed = there(join(root, '.git/refs/stash'))
      const put = yield* stopped({ _tag: 'Stash', name: 'Mine' }, isStashed)
      assert.strictEqual(put.message, '')
      assert.strictEqual(filesOf(), 'main')
      const commit = Commit.make(git('rev-parse', 'stash@{0}'))
      const isComing = Effect.sync(() => NAMES.some((name) => text(name) === 'mine')).pipe(
        Effect.repeat({ until: (is) => is, schedule: Schedule.spaced('20 millis') }),
      )
      const back = yield* stopped({ _tag: 'Unstash', commit, drop: true }, isComing)
      assert.strictEqual(back.message, '')
      assert.strictEqual(filesOf(), 'mine')
      assert.strictEqual(git('stash', 'list'), '')
    }))

  test('names the stash when what was put there can’t come back', ({ git, root, stopped, text, write }) =>
    Effect.gen(function* () {
      for (const name of NAMES) write(name, 'mine\n')
      const meddled = there(join(root, '.git/refs/stash')).pipe(
        Effect.andThen(Effect.sleep(200)),
        // An agent, once git is past this file.
        Effect.andThen(
          Effect.sync(() => {
            git('config', 'filter.slow.smudge', 'cat')
            write('a.txt', 'agent\n')
            write('new.txt', 'agent\n')
          }),
        ),
      )
      write('a.txt', 'mine\n')
      write('new.txt', 'mine\n')
      const end = yield* stopped(to(true), meddled)
      assert.strictEqual(git('branch', '--show-current'), 'main')
      assert.include(end.message, 'Your changes are in the stash “Before switching to feature”.')
      assert.match(git('stash', 'list'), /Before switching to feature$/)
      assert.strictEqual(text('a.txt'), 'agent')
    }))

  test('that git doesn’t follow in time says that it is halfway, and where the changes are', ({ git, root, write }) =>
    Effect.gen(function* () {
      const begun = join(root, '.git/begun')
      /** The next git hangs in the first file that it writes. */
      const hang = () => {
        rmSync(begun, { force: true })
        git('config', 'filter.slow.smudge', 'touch .git/begun; sleep 30; cat')
      }
      hang()
      const impatient = Effect.provideService(Stopping, {
        takeOver: Effect.void,
        asked: Effect.void,
        givenUp: Effect.repeat(Effect.sleep('20 millis'), { until: () => existsSync(begun) }),
      })
      const why = <A>(events: Stream.Stream<A, unknown, Exec | Desktop>) =>
        Effect.map(Effect.exit(Stream.runDrain(events)).pipe(impatient), (exit) => {
          assert(Exit.isFailure(exit))
          return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
        })
      const half = 'Stopped halfway. Some files are already those of feature.'
      assert.strictEqual(
        yield* why(runBranchAction(root, { _tag: 'Switch', name: 'feature', isRemote: false, stash: false })),
        half,
      )
      git('config', 'filter.slow.smudge', 'cat')
      git('reset', '-q', '--hard')
      git('clean', '-fdq')
      hang()
      assert.strictEqual(yield* why(runAction(root, { _tag: 'Update', base: 'feature', how: 'merge' })), half)
      git('config', 'filter.slow.smudge', 'cat')
      git('reset', '-q', '--hard')
      git('clean', '-fdq')
      write('a.txt', 'mine\n')
      git('config', 'merge.autoStash', 'true')
      git('config', 'branch.main.remote', '.')
      git('config', 'branch.main.merge', 'refs/heads/feature')
      hang()
      assert.include(yield* why(runAction(root, { _tag: 'Pull' })), 'Your changes are in the stash “autostash”.')
      assert.strictEqual(git('show', 'stash@{0}:a.txt'), 'mine')
    }))
})

/** The same numbers for the same seed. */
const dice = (seed: number) => {
  let a = seed
  return (below: number) => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % below
  }
}

const HOOKS = ['', '', 'sleep 1', 'exit 1'] as const
const USED = ['Switch', 'Stash and switch', 'New branch', 'Update', 'Pull', 'Pick', 'Stash', 'Unstash', 'Undo'] as const
/** One step with random changes of the user's own, hooks and speed, and a Stop at a random moment. */
const play = Effect.fnUntraced(function* (repo: Repo, seed: number, told: Array<string>) {
  const { git, hook, root, stopped, text, write } = repo
  const roll = dice(seed)
  const pick = <A>(all: ReadonlyArray<A>) => all[roll(all.length)] as A
  const name = pick(USED)
  const isStash = name === 'Stash and switch' || (name === 'New branch' && roll(2) === 0)
  if (roll(2) === 0) {
    write('own.txt', 'main\n')
    git('add', '.')
    git('commit', '-qm', 'Own')
  }
  const isMerge = name === 'Update' || name === 'Undo'
  // These refuse to begin with changes, except in new files.
  const PLACES = isMerge ? ['new.txt'] : ['a.txt', 'a.txt', 'new.txt', 'added.txt', ...NAMES.slice(0, 3)]
  const paths = Array.from({ length: roll(5) }, () => pick(PLACES))
  for (const [index, path] of paths.entries()) {
    write(path, `mine${index}\n`)
    if (!isMerge && roll(3) === 0) git('add', path)
  }
  const head = () => git('rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD')
  const files = [...NAMES, 'a.txt', 'new.txt', 'added.txt']
  const look = () => ({ head: head(), status: git('status', '--porcelain'), files: files.map(text) })
  const stashed = () => git('stash', 'list', '--format=%gs')
  const from = Commit.make(git('rev-parse', 'HEAD'))
  if (name === 'Undo') git('-c', 'filter.slow.smudge=cat', 'merge', '-q', '-m', 'Merged', 'feature')
  if (name === 'Unstash') git('-c', 'filter.slow.smudge=cat', 'stash', 'push', '-qu', '-m', 'Mine')
  const mine = new Set(paths.map((_, index) => `mine${index}`))
  const has = (...args: ReadonlyArray<string>) => tryTo(() => git('grep', '--name-only', ...args, '--') !== '')
  // Also between the marks of a conflict, as after an autostash.
  const isHere = (word: string) => files.some((path) => text(path)?.includes(word)) || has('--cached', '-e', word)
  const isKept = (word: string) => ['stash@{0}', 'stash@{0}^2', 'stash@{0}^3'].some((commit) => has('-e', word, commit))
  const had = [...mine].filter((word) => isHere(word) || isKept(word))
  const cost = roll(80)
  git('config', 'filter.slow.smudge', `sleep ${cost / 1000}; cat`)
  for (const event of ['post-checkout', 'post-merge', 'pre-merge-commit', 'post-index-change']) hook(event, pick(HOOKS))
  if (name === 'Pull') {
    git('config', 'branch.main.remote', '.')
    git('config', 'branch.main.merge', 'refs/heads/feature')
    git('config', 'merge.autoStash', pick(['true', 'false']))
  }
  const start = { _tag: 'At', commit: Commit.make(git('rev-parse', 'feature')) } as const
  const actions: Readonly<Record<(typeof USED)[number], () => SlowAction>> = {
    Switch: () => to(false),
    'Stash and switch': () => to(true),
    'New branch': () => ({ _tag: 'NewBranch', name: 'new', start, stash: isStash }),
    Update: () => update,
    Pull: () => ({ _tag: 'Pull' }),
    Pick: () => ({ _tag: 'CherryPick', commit: start.commit }),
    Stash: () => ({ _tag: 'Stash', name: 'Mine' }),
    Unstash: () => ({ _tag: 'Unstash', commit: Commit.make(git('rev-parse', 'stash@{0}')), drop: roll(2) === 0 }),
    Undo: () => {
      const tip = Commit.make(git('rev-parse', 'HEAD'))
      return { _tag: 'GoBack', way: { _tag: 'Tip', branch: 'main', from: tip, to: from, files: true } }
    },
  }
  if (name === 'Unstash' && stashed() === '') return
  const action = actions[name]()
  const before = look()
  const wait = roll(500 + cost * 40)
  told.push(`${name}${isStash ? ' with a stash' : ''}, stopped after ${wait} ms, ${cost} ms for a file`, before.status)
  const end = yield* stopped(action, Effect.sleep(wait))
  const now = look()
  told.push(`message: ${end.message}`, now.head, now.status, stashed())

  assert.isFalse(existsSync(join(root, '.git/index.lock')))
  assert.notInclude(end.message, 'halfway')
  const isThere = now.head !== before.head
  // Left there on purpose, or said.
  const mayBeKept = name === 'Stash' || name === 'Unstash' || (isStash && isThere) || end.message.includes('“')
  const lost = had.filter((word) => !isHere(word) && !(mayBeKept && isKept(word)))
  assert.deepStrictEqual(lost, [])
  if (name === 'Stash' || name === 'Unstash') {
    if (stashed() === 'On main: Mine' && name === 'Stash') assert.strictEqual(now.status, '')
    return
  }
  // The hook said no, and git waits for the user.
  if (end.message.includes('Not committing merge')) return
  // Git itself forgets what was staged there.
  if (end.message.includes('Applied autostash')) return assert.deepStrictEqual(now.files, before.files)
  if (!isThere) return assert.deepStrictEqual(now, before)
  const changed = now.status.split('\n').filter(Boolean)
  assert.deepStrictEqual(
    changed.filter((line) => !paths.includes(line.replace(/^.{0,2} /, ''))),
    [],
    'half of another commit',
  )
})
const tryTo = (look: () => boolean) => {
  try {
    return look()
  } catch {
    return false
  }
}
describe('a Stop at random', () => {
  const SEEDS = (process.env.SEEDS ?? '1 2 3 4 5 6 7 8 9 10 11 12').split(' ').map(Number)
  for (const seed of SEEDS)
    test(`loses nothing (${seed})`, (repo) =>
      Effect.gen(function* () {
        const told: Array<string> = []
        const exit = yield* Effect.exit(play(repo, seed, told))
        if (Exit.isFailure(exit)) assert.fail(`${told.join('\n')}\n${Cause.pretty(exit.cause)}`)
      }))
})
