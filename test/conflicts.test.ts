import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Layer, type Scope, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { runBranchAction } from '../src/backend/git/branches.ts'
import { readChanges } from '../src/backend/git/changes.ts'
import { readConflict, saveConflict } from '../src/backend/git/conflicts.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { FileVersion, NO_STYLE } from '../src/shared/rpc/files.ts'
import { Commit, type GitAction, type Repository, type Shown, type WayBack } from '../src/shared/rpc/git.ts'
import { slowCommitInFetch } from './slowAgent.ts'

const trashed: Array<string> = []
const Tools = Layer.mergeAll(
  // An editor would wait for ever.
  Exec.layer.pipe(
    Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ ...process.env, GIT_EDITOR: 'false' } as Env))),
  ),
  Layer.succeed(Desktop, {
    trash: (path) =>
      Effect.sync(() => {
        trashed.push(readFileSync(path, 'utf8'))
        rmSync(path)
      }),
    reveal: () => Effect.void,
    open: () => Effect.void,
  }),
)

/** A clone on `main`, whose server has a commit that it hasn't fetched, and a branch `feature` that differs. */
const setup = Effect.gen(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'conflicts-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const root = join(folder, 'shop')
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
  /** For what stops halfway. */
  const tryTo = (...args: ReadonlyArray<string>) => {
    try {
      execFileSync('git', args, { cwd: root, stdio: 'ignore' })
    } catch {}
  }
  const write = (path: string, content: string) => writeFileSync(join(root, path), content)
  const text = (path: string) => readFileSync(join(root, path), 'utf8')
  const commit = (message: string, files: Readonly<Record<string, string | null>>) => {
    for (const [path, content] of Object.entries(files))
      content === null ? rmSync(join(root, path)) : write(path, content)
    git('add', '-A')
    git('commit', '-qm', message)
    return git('rev-parse', 'HEAD')
  }
  execFileSync('git', ['init', '-qb', 'main', root])
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@e')
  commit('First', { 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'x\n', 'picture.bin': 'a\0b', 'other.txt': 'o\n' })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(folder, 'server.git')])
  git('remote', 'add', 'origin', join(folder, 'server.git'))
  git('push', '-q', 'origin', 'main')
  git('checkout', '-qb', 'feature')
  const read = Effect.gen(function* () {
    const changes = yield* readChanges(root, 'origin/main', 'uncommitted')
    assert(changes._tag === 'Repository')
    return changes as Repository
  })
  const run = (action: GitAction) => Stream.runDrain(runAction(root, action))
  /** What it finished, and how to take it back. */
  const moved = (action: GitAction) =>
    Effect.map(Stream.runCollect(runAction(root, action)), (events) => events.find((event) => event._tag === 'Moved'))
  const goBack = (way: WayBack) => Stream.runDrain(runBranchAction(root, { _tag: 'GoBack', way }))
  const refusal = (action: GitAction) =>
    Effect.map(Effect.exit(run(action)), (exit) => {
      assert(Exit.isFailure(exit))
      return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
    })
  /** Somebody else's work on `main`, only on the server. */
  const theirs = (files: Readonly<Record<string, string | null>>) => {
    git('checkout', '-q', '--detach', 'origin/main')
    const made = commit('Theirs', files)
    git('push', '-q', 'origin', 'HEAD:main')
    git('update-ref', 'refs/remotes/origin/main', `${made}^`)
    git('checkout', '-q', 'feature')
  }
  return { folder, root, git, tryTo, write, text, commit, read, run, moved, goBack, refusal, theirs }
})
const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | Desktop | Scope.Scope>,
) => it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)))

describe('updating a branch', () => {
  test('stops at a conflict that git solved from memory, and goes on from there', ({
    commit,
    git,
    read,
    run,
    text,
    theirs,
    tryTo,
    write,
  }) =>
    Effect.gen(function* () {
      theirs({ 'a.txt': 'one\nTHEIRS\nthree\n' })
      const tip = commit('Mine', { 'a.txt': 'one\nMINE\nthree\n' })
      git('fetch', '-q')
      git('config', 'rerere.enabled', 'true')
      git('config', 'rerere.autoupdate', 'true')
      const solved = 'one\nBOTH\nthree\n'
      tryTo('merge', 'origin/main')
      write('a.txt', solved)
      git('add', 'a.txt')
      git('commit', '-qm', 'Solved')
      for (const how of ['merge', 'rebase'] as const) {
        git('reset', '-q', '--hard', tip)
        yield* run({ _tag: 'Update', base: 'origin/main', how })
        const { conflicts, stopped } = yield* read
        assert.deepStrictEqual([stopped?.kind, conflicts], [how, ['a.txt']])
        assert.strictEqual(text('a.txt'), solved)
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        yield* run({ _tag: 'Continue' })
        assert.isNull((yield* read).stopped)
        assert.strictEqual(git('show', 'HEAD:a.txt'), solved.trim())
      }
    }))
  test('is undone back to what an agent committed during the fetch', ({ commit, git, moved, root, theirs }) =>
    Effect.gen(function* () {
      theirs({ 'theirs.txt': 'theirs\n' })
      commit('Mine', { 'b.txt': 'mine\n' })
      slowCommitInFetch(root, 0.6)
      const way = (yield* moved({ _tag: 'Update', base: 'origin/main', how: 'merge' }))?.way
      assert(way?._tag === 'Tip')
      assert.strictEqual(git('log', '-1', '--format=%s', way.to), 'Agent work')
    }))
  test('is refused when it would replace a file that git ignores', ({
    commit,
    git,
    moved,
    refusal,
    text,
    theirs,
    write,
  }) =>
    Effect.gen(function* () {
      theirs({ '.env': 'example\n' })
      commit('Mine', { '.gitignore': '.env\n' })
      write('.env', 'mine\n')
      const tip = git('rev-parse', 'HEAD')
      for (const how of ['merge', 'rebase'] as const)
        assert.match(yield* refusal({ _tag: 'Update', base: 'origin/main', how }), /overwrite \.env/)
      git('reset', '-q', '--hard', 'HEAD~1')
      // Also when it only goes forward.
      write('.git/info/exclude', '.env\n')
      assert.match(yield* refusal({ _tag: 'Update', base: 'origin/main', how: 'merge' }), /overwrite \.env/)
      assert.strictEqual(text('.env'), 'mine\n')

      // What the branch itself took out of git stays, whatever main has. Only a rebase would write it for a while.
      git('reset', '-q', '--hard', tip)
      git('add', '-f', '.env')
      commit('By mistake', {})
      git('switch', '-qc', 'local')
      commit('Other', { 'other.txt': 'theirs\n' })
      git('switch', '-q', 'feature')
      git('rm', '-q', '--cached', '.env')
      commit('Taken out', {})
      write('.env', 'newer\n')
      assert.match(yield* refusal({ _tag: 'Update', base: 'local', how: 'rebase' }), /overwrite \.env/)
      assert.isDefined(yield* moved({ _tag: 'Update', base: 'local', how: 'merge' }))
      assert.strictEqual(text('.env'), 'newer\n')
    }))

  test('by rebase is refused over a file that git only ignored in a commit it passes', (repo) =>
    Effect.gen(function* () {
      const { commit, git, refusal, text, theirs, write } = repo
      theirs({ 'their.txt': 'x\n', '.gitignore': '.env\n' })
      commit('Keys', { '.env': 'example\n' })
      const tip = commit('Taken out', { '.env': null })
      write('.env', 'MINE\n')
      assert.match(yield* refusal({ _tag: 'Update', base: 'origin/main', how: 'rebase' }), /overwrite \.env/)
      assert.deepStrictEqual([text('.env'), git('rev-parse', 'feature')], ['MINE\n', tip])
    }))
  test('by rebase is refused when only an older commit of its own has a file that git ignores', (repo) =>
    Effect.gen(function* () {
      const { commit, git, refusal, text, theirs, write } = repo
      theirs({ 'other.txt': 'theirs\n' })
      commit('By mistake', { '.env': 'old\n' })
      const tip = commit('Taken out', { '.env': null, '.gitignore': '.env\n' })
      write('.env', 'newer\n')
      assert.match(yield* refusal({ _tag: 'Update', base: 'origin/main', how: 'rebase' }), /overwrite \.env/)
      assert.deepStrictEqual([text('.env'), git('rev-parse', 'feature')], ['newer\n', tip])
    }))

  it.effect('are all listed when git finds them while the files are being read', () =>
    Effect.gen(function* () {
      const { commit, git, read, root, tryTo, write } = yield* setup
      commit('Mine', { 'a.txt': 'mine\n', 'gone.txt': 'more\n' })
      git('checkout', '-q', 'main')
      commit('Theirs', { 'a.txt': 'theirs\n', 'gone.txt': null })
      const exec = yield* Exec
      // Git writes the files first, and then what it knows about them.
      write('gone.txt', 'more\n')
      let isFirst = true
      const changes = yield* read.pipe(
        Effect.provideService(Exec, {
          ...exec,
          run: (command, args, options) =>
            exec.run(command, args, options).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (!isFirst || !args.includes('status')) return
                  isFirst = false
                  rmSync(join(root, 'gone.txt'))
                  tryTo('merge', 'feature')
                }),
              ),
            ),
        }),
      )
      assert.deepStrictEqual(changes.conflicts, ['a.txt', 'gone.txt'])
      assert.strictEqual(changes.stopped?.kind, 'merge')
    }).pipe(Effect.scoped, Effect.provide(Tools)),
  )

  test('fetches and merges, or rebases', ({ commit, git, read, run, text, theirs }) =>
    Effect.gen(function* () {
      commit('Mine', { 'other.txt': 'mine\n' })
      theirs({ 'a.txt': 'ONE\ntwo\nthree\n' })
      assert.strictEqual((yield* read).base?.behind, 0)
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'merge' })
      assert.strictEqual(text('a.txt'), 'ONE\ntwo\nthree\n')
      assert.strictEqual(git('rev-list', '--count', '--merges', 'HEAD'), '1')
      assert.strictEqual(git('log', '-1', '--format=%s'), "Merge remote-tracking branch 'origin/main' into feature")
      assert.strictEqual((yield* read).stopped, null)

      theirs({ 'gone.txt': 'y\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      assert.strictEqual(git('rev-list', '--count', '--merges', 'HEAD'), '0')
      assert.deepStrictEqual((yield* read).base, { from: 'origin/main', ahead: 1, behind: 0 })
    }))

  test('is refused with changes, without a branch and for what is no branch', ({ git, refusal, theirs, write }) =>
    Effect.gen(function* () {
      const update = (base = 'origin/main') => refusal({ _tag: 'Update', base, how: 'merge' })
      theirs({ 'a.txt': 'x\n' })
      write('other.txt', 'changed\n')
      assert.include(yield* update(), 'Commit or stash')
      git('checkout', '-q', '.')
      for (const base of ['--upload-pack=touch x', 'origin/nope', '../main'])
        assert.include(yield* update(base), 'no branch')
      git('checkout', '-q', '--detach')
      assert.include(yield* update(), 'branch first')
    }))

  test('stops at conflicts without failing, and continues', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, refusal, root, run, text, theirs } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'merge' })
      const none = { commit: null, step: null }
      assert.deepStrictEqual((yield* read).stopped, {
        ...{ kind: 'merge', current: 'feature', incoming: 'origin/main' },
        ...none,
      })
      assert.include(yield* refusal({ _tag: 'Continue' }), 'a.txt')
      assert.include(yield* refusal({ _tag: 'Update', base: 'origin/main', how: 'merge' }), 'going on')
      const conflict = yield* readConflict(root, 'a.txt')
      assert(conflict._tag === 'Text')
      assert.match(conflict.text, /^one\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> /)
      const saved = yield* saveConflict(root, 'a.txt', 'one\nboth\nthree\n', conflict.version, NO_STYLE)
      assert(saved._tag === 'Saved')
      // By which the window knows that the text it had is older.
      const again = yield* readConflict(root, 'a.txt')
      assert(again._tag === 'Text')
      assert.deepStrictEqual([again.writeNumber, again.writeNumber > conflict.writeNumber], [saved.writeNumber, true])
      // Not on top of what somebody else made of it.
      const late = yield* saveConflict(root, 'a.txt', 'late\n', conflict.version, NO_STYLE)
      assert.strictEqual(late._tag, 'Changed')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      assert.deepStrictEqual(yield* readConflict(root, 'a.txt'), { _tag: 'Solved' })
      // An agent may stage it while the user is still typing.
      assert.strictEqual(
        (yield* saveConflict(root, 'a.txt', 'one\nall\nthree\n', saved.version, NO_STYLE))._tag,
        'Saved',
      )
      assert.strictEqual(text('a.txt'), 'one\nall\nthree\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      assert.strictEqual((yield* read).stopped?.kind, 'merge')
      yield* run({ _tag: 'Continue' })
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(text('a.txt'), 'one\nall\nthree\n')
      assert.strictEqual(git('rev-list', '--count', '--merges', 'HEAD'), '1')
      assert.include(yield* refusal({ _tag: 'Continue' }), 'nothing to continue')
    }))

  test('says in a rebase whose side is whose, commit by commit, and goes back', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      const last = commit('Mine too', { 'a.txt': 'one\nmine too\nthree\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      const { branch, stopped } = yield* read
      assert.strictEqual(branch, null)
      assert.deepInclude(stopped, { kind: 'rebase', current: 'origin/main', incoming: 'feature' })
      assert.deepStrictEqual([stopped?.step, stopped?.commit?.subject], [{ at: 1, of: 2 }, 'Mine'])
      write('a.txt', 'one\nsolved\nthree\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Continue' })
      assert.deepStrictEqual((yield* read).stopped?.step, { at: 2, of: 2 })
      yield* run({ _tag: 'Abort' })
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(git('rev-parse', 'feature'), last)
      assert.strictEqual(text('a.txt'), 'one\nmine too\nthree\n')
    }))

  test('offers the way back to what was committed during a rebase that is aborted', (repo) =>
    Effect.gen(function* () {
      const { commit, git, goBack, moved, read, root, run, text, theirs, write } = repo
      commit('Mine', { 'mine.txt': 'm\n' })
      const last = commit('Mine too', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      const begin = run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      yield* begin
      // Nothing but what git repeated.
      assert.isUndefined(yield* moved({ _tag: 'Abort' }))

      yield* begin
      commit('Solved', { 'a.txt': 'one\nsolved\nthree\n' })
      const work = commit('More', { 'new.txt': 'new\n' })
      const event = yield* moved({ _tag: 'Abort' })
      assert.strictEqual(git('rev-parse', 'feature'), last)
      assert.isFalse(existsSync(join(root, 'new.txt')))
      assert(event?._tag === 'Moved')
      assert.deepStrictEqual(event.way, { _tag: 'Loose', commit: Commit.make(work) })
      yield* goBack(event.way)
      assert.deepStrictEqual([git('rev-parse', 'HEAD'), text('new.txt')], [work, 'new\n'])

      // Not when a branch has it.
      git('switch', '-q', 'feature')
      yield* begin
      write('a.txt', 'one\nsolved\nthree\n')
      commit('More', {})
      git('branch', 'kept')
      assert.isUndefined(yield* moved({ _tag: 'Abort' }))
      assert.isNull((yield* read).stopped)
    }))

  test('is neither aborted nor continued over a file that git ignores', (repo) =>
    Effect.gen(function* () {
      const { commit, read, refusal, root, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      commit('Keys', { '.env': 'example\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n', '.gitignore': '.env\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      write('.env', 'mine\n')
      assert.include(yield* refusal({ _tag: 'Abort' }), 'overwrite .env')
      write('a.txt', 'solved\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      assert.include(yield* refusal({ _tag: 'Continue' }), 'overwrite .env')
      assert.strictEqual(text('.env'), 'mine\n')
      assert.deepStrictEqual((yield* read).stopped?.step, { at: 1, of: 2 })
      rmSync(join(root, '.env'))

      // One that git itself refuses to replace, but only after others went to the stashes.
      rmSync(join(root, 'other.txt'))
      mkdirSync(join(root, 'other.txt'))
      write('other.txt/mine', 'mine\n')
      write('gone.txt', 'edited\n')
      const status = () => repo.git('status', '--porcelain') + repo.git('stash', 'list')
      const before = status()
      assert.include(yield* refusal({ _tag: 'Abort' }), 'overwrite other.txt/mine')
      assert.strictEqual(status(), before)
      rmSync(join(root, 'other.txt'), { recursive: true })
      yield* run({ _tag: 'Abort' })
      assert.strictEqual(text('.env'), 'example\n')
    }))

  for (const kind of ['merge', 'rebase', 'cherry-pick', 'revert'] as const) {
    test(`a ${kind} is only aborted over a file that git ignores when that has the same in it`, (repo) =>
      Effect.gen(function* () {
        const { commit, git, read, refusal, run, text, tryTo, write } = repo
        const before = { 'a.txt': 'before\n' }
        commit('Start', { ...before, '.env': 'example\n' })
        git('checkout', '-qb', 'theirs')
        commit('Theirs', { 'a.txt': 'theirs\n', '.env': null, '.gitignore': '.env\n' })
        // A revert of this one takes the file out as well.
        git('checkout', '-qb', 'reverse', 'HEAD^')
        git('rm', '-q', '.env')
        commit('Without', { ...before, '.gitignore': '.env\n' })
        git('checkout', 'HEAD^', '--', '.env')
        git('rm', '-q', '--cached', '.gitignore')
        rmSync(join(repo.root, '.gitignore'))
        commit('With', { 'a.txt': 'theirs\n' })
        git('checkout', '-q', 'feature')
        const mine = commit('Mine', { 'a.txt': 'mine\n' })
        tryTo(kind, kind === 'revert' ? 'reverse' : 'theirs')
        const state = () => git('status', '--porcelain') + git('stash', 'list')
        const stopped = state()
        assert.isFalse(existsSync(join(repo.root, '.env')))

        write('.env', 'mine\n')
        assert.strictEqual(yield* refusal({ _tag: 'Abort' }), 'This would overwrite .env. Move your own away first.')
        assert.deepStrictEqual([text('.env'), state()], ['mine\n', stopped])

        write('.env', 'example\n')
        yield* run({ _tag: 'Abort' })
        assert.isNull((yield* read).stopped)
        assert.deepStrictEqual([git('rev-parse', 'HEAD'), text('.env'), state()], [mine, 'example\n', ''])
      }))
  }

  test('puts what was taken out of git meanwhile in a stash when it is aborted, but nothing ignored', (repo) =>
    Effect.gen(function* () {
      const { commit, git, refusal, run, text, tryTo, write } = repo
      git('checkout', '-qb', 'theirs')
      commit('Theirs', { 'a.txt': 'theirs\n' })
      git('checkout', '-q', 'feature')
      commit('Mine', { 'a.txt': 'mine\n' })
      tryTo('merge', 'theirs')
      git('rm', '-q', '--cached', 'other.txt')
      write('other.txt', 'later\n')
      write('.git/info/exclude', 'other.txt\n')
      assert.include(yield* refusal({ _tag: 'Abort' }), 'overwrite other.txt')
      assert.deepStrictEqual([text('other.txt'), git('stash', 'list')], ['later\n', ''])
      write('.git/info/exclude', '')
      yield* run({ _tag: 'Abort' })
      assert.deepStrictEqual([text('other.txt'), git('show', 'stash:other.txt')], ['o\n', 'later'])
    }))

  test('is not aborted over an ignored file next to a staged one, both in place of a file', (repo) =>
    Effect.gen(function* () {
      const { commit, git, refusal, root, text, tryTo, write } = repo
      commit('Theirs', { 'a.txt': 'theirs\n', '.gitignore': 'secret\n' })
      git('checkout', '-qB', 'mine', 'main')
      commit('Mine', { 'a.txt': 'mine\n', '.gitignore': 'secret\n' })
      tryTo('merge', 'feature')
      rmSync(join(root, 'other.txt'))
      mkdirSync(join(root, 'other.txt'))
      write('other.txt/index', 'mine\n')
      git('add', 'other.txt')
      write('other.txt/secret', 'mine\n')
      assert.include(yield* refusal({ _tag: 'Abort' }), 'overwrite other.txt/secret')
      assert.deepStrictEqual([text('other.txt/secret'), git('stash', 'list')], ['mine\n', ''])
    }))

  test('goes on over an ignored file that only commits of the base had', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      git('checkout', '-q', 'main')
      commit('By mistake', { '.env': 'example\n' })
      commit('Taken out', { '.env': null, '.gitignore': '.env\n' })
      git('push', '-q', 'origin', 'main')
      git('checkout', '-q', 'feature')
      git('merge', '-q', '--no-edit', 'main')
      const last = commit('More', { 'more.txt': 'more\n' })
      write('.env', 'mine\n')
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      assert.strictEqual((yield* read).stopped?.kind, 'rebase')
      write('a.txt', 'solved\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Continue' })
      assert.isNull((yield* read).stopped)
      assert.notStrictEqual(git('rev-parse', 'feature'), last)
      assert.deepStrictEqual([text('.env'), text('more.txt')], ['mine\n', 'more\n'])
    }))

  for (const how of ['merge', 'apply'])
    test(`by rebase --${how} in a terminal isn’t continued over what a later commit brings back`, (repo) =>
      Effect.gen(function* () {
        const { commit, git, read, refusal, run, text, tryTo, write } = repo
        commit('Mine', { 'a.txt': 'mine\n' })
        commit('Keys', { '.env': 'example\n' })
        // Git repeats even commits that are there already, though not with --apply.
        git('checkout', '-qb', 'target', how === 'merge' ? 'feature' : 'main')
        if (how === 'merge') commit('Taken out', { '.env': null })
        commit('Theirs', { 'a.txt': 'theirs\n', '.gitignore': '.env\n' })
        git('checkout', '-q', 'feature')
        tryTo('rebase', `--${how}`, '--onto', 'target', 'main')
        assert.strictEqual((yield* read).stopped?.kind, 'rebase')
        write('.env', 'mine\n')
        write('a.txt', 'solved\n')
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        assert.include(yield* refusal({ _tag: 'Continue' }), 'overwrite .env')
        assert.strictEqual(text('.env'), 'mine\n')
      }))

  for (const how of ['by the app', 'with a command after each commit'])
    test(`by rebase ${how} isn’t continued over what a merge that it keeps brings back`, (repo) =>
      Effect.gen(function* () {
        const { commit, git, read, refusal, run, text, theirs, tryTo, write } = repo
        git('config', 'rebase.rebaseMerges', 'true')
        git('checkout', '-qb', 'side')
        commit('Keys', { '.env': 'example\n' })
        git('checkout', '-q', 'feature')
        commit('Mine', { 'a.txt': 'mine\n' })
        git('merge', '-q', '--no-edit', 'side')
        theirs({ 'gone.txt': null, '.gitignore': '.env\n', ...(how === 'by the app' ? { 'a.txt': 'theirs\n' } : {}) })
        if (how === 'by the app') {
          yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
          write('a.txt', 'solved\n')
          yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        } else {
          git('fetch', '-q')
          tryTo('rebase', '--exec', 'test -f .env', 'origin/main')
        }
        assert.strictEqual((yield* read).stopped?.kind, 'rebase')
        assert.isFalse(existsSync(join(repo.root, '.env')))
        write('.env', 'mine\n')
        assert.include(yield* refusal({ _tag: 'Continue' }), 'overwrite .env')
        assert.strictEqual(text('.env'), 'mine\n')
      }))

  test('by rebase is not aborted halfway over a file that git doesn’t ignore, even with the same in it', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, refusal, root, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'mine\n' })
      theirs({ 'a.txt': 'theirs\n', 'other.txt': null })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      write('other.txt', 'o\n')
      write('picture.bin', 'mine\0')
      git('add', 'picture.bin')
      assert.include(yield* refusal({ _tag: 'Abort' }), 'This would overwrite other.txt.')
      assert.deepStrictEqual([text('picture.bin'), git('stash', 'list')], ['mine\0', ''])
      rmSync(join(root, 'other.txt'))
      yield* run({ _tag: 'Abort' })
      assert.isNull((yield* read).stopped)
      assert.strictEqual(text('other.txt'), 'o\n')
    }))

  test('is neither merged, stashed nor aborted over changes that git is told not to look at', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, refusal, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'gone.txt': 'theirs\n' })
      git('update-index', '--assume-unchanged', 'gone.txt')
      write('gone.txt', 'mine\n')
      const merge = { _tag: 'Update', base: 'origin/main', how: 'merge' } as const
      assert.include(yield* refusal(merge), 'overwrite gone.txt')
      write('new.txt', 'new\n')
      assert.include(yield* refusal({ _tag: 'Stash', name: '' }), 'overwrite gone.txt')
      assert.strictEqual(git('stash', 'list'), '')
      git('add', '.')
      git('commit', '-qm', 'New')
      git('switch', '-qc', 'base', 'HEAD~2')
      commit('Base', { 'a.txt': 'one\nbase\nthree\n' })
      git('switch', '-q', 'feature')
      yield* run({ _tag: 'Update', base: 'base', how: 'rebase' })
      assert.include(yield* refusal({ _tag: 'Abort' }), 'overwrite gone.txt')
      assert.strictEqual((yield* read).stopped?.kind, 'rebase')
      assert.strictEqual(text('gone.txt'), 'mine\n')
      // Git itself leaves these alone.
      git('update-index', '--no-assume-unchanged', 'gone.txt')
      git('update-index', '--skip-worktree', 'gone.txt')
      yield* run({ _tag: 'Abort' })
      assert.strictEqual(text('gone.txt'), 'mine\n')
    }))

  test('takes no file for changed that was only written again as it was', (repo) =>
    Effect.gen(function* () {
      const { commit, git, refusal, root, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'gone.txt': 'theirs\n' })
      git('update-index', '--assume-unchanged', 'gone.txt', 'other.txt')
      utimesSync(join(root, 'gone.txt'), 1, 1)
      write('a.txt', 'more\n')
      yield* run({ _tag: 'Stash', name: '' })
      assert.strictEqual(text('a.txt'), 'one\nmine\nthree\n')

      // A merge over one of those still fails in git, which then takes back the changes in all the others.
      utimesSync(join(root, 'gone.txt'), 1, 1)
      write('other.txt', 'mine\n')
      const merge = { _tag: 'Update', base: 'origin/main', how: 'merge' } as const
      assert.include(yield* refusal(merge), 'gone.txt')
      assert.strictEqual(text('other.txt'), 'mine\n')
    }))

  test('goes on when a later commit makes a folder of a file that was just staged', (repo) =>
    Effect.gen(function* () {
      const { commit, read, root, run, text, theirs, write } = repo
      commit('File', { 'a.txt': 'one\nmine\nthree\n', util: 'mine\n' })
      rmSync(join(root, 'util'))
      mkdirSync(join(root, 'util'))
      commit('Folder', { 'util/index': 'mine\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      write('a.txt', 'solved\n')
      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Continue' })
      assert.isNull((yield* read).stopped)
      assert.deepStrictEqual([text('a.txt'), text('util/index')], ['solved\n', 'mine\n'])
    }))

  test('offers no way back to a loose commit that it is still at', ({ commit, git, moved, tryTo }) =>
    Effect.gen(function* () {
      const theirs = commit('Theirs', { 'a.txt': 'theirs\n' })
      git('switch', '-q', '--detach', 'main')
      const loose = commit('Loose', { 'a.txt': 'mine\n' })
      for (const step of ['merge', 'cherry-pick']) {
        tryTo(step, theirs)
        assert.isUndefined(yield* moved({ _tag: 'Abort' }))
        assert.strictEqual(git('rev-parse', 'HEAD'), loose)
      }
    }))

  test('is solved with one side outside of a sparse checkout too', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, run, text, theirs } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n', 'gone.txt': null })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n', 'gone.txt': 'y\n' })
      git('sparse-checkout', 'set', '--no-cone', '/*', '!/a.txt', '!/gone.txt')
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'merge' })
      yield* run({ _tag: 'TakeSide', path: 'a.txt', side: 'current' })
      yield* run({ _tag: 'TakeSide', path: 'gone.txt', side: 'current' })
      assert.deepStrictEqual([(yield* read).conflicts, text('a.txt')], [[], 'one\nmine\nthree\n'])
    }))

  test('offers the way back to a commit that aborting a later pick drops', (repo) =>
    Effect.gen(function* () {
      const { commit, git, goBack, moved, tryTo, write } = repo
      git('switch', '-qc', 'theirs')
      const one = commit('One', { 'a.txt': '1\n' })
      const two = commit('Two', { 'a.txt': '2\n' })
      git('switch', '-qc', 'other', 'main')
      commit('Other', { 'other.txt': '1\n' })
      const three = commit('Three', { 'a.txt': '3\n' })
      git('switch', '-q', 'feature')
      // One pick is done when the next one stops.
      tryTo('cherry-pick', one, three)
      assert.isUndefined(yield* moved({ _tag: 'Abort' }))

      // It fails at once, but git goes on to think that it is at it.
      write('a.txt', 'mine\n')
      tryTo('cherry-pick', one, two)
      const work = commit('Mine', {})
      tryTo('cherry-pick', one)
      const event = yield* moved({ _tag: 'Abort' })
      assert.strictEqual(git('rev-parse', 'HEAD'), git('rev-parse', 'main'))
      assert(event?._tag === 'Moved')
      yield* goBack(event.way)
      assert.deepStrictEqual([git('rev-parse', 'HEAD'), git('branch', '--show-current')], [work, 'feature'])
    }))

  test('keeps lines that start with # in the messages of a rebase and a cherry-pick', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, run, theirs, tryTo, write } = repo
      const amend = (message: string) => {
        git('commit', '-q', '--amend', '--cleanup=verbatim', '--author=Other <o@e>', '-m', message)
        return git('rev-parse', 'HEAD')
      }
      const solve = Effect.fnUntraced(function* (content: string) {
        write('a.txt', content)
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        yield* run({ _tag: 'Continue' })
      })
      commit('x', { 'a.txt': 'one\nmine\nthree\n' })
      const first = amend('#123 Fix the thing\n\n#45 also\nbody')
      commit('x', { 'a.txt': 'one\nmine too\nthree\n' })
      const second = amend('#9 Only this')
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      yield* solve('one\nsolved\nthree\n')
      assert.deepStrictEqual((yield* read).stopped?.step, { at: 2, of: 2 })
      yield* solve('one\nsolved too\nthree\n')
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(git('log', '-1', '--format=%an %B', 'HEAD^'), 'Other #123 Fix the thing\n\n#45 also\nbody')
      assert.strictEqual(git('log', '-1', '--format=%an %B'), 'Other #9 Only this')

      git('checkout', '-q', '-B', 'picks', 'origin/main')
      tryTo('cherry-pick', second)
      yield* solve('one\npicked\nthree\n')
      assert.deepStrictEqual([(yield* read).stopped, git('log', '-1', '--format=%B')], [null, '#9 Only this'])

      git('checkout', '-q', '-B', 'picks', 'origin/main')
      tryTo('cherry-pick', first, second)
      yield* solve('one\npicked\nthree\n')
      assert.strictEqual((yield* read).stopped?.kind, 'cherryPick')
      yield* solve('one\npicked too\nthree\n')
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(git('log', '-2', '--format=%s'), '#9 Only this\n#123 Fix the thing')
    }))

  test('puts other changes that were made during a rebase in a stash when it is aborted', (repo) =>
    Effect.gen(function* () {
      const { commit, git, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      const update = run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      yield* update
      write('a.txt', 'half solved\n')
      yield* run({ _tag: 'Abort' })
      assert.strictEqual(git('stash', 'list'), '')

      yield* update
      write('other.txt', 'an agent’s\n')
      write('added.txt', 'new\n')
      write('.git/info/exclude', 'ignored.txt\n')
      write('ignored.txt', 'new\n')
      write('gone again.txt', '')
      git('add', '-f', 'added.txt', 'ignored.txt', 'gone again.txt')
      rmSync(join(repo.root, 'gone again.txt'))
      yield* run({ _tag: 'Abort' })
      assert.strictEqual(text('other.txt'), 'o\n')
      assert.match(git('stash', 'list'), /Before aborting the rebase$/)
      git('stash', 'pop')
      assert.deepStrictEqual(
        [text('other.txt'), text('added.txt'), text('ignored.txt'), text('a.txt')],
        ['an agent’s\n', 'new\n', 'new\n', 'one\nmine\nthree\n'],
      )
    }))

  test('puts what was changed after a conflict was solved and committed in a stash', (repo) =>
    Effect.gen(function* () {
      const { commit, git, run, text, theirs, write } = repo
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      theirs({ 'a.txt': 'one\ntheirs\nthree\n' })
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      write('a.txt', 'one\nsolved\nthree\n')
      git('commit', '-qam', 'Solved')
      write('a.txt', 'one\nsolved\nthree\nmore\n')
      yield* run({ _tag: 'Abort' })
      assert.strictEqual(text('a.txt'), 'one\nmine\nthree\n')
      assert.strictEqual(git('show', 'stash@{0}:a.txt'), 'one\nsolved\nthree\nmore')
    }))

  /** `feature` goes on from `parent`, whose two commits change the same line, and has one of its own. */
  const stack = ({ commit, git }: Effect.Success<typeof setup>) => {
    git('checkout', '-qb', 'parent')
    commit('Parent 1', { 'a.txt': 'one\nfirst\nthree\n' })
    commit('Parent 2', { 'a.txt': 'one\nsecond\nthree\n' })
    git('push', '-q', 'origin', 'parent')
    git('checkout', '-qB', 'feature')
    git('config', 'branch.feature.hearthside-parent', 'parent')
    commit('Mine', { 'a.txt': 'one\nsecond\nmine\n' })
  }
  /** Merges the parent as GitHub's squash does. */
  const squashParent = ({ commit, git }: Effect.Success<typeof setup>) => {
    git('checkout', '-q', 'main')
    git('merge', '-q', '--squash', 'parent')
    commit('Squashed', { 'other.txt': 'more\n' })
    git('push', '-q', 'origin', 'main')
    git('checkout', '-q', 'feature')
  }

  test('leaves the commits of a merged parent out of a rebase', (repo) =>
    Effect.gen(function* () {
      const { git, read, run, text } = repo
      stack(repo)
      squashParent(repo)
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(git('log', '--format=%s', 'origin/main..'), 'Mine')
      assert.strictEqual(text('a.txt'), 'one\nsecond\nmine\n')
    }))

  test('never repeats what the branch merged from the base before', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, root, run } = repo
      stack(repo)
      git('checkout', '-q', 'main')
      commit('Add flag', { 'flag.txt': 'x\n' })
      commit('Set', { 'gone.txt': '1\n' })
      git('checkout', '-q', 'feature')
      git('merge', '-q', '--no-edit', 'main')
      git('checkout', '-q', 'main')
      git('revert', '--no-edit', 'HEAD^')
      commit('Set again', { 'gone.txt': '2\n' })
      squashParent(repo)
      yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
      assert.strictEqual((yield* read).stopped, null)
      assert.strictEqual(git('log', '--format=%s', 'origin/main..'), 'Mine')
      assert.isFalse(existsSync(join(root, 'flag.txt')))
    }))

  test('repeats them when nobody noted the parent, or when git no longer knows it', (repo) =>
    Effect.gen(function* () {
      const { git, read, run } = repo
      stack(repo)
      squashParent(repo)
      const stops = Effect.gen(function* () {
        yield* run({ _tag: 'Update', base: 'origin/main', how: 'rebase' })
        assert.strictEqual((yield* read).stopped?.commit?.subject, 'Parent 1')
        yield* run({ _tag: 'Abort' })
      })
      git('config', '--unset', 'branch.feature.hearthside-parent')
      yield* stops
      git('config', 'branch.feature.hearthside-parent', 'parent')
      git('branch', '-qD', 'parent')
      git('update-ref', '-d', 'refs/remotes/origin/parent')
      yield* stops
    }))

  for (const base of ['origin/parent', 'parent'])
    test(`follows ${base} when that was rewritten, and keeps what was only taken out of it`, (repo) =>
      Effect.gen(function* () {
        const { commit, git, read, run, text, write } = repo
        stack(repo)
        const rewrite = (change: () => void) => {
          git('checkout', '-q', 'parent')
          change()
          if (base === 'origin/parent') git('push', '-qf', 'origin', 'parent')
          git('checkout', '-q', 'feature')
        }
        rewrite(() => {
          write('a.txt', 'one\nbetter\nthree\n')
          git('commit', '-qa', '--amend', '--no-edit')
        })
        yield* run({ _tag: 'Update', base, how: 'rebase' })
        assert.strictEqual((yield* read).stopped?.commit?.subject, 'Mine')
        write('a.txt', 'one\nbetter\nmine\n')
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        yield* run({ _tag: 'Continue' })
        assert.strictEqual(git('log', '--format=%s', 'main..'), 'Mine\nParent 2\nParent 1')

        // A commit that moves from the parent to this branch: only this one has it then.
        git('checkout', '-q', 'parent')
        commit('Moved', { 'moved.txt': 'x\n' })
        if (base === 'origin/parent') git('push', '-q', 'origin', 'parent')
        git('checkout', '-q', 'feature')
        yield* run({ _tag: 'Update', base, how: 'rebase' })
        rewrite(() => {
          git('reset', '-q', '--hard', 'HEAD^')
          commit('Parent 3', { 'other.txt': 'p\n' })
        })
        yield* run({ _tag: 'Update', base, how: 'rebase' })
        assert.strictEqual((yield* read).stopped, null)
        assert.strictEqual(git('log', '--format=%s', '-3'), 'Mine\nMoved\nParent 3')
        assert.strictEqual(text('moved.txt'), 'x\n')
      }))

  /** All four bring the commit `theirs` to `feature`. */
  const BEGIN = {
    merge: [['merge', 'theirs']],
    'cherry-pick': [['cherry-pick', 'theirs']],
    revert: [['revert', '--no-edit', 'reverse']],
    rebase: [
      ['checkout', '-q', 'theirs'],
      ['rebase', 'feature'],
    ],
  }
  for (const [kind, commands] of Object.entries(BEGIN))
    test(`puts in a stash what aborting a ${kind} would lose`, ({ commit, git, read, root, run, text, tryTo, write }) =>
      Effect.gen(function* () {
        const lines = 'one\n2\n3\n4\n5\n'
        const before = { 'a.txt': 'a\n', 'b.txt': 'b\n', 'brought.txt': 'x\n', 'edited.txt': lines.replace('one', '1') }
        commit('Start', { ...before, 'own.txt': 'x\n', 'dropped.txt': 'x\n', 'loose.txt': 'x\n' })
        git('checkout', '-qb', 'theirs')
        commit('Theirs', { 'a.txt': 'theirs\n', 'b.txt': 'theirs\n', 'brought.txt': 'y\n', 'edited.txt': lines })
        git('checkout', '-qb', 'reverse')
        commit('Reverse', before)
        git('checkout', '-q', 'feature')
        commit('Mine', { 'a.txt': 'mine\n', 'b.txt': 'mine\n', 'own.txt': 'mine\n' })
        const begin = () => {
          for (const command of commands) tryTo(...command)
        }
        begin()
        assert.deepStrictEqual((yield* read).conflicts, ['a.txt', 'b.txt'])
        write('a.txt', 'solved\n')
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        write('own.txt', 'staged\n')
        write('new.txt', 'new\n')
        git('add', 'own.txt', 'new.txt')
        git('rm', '-q', 'dropped.txt')
        write('own.txt', 'later\n')
        write('edited.txt', lines.replace('5', 'five'))
        write('loose.txt', 'loose\n')
        yield* run({ _tag: 'Abort' })
        assert.strictEqual((yield* read).stopped, null)
        assert.strictEqual(git('stash', 'list'), `stash@{0}: Before aborting the ${kind}`)
        // Git itself only leaves alone what was never staged, and not in a rebase.
        const isRebase = kind === 'rebase'
        assert.deepStrictEqual(git('diff', '--name-only', '--no-renames', 'stash^', 'stash').split('\n'), [
          ...['dropped.txt', 'edited.txt', ...(isRebase ? ['loose.txt'] : []), 'new.txt', 'own.txt'],
        ])
        assert.strictEqual(git('show', 'stash:own.txt', 'stash^2:own.txt', 'stash:new.txt'), 'later\nstaged\nnew')
        assert.include(git('show', 'stash:edited.txt'), 'five')
        assert.strictEqual(git('status', '--porcelain'), isRebase ? '' : 'M loose.txt')
        assert.isFalse(existsSync(join(root, 'new.txt')))
        assert.strictEqual(text('loose.txt'), isRebase ? 'x\n' : 'loose\n')

        begin()
        assert.notStrictEqual((yield* read).stopped, null)
        yield* run({ _tag: 'Abort' })
        assert.strictEqual(git('stash', 'list').split('\n').length, 1)
      }))

  for (const [kind, commands] of Object.entries(BEGIN))
    test(`aborts a ${kind} after files and folders took each other’s place`, (repo) =>
      Effect.gen(function* () {
        const { commit, git, read, root, run, text, tryTo, write } = repo
        for (const folder of ['folder', 'linked']) mkdirSync(join(root, folder))
        const before = { 'a.txt': 'a\n' }
        commit('Start', { ...before, file: 'x\n', back: 'x\n', 'folder/x': 'x\n', 'linked/x': 'x\n' })
        git('checkout', '-qb', 'theirs')
        commit('Theirs', { 'a.txt': 'theirs\n' })
        git('checkout', '-qb', 'reverse')
        commit('Reverse', before)
        git('checkout', '-q', 'feature')
        commit('Mine', { 'a.txt': 'mine\n' })
        for (const command of commands) tryTo(...command)
        assert.deepStrictEqual((yield* read).conflicts, ['a.txt'])
        for (const path of ['file', 'back', 'folder', 'linked']) rmSync(join(root, path), { recursive: true })
        for (const path of ['file', 'back']) {
          mkdirSync(join(root, path))
          write(`${path}/index`, 'new\n')
        }
        write('folder', 'new\n')
        symlinkSync('file', join(root, 'linked'))
        git('add', 'file', 'back', 'folder', 'linked')
        rmSync(join(root, 'back'), { recursive: true })
        write('back', 'later\n')
        yield* run({ _tag: 'Abort' })
        assert.strictEqual((yield* read).stopped, null)
        assert.strictEqual(git('status', '--porcelain'), '')
        assert.strictEqual(text('file') + text('back') + text('folder/x') + text('linked/x'), 'x\nx\nx\nx\n')
        assert.strictEqual(
          git('diff', '--name-status', '--no-renames', 'stash^', 'stash'),
          'M\tback\nD\tfile\nA\tfile/index\nA\tfolder\nD\tfolder/x\nA\tlinked\nD\tlinked/x',
        )
        assert.strictEqual(git('show', 'stash:back', 'stash^2:back/index'), 'later\nnew')
      }))
})

describe('what stopped halfway', () => {
  // As newer versions of git make a repo.
  for (const format of ['files', 'reftable'])
    test(`is seen in a cherry-pick, a revert and a stash, also in another worktree, with ${format}`, (repo) =>
      Effect.gen(function* () {
        const { commit, folder, git, read, refusal, root, run, tryTo, write } = repo
        if (format === 'reftable') git('refs', 'migrate', '--ref-format=reftable')
        const mine = commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
        commit('Again', { 'a.txt': 'one\nagain\nthree\n' })
        tryTo('revert', '--no-edit', mine)
        const name = mine.slice(0, 7)
        assert.deepInclude((yield* read).stopped, { kind: 'revert', current: 'feature', incoming: `Before ${name}` })
        yield* run({ _tag: 'Abort' })

        git('checkout', '-qb', 'third', 'main')
        commit('Third', { 'a.txt': 'one\nthird\nthree\n' })
        tryTo('cherry-pick', mine)
        assert.deepInclude((yield* read).stopped, {
          kind: 'cherryPick',
          incoming: name,
          commit: { name, subject: 'Mine' },
        })
        // Solved as it was: then there is nothing to commit.
        write('a.txt', 'one\nthird\nthree\n')
        yield* run({ _tag: 'Stage', paths: ['a.txt'] })
        yield* run({ _tag: 'Continue' })
        assert.strictEqual((yield* read).stopped, null)

        write('a.txt', 'one\nput away\nthree\n')
        git('stash', '-q')
        commit('Fourth', { 'a.txt': 'one\nfourth\nthree\n' })
        tryTo('stash', 'pop')
        assert.deepInclude((yield* read).stopped, { kind: 'apply', current: 'third' })
        assert.strictEqual(git('stash', 'list').split('\n').length, 1)
        const updated = yield* refusal({ _tag: 'Update', base: 'main', how: 'merge' })
        assert.strictEqual(updated, 'Solve and stage the conflicts first.')
        git('checkout', '-q', '-f', 'HEAD')

        git('worktree', 'add', '-q', join(folder, 'tree'), '-b', 'fourth', 'feature')
        try {
          execFileSync('git', ['merge', '-q', 'third'], { cwd: join(folder, 'tree'), stdio: 'ignore' })
        } catch {}
        const there = yield* readChanges(join(folder, 'tree'), null, 'uncommitted')
        assert(there._tag === 'Repository')
        assert.deepInclude(there.stopped, { kind: 'merge', current: 'fourth', incoming: 'third' })
        assert.strictEqual((yield* readChanges(root, null, 'uncommitted'))._tag, 'Repository')
        assert.strictEqual((yield* read).stopped, null)
      }))

  test('is seen and finished in a rebase in a submodule and in another worktree', ({ commit, folder, git, root }) =>
    Effect.gen(function* () {
      commit('Mine', { 'a.txt': 'mine\n' })
      git('checkout', '-q', 'main')
      commit('Theirs', { 'a.txt': 'theirs\n' })
      git('worktree', 'add', '-q', join(folder, 'tree'), 'feature')
      const outer = join(folder, 'outer')
      execFileSync('git', ['init', '-q', outer])
      const add = ['-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', root, 'part']
      execFileSync('git', add, { cwd: outer })
      const part = join(outer, 'part')
      execFileSync('git', ['checkout', '-q', 'feature'], { cwd: part })
      for (const [at, onto] of [
        [join(folder, 'tree'), 'main'],
        [part, 'origin/main'],
      ] as const) {
        const own = ['-c', 'user.name=T', '-c', 'user.email=t@e']
        try {
          execFileSync('git', [...own, 'rebase', onto], { cwd: at, stdio: 'ignore' })
        } catch {}
        const stopped = Effect.map(readChanges(at, null, 'uncommitted'), (changes) =>
          changes._tag === 'Repository' ? changes.stopped : null,
        )
        assert.deepInclude(yield* stopped, { kind: 'rebase', incoming: 'feature', step: { at: 1, of: 1 } })
        writeFileSync(join(at, 'a.txt'), 'both\n')
        yield* Stream.runDrain(runAction(at, { _tag: 'Stage', paths: ['a.txt'] }))
        yield* Stream.runDrain(runAction(at, { _tag: 'Continue' }))
        assert.isNull(yield* stopped)
      }
    }))
})

describe('the way back', () => {
  test('from an amend leaves staged what went into it', ({ commit, git, goBack, moved, read, write }) =>
    Effect.gen(function* () {
      const old = commit('Mine', { 'a.txt': 'mine\n' })
      const amend = (message: string, all: Shown | null) =>
        Effect.flatMap(read, ({ commit }) => moved({ _tag: 'Commit', message, amend: commit, all }))
      write('other.txt', 'more\n')
      const done = yield* amend('Better', { paths: null, open: [] })
      assert(done?._tag === 'Moved')
      assert.deepInclude(done.way, { _tag: 'Tip', branch: 'feature', files: false })
      yield* goBack(done.way)
      assert.deepStrictEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain')], [old, 'M  other.txt'])
      // A new commit has History.
      assert.isUndefined(yield* moved({ _tag: 'Commit', message: 'Next', amend: null, all: null }))
    }))

  test('from an update', ({ commit, git, goBack, moved, refusal, text, theirs }) =>
    Effect.gen(function* () {
      const old = commit('Mine', { 'other.txt': 'mine\n' })
      theirs({ 'a.txt': 'theirs\n' })
      for (const how of ['merge', 'rebase'] as const) {
        const update = { _tag: 'Update', base: 'origin/main', how } as const
        const done = yield* moved(update)
        assert(done?._tag === 'Moved')
        assert.strictEqual(text('a.txt'), 'theirs\n')
        assert.isUndefined(yield* moved(update))
        yield* goBack(done.way)
        assert.deepStrictEqual([git('rev-parse', 'HEAD'), git('status', '--porcelain')], [old, ''])
        assert.strictEqual(text('a.txt'), 'one\ntwo\nthree\n')
      }
      assert.isNotEmpty(yield* refusal({ _tag: 'Update', base: 'nope', how: 'merge' }))
    }))

  for (const how of ['merge', 'rebase'] as const)
    test(`from a ${how} keeps what an agent did during the fetch`, (repo) =>
      Effect.gen(function* () {
        const { commit, folder, git, goBack, moved, refusal, root, text, theirs } = repo
        const update = { _tag: 'Update', base: 'origin/main', how } as const
        /** Runs in the repo while the next fetch waits for the server. */
        const meanwhile = (script: string) => {
          const upload = join(folder, 'upload-pack')
          writeFileSync(upload, `#!/bin/sh\n(cd '${root}' && ${script}) >&2\nexec git-upload-pack "$@"\n`, {
            mode: 0o755,
          })
          git('config', 'remote.origin.uploadpack', upload)
        }
        commit('Mine', { 'other.txt': 'mine\n' })
        theirs({ 'a.txt': 'theirs\n' })
        meanwhile('echo agent > agent.txt && git add agent.txt && git commit -qm Agent')
        const done = yield* moved(update)
        assert(done?._tag === 'Moved')
        assert.strictEqual(text('a.txt'), 'theirs\n')
        yield* goBack(done.way)
        assert.strictEqual(git('log', '--format=%s', '-3'), 'Agent\nMine\nFirst')
        assert.deepStrictEqual([text('agent.txt'), text('a.txt')], ['agent\n', 'one\ntwo\nthree\n'])

        const before = git('rev-parse', 'HEAD')
        meanwhile('echo half > agent.txt')
        assert.include(yield* refusal(update), 'Commit or stash')
        git('checkout', '-q', '.')
        meanwhile('git checkout -qb elsewhere')
        assert.include(yield* refusal(update), 'elsewhere')
        assert.strictEqual(git('rev-parse', 'HEAD'), before)
      }))

  for (const [kind, begin] of Object.entries({
    merge: ['merge', 'other'],
    rebase: ['rebase', 'other'],
    cherryPick: ['cherry-pick', 'other~1', 'other'],
  }))
    test(`from a ${kind} that stopped, whoever began it`, ({ commit, git, goBack, moved, read, run, text, tryTo }) =>
      Effect.gen(function* () {
        git('checkout', '-qb', 'other')
        commit('Theirs', { 'a.txt': 'theirs\n' })
        commit('Theirs too', { 'a.txt': 'theirs too\n' })
        git('checkout', '-q', 'feature')
        commit('Mine', { 'a.txt': 'mine\n' })
        const old = commit('Mine too', { 'a.txt': 'mine too\n' })
        tryTo(...begin)
        const events = []
        while ((yield* read).stopped) {
          yield* run({ _tag: 'TakeSide', path: 'a.txt', side: 'incoming' })
          events.push(yield* moved({ _tag: 'Continue' }))
        }
        // Not while it still goes on.
        const done = events.pop()
        assert.isTrue(events.every((event) => event === undefined))
        assert(done?._tag === 'Moved')
        assert.strictEqual(done.finished, kind)
        assert.notStrictEqual(git('rev-parse', 'HEAD'), old)
        yield* goBack(done.way)
        assert.deepStrictEqual(
          [git('rev-parse', 'HEAD'), git('branch', '--show-current'), git('status', '--porcelain')],
          [old, 'feature', ''],
        )
        assert.strictEqual(text('a.txt'), 'mine too\n')
      }))
})

describe('staging a conflict', () => {
  test('is refused while the file has marks', ({ commit, folder, git, read, refusal, run, text, tryTo, write }) =>
    Effect.gen(function* () {
      const large = 'x'.repeat(99).concat('\n').repeat(20_000)
      commit('Mine', {
        ...{ 'a.txt': 'one\nmine\nthree\n', 'other.txt': 'mine\n', 'gone.txt': 'mine\n', 'picture.bin': 'mine\0' },
        'large.txt': `mine\n${large}`,
      })
      git('checkout', '-q', 'main')
      commit('Theirs', {
        ...{ 'a.txt': 'one\ntheirs\nthree\n', 'other.txt': 'theirs\n', 'gone.txt': null, 'picture.bin': 'theirs\0' },
        'large.txt': `theirs\n${large}`,
      })
      git('checkout', '-q', 'feature')
      tryTo('merge', 'main')
      const all = ['a.txt', 'gone.txt', 'large.txt', 'other.txt', 'picture.bin']
      assert.deepStrictEqual((yield* read).conflicts, all)

      write('a.txt', 'one\nboth\nthree\n')
      // Nothing of it, when it is only one of them.
      const refused = yield* refusal({ _tag: 'Stage', paths: ['a.txt', 'other.txt', 'large.txt'] })
      assert.strictEqual(refused, 'Conflict marks are left in other.txt, large.txt')
      assert.deepStrictEqual((yield* read).conflicts, all)
      // One mark that was overlooked is enough.
      write('other.txt', 'both\n>>>>>>> main\n')
      assert.include(yield* refusal({ _tag: 'Stage', paths: ['other.txt'] }), 'other.txt')

      // These have no marks, and may have become conflicts after the user saw them among many.
      const among = yield* refusal({ _tag: 'Stage', paths: ['picture.bin', 'gone.txt'] })
      assert.strictEqual(among, 'Solve and stage the conflicts first: gone.txt, picture.bin')

      yield* run({ _tag: 'Stage', paths: ['a.txt'] })
      yield* run({ _tag: 'Stage', paths: ['picture.bin'] })
      rmSync(join(folder, 'shop/gone.txt'))
      yield* run({ _tag: 'Stage', paths: ['gone.txt'] })
      write('large.txt', large)
      write('other.txt', 'Both\n=======\n')
      // Where there is no conflict, a text may have such lines.
      write('about marks.txt', text('other.txt').concat('<<<<<<< here\n'))
      for (const path of ['large.txt', 'other.txt', 'about marks.txt']) yield* run({ _tag: 'Stage', paths: [path] })
      assert.deepStrictEqual((yield* read).conflicts, [])
      yield* run({ _tag: 'Continue' })
      assert.strictEqual((yield* read).stopped, null)
    }))
})

describe('a side of a file', () => {
  test('is taken when the other deleted it or git can’t merge it', (repo) =>
    Effect.gen(function* () {
      const { commit, git, read, refusal, root, run, text, theirs, tryTo, write } = repo
      commit('Mine', { 'gone.txt': 'changed\n', 'picture.bin': 'mine\0', 'other.txt': null })
      theirs({ 'gone.txt': null, 'picture.bin': 'theirs\0', 'other.txt': 'theirs\n' })
      git('fetch', '-q')
      const merge = Effect.sync(() => {
        tryTo('merge', '--abort')
        tryTo('merge', 'origin/main')
      })
      yield* merge
      const sides = (current: boolean, incoming: boolean) => ({ _tag: 'Sides' as const, current, incoming })
      assert.deepStrictEqual(yield* readConflict(root, 'gone.txt'), sides(true, false))
      assert.deepStrictEqual(yield* readConflict(root, 'other.txt'), sides(false, true))
      assert.deepStrictEqual(yield* readConflict(root, 'picture.bin'), sides(true, true))
      trashed.length = 0
      yield* run({ _tag: 'TakeSide', path: 'gone.txt', side: 'incoming' })
      yield* run({ _tag: 'TakeSide', path: 'other.txt', side: 'incoming' })
      yield* run({ _tag: 'TakeSide', path: 'picture.bin', side: 'incoming' })
      assert.isFalse(existsSync(join(root, 'gone.txt')))
      assert.deepStrictEqual([text('other.txt'), text('picture.bin')], ['theirs\n', 'theirs\0'])
      assert.deepStrictEqual(trashed, [])
      assert.isFalse((yield* read).groups.some(({ files }) => files.some(({ status }) => status === 'conflicted')))
      assert.include(yield* refusal({ _tag: 'TakeSide', path: 'gone.txt', side: 'incoming' }), 'no conflict')

      yield* merge
      yield* run({ _tag: 'TakeSide', path: 'gone.txt', side: 'current' })
      yield* run({ _tag: 'TakeSide', path: 'picture.bin', side: 'current' })
      write('other.txt', 'by hand\n')
      yield* run({ _tag: 'TakeSide', path: 'other.txt', side: 'current' })
      assert.deepStrictEqual([text('gone.txt'), text('picture.bin')], ['changed\n', 'mine\0'])
      assert.isFalse(existsSync(join(root, 'other.txt')))
      assert.deepStrictEqual(trashed, ['by hand\n'])
      yield* run({ _tag: 'Continue' })
      assert.strictEqual((yield* read).stopped, null)
    }))

  test('is taken when the repo says that git may not merge it', ({ commit, git, read, root, run, text, tryTo }) =>
    Effect.gen(function* () {
      git('checkout', '-q', 'main')
      commit('Rules', { '.gitattributes': '*.lock -merge\n*.cfg merge=binary\n', 'a.lock': 'x\n', 'a.cfg': 'x\n' })
      git('checkout', '-qB', 'feature')
      commit('Mine', { 'a.lock': 'mine\n', 'a.cfg': 'mine\n' })
      git('checkout', '-q', 'main')
      commit('Theirs', { 'a.lock': 'theirs\n', 'a.cfg': 'theirs\n' })
      git('checkout', '-q', 'feature')
      tryTo('merge', 'main')
      // Nothing is marked in them, so they would look solved.
      for (const path of ['a.lock', 'a.cfg']) {
        assert.deepStrictEqual(yield* readConflict(root, path), { _tag: 'Sides', current: true, incoming: true })
        yield* run({ _tag: 'TakeSide', path, side: 'incoming' })
        assert.strictEqual(text(path), 'theirs\n')
      }
      yield* run({ _tag: 'Continue' })
      assert.strictEqual((yield* read).stopped, null)
    }))

  test('never comes from outside the repo', ({ refusal, root }) =>
    Effect.gen(function* () {
      const version = FileVersion.make('')
      for (const path of ['../server.git/config', '.git/config']) {
        assert.isNotEmpty((yield* Effect.flip(saveConflict(root, path, 'x', version, NO_STYLE))).message)
        assert.include((yield* Effect.flip(readConflict(root, path))).message, 'not a file of this repository')
        assert.isNotEmpty(yield* refusal({ _tag: 'TakeSide', path, side: 'current' }))
      }
    }))
})
