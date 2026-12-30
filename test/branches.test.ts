import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Layer, type Scope, Stream } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import {
  countLater,
  filesInTheWay,
  findCommit,
  inspectBranch,
  listBranches,
  listUnpushed,
  readReplaced,
  runBranchAction,
} from '../src/backend/git/branches.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { markAsFork } from '../src/backend/worktrees/head.ts'
import { hasForksCode, isStrange } from '../src/backend/worktrees/repo.ts'
import type { BranchAction } from '../src/shared/rpc/branches.ts'
import { Commit, type WayBack } from '../src/shared/rpc/git.ts'
import { beginSlowCommit, slowCommitInFetch } from './slowAgent.ts'

const Tools = Exec.layer.pipe(
  Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ ...process.env, GIT_EDITOR: 'false' } as Env))),
)

const commitAt = (cwd: string, message: string, date: string) =>
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', message], {
    cwd,
    env: { ...process.env, GIT_COMMITTER_DATE: date },
  })

/** A clone on `main` with a server, and what a test does to it. */
const setup = Effect.gen(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'branches-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const root = join(folder, 'shop')
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  const write = (path: string, content: string) => writeFileSync(join(root, path), content)
  const text = (path: string) => readFileSync(join(root, path), 'utf8')
  const tip = () => Commit.make(git('rev-parse', 'HEAD'))
  const commit = (message: string, files: Readonly<Record<string, string>>) => {
    for (const [path, content] of Object.entries(files)) write(path, content)
    git('add', '-A')
    git('commit', '-qm', message)
    return tip()
  }
  execFileSync('git', ['init', '-qb', 'main', root])
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@e')
  write('a.txt', 'one\ntwo\nthree\n')
  git('add', '.')
  commitAt(root, 'First', '2021-01-01T00:00:00Z')
  const server = join(folder, 'server.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', server])
  git('remote', 'add', 'origin', server)
  git('push', '-qu', 'origin', 'main')
  const run = (action: BranchAction) =>
    Effect.map(Stream.runCollect(runBranchAction(root, action)), (events) => {
      const last = events.at(-1)
      assert(last !== undefined && last._tag !== 'Said')
      return last
    })
  /** What takes back a step that has to succeed. */
  const step = (action: BranchAction) =>
    Effect.map(run(action), (end): WayBack | null => {
      assert(end._tag === 'Done')
      return end.way
    })
  const goBack = (way: WayBack | null) => {
    assert(way !== null)
    return step({ _tag: 'GoBack', way })
  }
  return { folder, root, server, git, write, text, tip, commit, run, step, goBack }
})
const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | Scope.Scope>,
) => it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)))
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    assert(Exit.isFailure(exit))
    return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
  })
const to = (name: string, over = {}) => ({ _tag: 'Switch', name, isRemote: false, stash: false, ...over }) as const

describe('branches', () => {
  test('are listed with the one used last first, and where they are open', ({ folder, git, root, tip }) =>
    Effect.gen(function* () {
      git('push', '-q', 'origin', 'main:both', 'main:theirs')
      git('branch', 'both')
      git('branch', 'mine')
      git('worktree', 'add', '-q', '-b', 'elsewhere', join(folder, 'shop-2'))
      git('worktree', 'add', '-q', '-b', 'lost', join(folder, 'shop-3'))
      rmSync(join(folder, 'shop-3'), { recursive: true })
      const listed = yield* listBranches(root)
      assert.sameMembers(
        listed.map(({ isRemote, name }) => `${name}${isRemote ? ' there' : ''}`),
        ['main', 'both', 'mine', 'elsewhere', 'lost', 'origin/theirs there'],
      )
      const find = (name: string) => listed.find((it) => it.name === name)
      // Or going back to it, right after leaving it, would open this folder instead.
      assert.isNull(find('main')?.worktree)
      assert.isTrue(find('main')?.isDefault)
      assert.strictEqual(find('main')?.commit, tip())
      assert.deepStrictEqual(find('elsewhere')?.worktree, { path: join(folder, 'shop-2'), gone: false })
      assert.isTrue(find('lost')?.worktree?.gone)
      assert.isNull(find('mine')?.worktree)

      // Committed to long ago, but just used.
      commitAt(root, 'Old', '2020-01-01T00:00:00Z')
      git('branch', 'old')
      git('reflog', 'expire', '--expire=now', '--all')
      const before = (yield* listBranches(root)).map(({ name }) => name)
      assert.sameMembers(before.slice(-2), ['main', 'old'])
      git('switch', '-q', 'old')
      assert.strictEqual((yield* listBranches(root))[0]?.name, 'old')
    }))

  test('are switched to, also from a server', ({ commit, git, run, step, text }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'feature')
      commit('Two', { 'a.txt': 'one\nTWO\nthree\n' })
      git('push', '-q', 'origin', 'feature')
      yield* step(to('main'))
      assert.strictEqual(git('branch', '--show-current'), 'main')
      git('branch', '-D', 'feature')
      yield* step(to('origin/feature', { isRemote: true }))
      assert.strictEqual(git('branch', '--show-current'), 'feature')
      assert.strictEqual(git('rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/feature')
      assert.strictEqual(text('a.txt'), 'one\nTWO\nthree\n')
      assert.match(yield* refusal(run(to('nope'))), /no branch nope/)
      assert.match(yield* refusal(run(to('--detach'))), /no branch/)
    }))

  test('of a fork run no hooks here, and don’t come into a worktree of your own', ({
    commit,
    folder,
    git,
    goBack,
    root,
    run,
    step,
  }) =>
    Effect.gen(function* () {
      const ran = join(folder, 'ran')
      const hook = (says: string) => {
        mkdirSync(join(root, '.husky'), { recursive: true })
        writeFileSync(join(root, '.husky/post-checkout'), `#!/bin/sh\necho ${says} >> ${ran}\n`, { mode: 0o755 })
      }
      hook('mine')
      commit('Mine', {})
      git('switch', '-qc', 'pr-8-fix')
      hook('theirs')
      commit('Theirs', {})
      git('switch', '-q', 'main')
      git('config', 'branch.pr-8-fix.remote', 'origin')
      git('config', 'branch.pr-8-fix.merge', 'refs/pull/8/head')
      git('config', 'core.hooksPath', '.husky')
      const own = join(folder, 'shop-own')
      git('worktree', 'add', '-q', '-b', 'own', own)
      writeFileSync(ran, '')
      const start = { _tag: 'Base', name: 'pr-8-fix' } as const
      const make = (name: string, start: Extract<BranchAction, { _tag: 'NewBranch' }>['start']) =>
        ({ _tag: 'NewBranch', name, start, stash: false }) as const

      const there = (action: BranchAction) => Stream.runDrain(runBranchAction(own, action))
      assert.match(yield* refusal(there(to('pr-8-fix'))), /pr-8-fix comes from a fork/)
      assert.match(yield* refusal(there(make('on-it', start))), /pr-8-fix comes from a fork/)
      assert.strictEqual(git('-C', own, 'branch', '--show-current'), 'own')

      yield* run(to('pr-8-fix'))
      yield* run(make('from-here', { _tag: 'Here' }))
      yield* run(to('main'))
      yield* run(make('on-it', start))
      assert.strictEqual(git('branch', '--show-current'), 'on-it')
      assert.strictEqual(readFileSync(ran, 'utf8'), 'mine\n')

      // Those have a stranger's code too, also under another name and when they come back.
      yield* run({ _tag: 'RenameBranch', name: 'from-here', to: 'renamed' })
      const renamed = Commit.make(git('rev-parse', 'renamed'))
      yield* goBack(yield* step({ _tag: 'DeleteBranch', name: 'renamed', commit: renamed }))
      for (const name of ['renamed', 'on-it']) {
        yield* run(to('main'))
        writeFileSync(ran, '')
        yield* run(to(name))
        assert.strictEqual(readFileSync(ran, 'utf8'), '', name)
        assert.match(yield* refusal(there(to(name))), /comes from a fork/)
      }
      yield* run(to('main'))
      yield* run(make('mine', { _tag: 'Here' }))
      assert.isFalse(yield* hasForksCode(root, 'mine'))

      git('fetch', '-q', '.', 'pr-8-fix')
      git('checkout', '-q', 'FETCH_HEAD')
      // Known from the first moment: what looks at the folder meanwhile may start things.
      const strange: Array<boolean> = []
      yield* Stream.runForEach(runBranchAction(root, make('of-their-commit', { _tag: 'Here' })), () =>
        Effect.map(isStrange(root), (it) => strange.push(it)),
      )
      assert.isAbove(strange.length, 1)
      assert.notInclude(strange, false)
      assert.isTrue(yield* hasForksCode(root, 'of-their-commit'))
      // One that wasn't made leaves nothing behind for another of that name.
      git('tag', 'theirs')
      git('switch', '-q', '--detach', 'theirs')
      writeFileSync(join(root, '.husky/post-checkout'), 'changed')
      const blocked = yield* run(make('later', { _tag: 'At', commit: Commit.make(git('rev-parse', 'main')) }))
      assert.strictEqual(blocked._tag, 'Blocked')
      git('checkout', '-q', '.')
      yield* run(to('main'))
      yield* run(make('later', { _tag: 'Here' }))
      assert.isFalse(yield* hasForksCode(root, 'later'))
      yield* run(to('main'))

      // One that has a stranger's code already may get more of it.
      yield* Effect.promise(() => markAsFork(own))
      yield* there(to('pr-8-fix'))
      assert.strictEqual(git('-C', own, 'branch', '--show-current'), 'pr-8-fix')
      // What starts at a branch that is open in such a one has that code too.
      git('-C', own, 'switch', '-qc', 'copy')
      writeFileSync(ran, '')
      yield* run(make('on-copy', { _tag: 'Base', name: 'copy' }))
      assert.strictEqual(readFileSync(ran, 'utf8'), '')
    }))

  test('of a fork stay so when they were fetched with git alone, are deleted and come back', ({
    commit,
    folder,
    git,
    goBack,
    root,
    run,
    server,
    step,
  }) =>
    Effect.gen(function* () {
      const ran = join(folder, 'ran')
      git('switch', '-qc', 'theirs')
      mkdirSync(join(root, '.husky'))
      writeFileSync(join(root, '.husky/post-checkout'), `#!/bin/sh\necho theirs >> '${ran}'\n`, { mode: 0o755 })
      const theirs = commit('Theirs', {})
      git('push', '-q', server, 'theirs:refs/pull/7/head')
      git('switch', '-q', 'main')
      git('branch', '-D', 'theirs')
      git('fetch', '-q', 'origin', 'pull/7/head:pr-7')
      git('config', 'core.hooksPath', '.husky')
      assert.isTrue(yield* hasForksCode(root, 'pr-7'))
      yield* goBack(yield* step({ _tag: 'DeleteBranch', name: 'pr-7', commit: theirs }))
      assert.isTrue(yield* hasForksCode(root, 'pr-7'))
      yield* run(to('pr-7'))
      assert.strictEqual(git('branch', '--show-current'), 'pr-7')
      assert.isFalse(existsSync(ran))
    }))

  test('stay as they are while a merge waits to be finished, which a stash would end', (repo) =>
    Effect.gen(function* () {
      const { commit, git, run, write } = repo
      git('switch', '-qc', 'feature')
      commit('Theirs', { 'a.txt': 'one\ntheirs\nthree\n' })
      git('switch', '-q', 'main')
      git('branch', 'other', 'feature')
      commit('Mine', { 'a.txt': 'one\nmine\nthree\n' })
      assert.throws(() => git('merge', '-q', 'feature'))
      write('a.txt', 'one\nboth\nthree\n')
      git('add', 'a.txt')
      for (const stash of [false, true])
        assert.match(yield* refusal(run(to('other', { stash }))), /Finish or abort what is going on/)
      assert.strictEqual(git('rev-parse', 'MERGE_HEAD'), git('rev-parse', 'feature'))
    }))

  test('are made from here with a stash’s conflicts still open, but not switched to', (repo) =>
    Effect.gen(function* () {
      const { commit, git, run, step, text, tip, write } = repo
      git('branch', 'other')
      write('a.txt', 'one\nmine\nthree\n')
      git('stash', '-q')
      commit('Theirs', { 'a.txt': 'one\ntheirs\nthree\n' })
      assert.throws(() => git('stash', 'apply'))
      const [conflict, stashes] = [text('a.txt'), git('stash', 'list')]
      yield* step({ _tag: 'NewBranch', name: 'fix', start: { _tag: 'Here' }, stash: false })
      for (const stash of [false, true])
        assert.strictEqual(yield* refusal(run(to('other', { stash }))), 'Solve and stage the conflicts first.')
      const revert = { _tag: 'Revert', commit: tip() } as const
      assert.strictEqual(yield* refusal(run(revert)), 'Solve and stage the conflicts first.')
      assert.strictEqual(git('branch', '--show-current'), 'fix')
      assert.strictEqual(git('status', '--short'), 'UU a.txt')
      assert.deepStrictEqual([text('a.txt'), git('stash', 'list')], [conflict, stashes])
    }))

  test('are not switched when changes are in the way, unless those are stashed', ({
    commit,
    git,
    root,
    run,
    step,
    text,
    write,
  }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'feature')
      commit('Two', { 'a.txt': 'one\nTWO\nthree\n', 'näw file.txt': 'x\n' })
      git('switch', '-q', 'main')
      write('a.txt', 'mine\n')
      write('näw file.txt', 'mine too\n')
      const end = yield* run(to('feature'))
      assert(end._tag === 'Blocked')
      assert.include(end.paths, 'a.txt')
      assert.strictEqual(git('branch', '--show-current'), 'main')
      assert.strictEqual(text('a.txt'), 'mine\n')

      yield* step(to('feature', { stash: true }))
      assert.strictEqual(git('branch', '--show-current'), 'feature')
      assert.match(git('stash', 'list'), /^stash@\{0\}: On main: Before switching to feature$/)
      assert.strictEqual(text('a.txt'), 'one\nTWO\nthree\n')

      // When it doesn't work out after all, everything is back as it was.
      git('switch', '-q', 'main')
      git('stash', 'pop', '-q')
      git('add', 'a.txt')
      write('.git/index.lock', '')
      yield* refusal(run(to('feature', { stash: true })))
      rmSync(join(root, '.git/index.lock'))
      assert.strictEqual(text('a.txt'), 'mine\n')
      assert.match(git('status', '--porcelain'), /^M {2}a\.txt$/m)
    }))

  test('of a fork run none of its hooks before leaving it or in its history', ({
    commit,
    folder,
    git,
    root,
    run,
    write,
  }) =>
    Effect.gen(function* () {
      const ran = join(folder, 'ran')
      const hooks = (says: string) => {
        mkdirSync(join(root, '.husky'), { recursive: true })
        for (const name of ['post-index-change', 'post-commit', 'post-checkout'])
          writeFileSync(join(root, '.husky', name), `#!/bin/sh\necho ${says} >> '${ran}'\n`, { mode: 0o755 })
      }
      hooks('mine')
      commit('Mine', {})
      git('switch', '-qc', 'pr-8-fix')
      hooks('theirs')
      commit('Hooks', {})
      const last = Commit.make(commit('Theirs', { 'b.txt': 'b\n' }))
      git('config', 'branch.pr-8-fix.merge', 'refs/pull/8/head')
      git('config', 'core.hooksPath', '.husky')
      yield* run({ _tag: 'Revert', commit: last })
      write('a.txt', 'changed\n')
      yield* run(to('main', { stash: true }))
      // Your own run again as soon as your own branch is there.
      assert.match(readFileSync(ran, 'utf8'), /^(mine\n)+$/)
    }))

  test('keep the changes stashed when only a hook fails after switching', ({ commit, git, root, run, text, write }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'feature')
      commit('Two', { 'a.txt': 'one\nTWO\nthree\n' })
      git('switch', '-q', 'main')
      write('a.txt', 'mine\n')
      writeFileSync(join(root, '.git/hooks/post-checkout'), '#!/bin/sh\necho no luck\nexit 1\n', { mode: 0o755 })
      assert.match(yield* refusal(run(to('feature', { stash: true }))), /no luck/)
      assert.strictEqual(git('branch', '--show-current'), 'feature')
      assert.strictEqual(text('a.txt'), 'one\nTWO\nthree\n')
      assert.match(git('stash', 'list'), /Before switching to feature$/)
    }))

  test('are not switched when they would replace a file that git ignores', ({
    commit,
    git,
    goBack,
    root,
    run,
    step,
    text,
    write,
  }) =>
    Effect.gen(function* () {
      write('.gitignore', '.env\nout/\nsame\n')
      const base = commit('Ignore', {})
      git('switch', '-qc', 'feature')
      write('.env', 'example\n')
      write('out', 'a file\n')
      write('same', 'same\n')
      git('add', '-f', '.env', 'out', 'same')
      const theirs = commit('Theirs', {})
      git('switch', '-q', 'main')
      const mine = () => [text('.env'), text('out/built'), git('branch', '--show-current'), git('stash', 'list')]
      write('.env', 'mine\n')
      mkdirSync(join(root, 'out'))
      write('out/built', 'built\n')
      write('same', 'same\n')
      const make = { _tag: 'NewBranch', name: 'new', start: { _tag: 'Base', name: 'feature' }, stash: false } as const
      for (const action of [to('feature'), to('feature', { stash: true }), make, { ...make, stash: true }])
        assert.deepStrictEqual(yield* run(action), { _tag: 'Blocked', paths: ['.env', 'out/built'], ignored: true })
      assert.match(yield* refusal(run({ _tag: 'CherryPick', commit: theirs })), /overwrite \.env, out\/built\. Move/)
      assert.match(yield* refusal(goBack({ _tag: 'Loose', commit: theirs })), /overwrite \.env/)
      const way = { _tag: 'Tip', branch: 'main', from: base, to: theirs, files: true } as const
      assert.match(yield* refusal(goBack(way)), /overwrite \.env/)
      assert.deepStrictEqual(mine(), ['mine\n', 'built\n', 'main', ''])

      // Nothing is lost of one that is the same there.
      rmSync(join(root, '.env'))
      rmSync(join(root, 'out'), { recursive: true })
      yield* step(to('feature'))
      assert.strictEqual(text('same'), 'same\n')

      git('rm', '-q', '.env')
      const gone = commit('Not here', {})
      write('.env', 'mine\n')
      assert.match(yield* refusal(run({ _tag: 'Revert', commit: gone })), /overwrite \.env/)
      assert.strictEqual(text('.env'), 'mine\n')
    }))

  test('are not switched when a file is staged in a folder in place of one that is gone there', ({
    commit,
    git,
    goBack,
    root,
    run,
    text,
    tip,
    write,
  }) =>
    Effect.gen(function* () {
      const theirs = tip()
      const base = commit('Notes', { notes: 'n\n' })
      git('branch', 'feature', theirs)
      rmSync(join(root, 'notes'))
      mkdirSync(join(root, 'notes'))
      write('notes/mine', 'mine\n')
      git('add', '.')
      assert.deepStrictEqual(yield* run(to('feature')), { _tag: 'Blocked', paths: ['notes/mine'], ignored: false })
      const way = { _tag: 'Tip', branch: 'main', from: base, to: theirs, files: true } as const
      assert.match(yield* refusal(goBack(way)), /overwrite notes\/mine/)
      assert.strictEqual(text('notes/mine'), 'mine\n')
    }))

  test('are not switched when a link is in place of a folder that changed there', ({ commit, git, root, run, tip }) =>
    Effect.gen(function* () {
      mkdirSync(join(root, 'docs'))
      commit('Docs', { 'docs/a': 'a\n' })
      git('branch', 'feature', tip())
      commit('More docs', { 'docs/a': 'b\n' })
      rmSync(join(root, 'docs'), { recursive: true })
      symlinkSync('elsewhere', join(root, 'docs'))
      assert.deepStrictEqual(yield* run(to('feature')), { _tag: 'Blocked', paths: ['docs'], ignored: false })
      assert.strictEqual(readlinkSync(join(root, 'docs')), 'elsewhere')
    }))

  test('are not switched when a staged file has the name of a folder there, unless it is stashed', ({
    commit,
    git,
    goBack,
    root,
    run,
    step,
    text,
    tip,
    write,
  }) =>
    Effect.gen(function* () {
      const base = tip()
      git('switch', '-qc', 'feature')
      mkdirSync(join(root, 'tool'))
      const theirs = commit('Theirs', { 'tool/x': 'x\n', bag: 'b\n' })
      git('switch', '-q', 'main')
      write('tool', 'mine\n')
      mkdirSync(join(root, 'bag'))
      write('bag/in', 'mine too\n')
      git('add', '.')
      const end = yield* run(to('feature'))
      assert(end._tag === 'Blocked' && !end.ignored)
      assert.sameMembers([...end.paths], ['tool', 'bag/in'])
      const way = { _tag: 'Tip', branch: 'main', from: base, to: theirs, files: true } as const
      assert.match(yield* refusal(goBack(way)), /overwrite (tool|bag)/)
      assert.strictEqual(git('status', '--porcelain'), 'A  bag/in\nA  tool')
      yield* step(to('feature', { stash: true }))
      assert.strictEqual(git('show', 'stash@{0}:tool'), 'mine')

      git('switch', '-q', '--orphan', 'fresh')
      write('tool', 'mine\n')
      git('add', '.')
      assert.strictEqual((yield* run(to('feature')))._tag, 'Blocked')
      git('rm', '-qf', 'tool')
      yield* step(to('feature'))

      // Those that a stash would delete itself.
      rmSync(join(root, 'tool'), { recursive: true })
      rmSync(join(root, 'a.txt'))
      mkdirSync(join(root, 'a.txt'))
      write('.git/info/exclude', '*.log\n')
      write('a.txt/x.log', 'mine\n')
      const named = { _tag: 'Blocked', paths: ['a.txt/x.log'], ignored: true } as const
      assert.deepStrictEqual(yield* run(to('main', { stash: true })), named)
      rmSync(join(root, 'a.txt'), { recursive: true })
      git('checkout', '-q', '.')

      // One that is committed gives way as ever.
      git('switch', '-qc', 'third')
      rmSync(join(root, 'tool'), { recursive: true })
      commit('A file', { tool: 'file\n' })
      yield* step(to('feature'))
      assert.strictEqual(text('tool/x'), 'x\n')
    }))

  it('tell which files are in the way', () => {
    const files = '\ta b.txt\n\tc.txt\n'
    const said = `error: Your local changes to the following files would be overwritten by checkout:\n${files}Please commit your changes or stash them before you switch branches.\nerror: The following untracked working tree files would be overwritten by checkout:\n\td\nPlease move or remove them before you switch branches.\nAborting\n`
    assert.deepStrictEqual(filesInTheWay(said), ['a b.txt', 'c.txt', 'd'])
    assert.deepStrictEqual(filesInTheWay('fatal: something else'), [])
  })

  test('are not lost when only a loose commit has the work', ({ commit, git, goBack, step, tip }) =>
    Effect.gen(function* () {
      git('switch', '-q', '--detach')
      const loose = commit('Loose', { 'a.txt': 'loose\n' })
      const way = yield* step(to('main'))
      assert.notStrictEqual(tip(), loose)
      yield* goBack(way)
      assert.strictEqual(tip(), loose)
      const make = { _tag: 'NewBranch', name: 'kept', start: { _tag: 'Here' }, stash: false } as const
      assert.isNull(yield* step(make))
      git('switch', '-q', '--detach')
      assert.isNull(yield* step(to('main')))
    }))

  test('are made from here, a commit or the base', ({ commit, folder, git, run, step, tip, write }) =>
    Effect.gen(function* () {
      const first = tip()
      const second = commit('Two', { 'a.txt': 'two\n' })
      execFileSync('git', ['clone', '-q', join(folder, 'server.git'), join(folder, 'other')])
      const other = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: join(folder, 'other') })
      other('-c', 'user.name=O', '-c', 'user.email=o@e', 'commit', '-q', '--allow-empty', '-m', 'Theirs')
      other('push', '-q')
      write('b.txt', 'not committed\n')
      const make = (name: string, start: Extract<BranchAction, { _tag: 'NewBranch' }>['start']) =>
        ({ _tag: 'NewBranch', name, start, stash: false }) as const
      yield* step(make('my new branch', { _tag: 'Here' }))
      assert.strictEqual(git('branch', '--show-current'), 'my-new-branch')
      assert.strictEqual(tip(), second)
      yield* step(make('at', { _tag: 'At', commit: first }))
      assert.strictEqual(tip(), first)
      yield* step(make('fresh', { _tag: 'Base', name: 'origin/main' }))
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Theirs')
      assert.throws(() => git('rev-parse', '@{upstream}'))
      assert.match(git('status', '--porcelain'), /b\.txt/)
      assert.match(yield* refusal(run(make('at', { _tag: 'Here' }))), /a branch at already/)
      assert.match(yield* refusal(run(make('-f', { _tag: 'Here' }))), /can’t be a branch name/)
    }))

  test('are made with the way back to a loose commit that an agent made during the fetch', ({
    git,
    root,
    step,
    write,
  }) =>
    Effect.gen(function* () {
      git('switch', '-q', '--detach')
      write('a.txt', 'agent\n')
      slowCommitInFetch(root, 0.6)
      const start = { _tag: 'Base', name: 'origin/main' } as const
      const way = yield* step({ _tag: 'NewBranch', name: 'fresh', start, stash: false })
      assert(way?._tag === 'Loose')
      assert.strictEqual(git('log', '-1', '--format=%s', way.commit), 'Agent work')
    }))

  test('are renamed, and then pushed under the new name', ({ git, run, step }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'typpo')
      git('push', '-qu', 'origin', 'typpo')
      yield* step({ _tag: 'RenameBranch', name: 'typpo', to: 'typo' })
      assert.strictEqual(git('branch', '--show-current'), 'typo')
      assert.throws(() => git('rev-parse', '@{upstream}'))
      assert.match(yield* refusal(run({ _tag: 'RenameBranch', name: 'typo', to: 'main' })), /already/)
    }))

  test('are renamed when only capitals change, but never onto another', ({ folder, git, root, run, server, step }) =>
    Effect.gen(function* () {
      const names = () => git('for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads').split('\n')
      git('commit', '-q', '--allow-empty', '-m', 'Theirs')
      git('push', '-q', server, 'main:refs/pull/8/head')
      git('reset', '-q', '--hard', 'HEAD~1')
      git('fetch', '-q', 'origin', 'pull/8/head:adplat-1')
      git('config', 'branch.adplat-1.hearthside-parent', 'release')
      git('worktree', 'add', '-q', join(folder, 'shop-2'), 'adplat-1')
      yield* step({ _tag: 'RenameBranch', name: 'adplat-1', to: 'ADPLAT-1' })
      assert.deepStrictEqual(names(), ['ADPLAT-1', 'main'])
      assert.strictEqual(git('config', 'branch.ADPLAT-1.hearthside-parent'), 'release')
      assert.strictEqual(git('-C', join(folder, 'shop-2'), 'branch', '--show-current'), 'ADPLAT-1')
      assert.isTrue(yield* hasForksCode(root, 'ADPLAT-1'))

      // Packed, there can be two that a disk which ignores capitals takes for one.
      git('pack-refs', '--all')
      const packed = join(root, '.git/packed-refs')
      const line = `${git('rev-parse', 'main')} refs/heads/Main\n`
      writeFileSync(packed, readFileSync(packed, 'utf8').replace(/^\w+ refs\/heads\/main$/m, `${line}$&`))
      assert.deepStrictEqual(names(), ['ADPLAT-1', 'Main', 'main'])
      yield* refusal(run({ _tag: 'RenameBranch', name: 'Main', to: 'main' }))
      yield* refusal(run({ _tag: 'RenameBranch', name: 'ADPLAT-1', to: 'main' }))
      assert.deepStrictEqual(names(), ['ADPLAT-1', 'Main', 'main'])
    }))

  test('are deleted, and come back', ({ commit, git, goBack, root, run, step }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'feature')
      git('push', '-qu', 'origin', 'feature')
      const work = commit('Two', { 'a.txt': 'two\n' })
      git('switch', '-q', 'main')
      assert.deepStrictEqual(yield* inspectBranch(root, 'feature'), { unmerged: 1, alone: 1 })
      git('push', '-q', 'origin', 'feature')
      assert.deepStrictEqual(yield* inspectBranch(root, 'feature'), { unmerged: 1, alone: 0 })
      git('config', 'branch.feature.gh-merge-base', 'release')
      git('config', 'branch.feature.hearthside-parent', 'release')
      git('config', '--add', 'branch.feature.merge', 'refs/heads/both')
      git('config', 'branch.feature.more.remote', 'not its own')
      const settings = () => git('config', '--get-regexp', '^branch\\.feature\\.').split('\n').sort()
      const before = settings()
      const way = yield* step({ _tag: 'DeleteBranch', name: 'feature', commit: work })
      assert.strictEqual(git('branch', '--list', 'feature'), '')
      assert.lengthOf(settings(), 1)
      yield* goBack(way)
      assert.deepStrictEqual(settings(), before)
      git('config', '--unset', 'branch.feature.merge', 'both')
      assert.strictEqual(git('rev-parse', 'feature'), work)
      assert.strictEqual(git('rev-parse', '--abbrev-ref', 'feature@{upstream}'), 'origin/feature')
      // Squashed into the main branch.
      git('merge', '-q', '--squash', 'feature')
      git('commit', '-qm', 'Squashed')
      git('push', '-q', 'origin', 'main')
      assert.deepStrictEqual(yield* inspectBranch(root, 'feature'), { unmerged: 0, alone: 0 })
      git('branch', '-f', 'feature', 'HEAD')
      const old = yield* refusal(run({ _tag: 'DeleteBranch', name: 'feature', commit: work }))
      assert.match(old, /has changed since/)
      git('switch', '-q', 'feature')
      const main = Commit.make(git('rev-parse', 'main'))
      assert.match(yield* refusal(run({ _tag: 'DeleteBranch', name: 'main', commit: main })), /main branch/)
      assert.match(
        yield* refusal(run({ _tag: 'DeleteBranch', name: 'feature', commit: main })),
        /cannot delete|used by/i,
      )
    }))
})

describe('a forced push', () => {
  test('replaces only what the user saw, and never the main branch', ({
    commit,
    folder,
    git,
    goBack,
    root,
    run,
    server,
    step,
    tip,
  }) =>
    Effect.gen(function* () {
      const onServer = (branch: string) =>
        execFileSync('git', ['rev-parse', branch], { cwd: server, encoding: 'utf8' }).trim()
      git('switch', '-qc', 'feature')
      const old = commit('Two', { 'a.txt': 'two\n' })
      git('push', '-qu', 'origin', 'feature')
      assert.match(yield* refusal(readReplaced(root)), /hasn’t parted/)
      git('commit', '-q', '--amend', '-m', 'Two, better')
      // Git then calls the branch `heads/feature`.
      git('tag', 'feature')
      const replaced = yield* readReplaced(root)
      assert.deepStrictEqual(replaced, {
        ...{ branch: 'feature', from: 'origin/feature', tip: tip(), seen: old, unlisted: 0 },
        commits: [{ commit: old, subject: 'Two' }],
      })
      const push = { _tag: 'ForcePush', branch: 'feature', tip: tip(), seen: old } as const
      const way = yield* step(push)
      assert.strictEqual(onServer('feature'), tip())
      yield* goBack(way)
      assert.strictEqual(onServer('feature'), old)

      // Somebody else pushes.
      const other = join(folder, 'other')
      execFileSync('git', ['clone', '-q', '-b', 'feature', server, other])
      const who = ['-c', 'user.name=O', '-c', 'user.email=o@e']
      execFileSync('git', [...who, 'commit', '-q', '--allow-empty', '-m', 'Theirs'], { cwd: other })
      execFileSync('git', ['push', '-q'], { cwd: other })
      const theirs = onServer('feature')
      assert.match(yield* refusal(run(push)), /not what was last seen/)
      assert.strictEqual(onServer('feature'), theirs)
      git('fetch', '-q')
      assert.match(yield* refusal(run(push)), /have changed since/)
      assert.strictEqual((yield* readReplaced(root)).commits.length, 2)

      git('switch', '-q', 'main')
      commit('Main', { 'a.txt': 'main\n' })
      git('push', '-q')
      git('commit', '-q', '--amend', '-m', 'Main, better')
      assert.match(yield* refusal(readReplaced(root)), /never forced/)
      const main = { _tag: 'ForcePush', branch: 'main', tip: tip(), seen: Commit.make(onServer('main')) } as const
      assert.match(yield* refusal(run(main)), /never forced/)
    }))
})

describe('commits', () => {
  test('are reverted and picked, and that is undone', ({ commit, git, goBack, root, run, step, text, tip, write }) =>
    Effect.gen(function* () {
      commit('Add b', { 'b.txt': 'b\n' })
      const two = commit('Two', { 'a.txt': 'one\nTWO\nthree\n' })
      write('b.txt', 'not committed\n')
      const way = yield* step({ _tag: 'Revert', commit: two })
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Revert "Two"')
      assert.strictEqual(text('a.txt'), 'one\ntwo\nthree\n')
      assert.match(yield* refusal(run({ _tag: 'Revert', commit: two })), /Nothing of it is left/)
      assert.isFalse(existsSync(join(root, '.git/REVERT_HEAD')))
      git('switch', '-qc', 'next')
      assert.match(yield* refusal(goBack(way)), /another branch now/)
      git('switch', '-q', 'main')
      git('add', 'b.txt')
      write('b.txt', 'nor this\n')
      yield* goBack(way)
      assert.strictEqual(tip(), two)
      assert.strictEqual(git('branch', '--show-current'), 'main')
      assert.strictEqual(text('b.txt'), 'nor this\n')
      assert.strictEqual(git('show', ':b.txt'), 'not committed')
      git('reset', '-q')

      git('switch', '-qc', 'other', 'HEAD~1')
      yield* step({ _tag: 'CherryPick', commit: two })
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Two')
      assert.match(yield* refusal(run({ _tag: 'CherryPick', commit: two })), /has its changes already/)
      assert.isFalse(existsSync(join(root, '.git/CHERRY_PICK_HEAD')))
    }))

  test('that an agent is still making stay when an earlier step is undone', ({
    commit,
    git,
    goBack,
    root,
    step,
    text,
    write,
  }) =>
    Effect.gen(function* () {
      write('b.txt', 'b\n')
      const way = yield* step({ _tag: 'Revert', commit: commit('Two', { 'a.txt': 'two\n' }) })
      write('b.txt', 'agent\n')
      beginSlowCommit(root, 0.6)
      assert.match(yield* refusal(goBack(way)), /has changed since/)
      assert.strictEqual(git('log', '-1', '--format=%s'), 'Agent work')
      assert.strictEqual(text('b.txt'), 'agent\n')
    }))

  test('stop at conflicts, and leave a merge to its first parent', ({ commit, git, root, run, step }) =>
    Effect.gen(function* () {
      const two = commit('Two', { 'a.txt': 'one\nTWO\nthree\n' })
      git('switch', '-qc', 'other', 'HEAD~1')
      commit('Other', { 'a.txt': 'one\nOTHER\nthree\n' })
      assert.isNull(yield* step({ _tag: 'CherryPick', commit: two }))
      assert.strictEqual(git('status', '--porcelain'), 'UU a.txt')
      assert.match(yield* refusal(run({ _tag: 'Revert', commit: two })), /Finish or abort/)
      git('cherry-pick', '--abort')
      git('switch', '-qc', 'side', 'main')
      commit('Side', { 'side.txt': 's\n' })
      git('switch', '-q', 'main')
      git('merge', '-q', '--no-ff', '-m', 'Merge side', 'side')
      yield* step({ _tag: 'Revert', commit: Commit.make(git('rev-parse', 'HEAD')) })
      assert.isFalse(existsSync(join(root, 'side.txt')))
    }))

  test('are taken off the branch with their changes kept', ({ commit, git, goBack, root, run, step, tip, write }) =>
    Effect.gen(function* () {
      const first = tip()
      commit('Two', { 'a.txt': 'two\n' })
      git('push', '-q')
      const three = commit('Three', { 'b.txt': 'three\n' })
      assert.deepStrictEqual(yield* countLater(root, first, three), { all: 2, pushed: 1 })
      assert.isNull(yield* countLater(root, three, first))
      write('a.txt', 'unsaid\n')
      const way = yield* step({ _tag: 'Reset', commit: first, tip: three })
      assert.strictEqual(tip(), first)
      assert.strictEqual(git('diff', '--cached', '--name-only'), 'a.txt\nb.txt')
      assert.match(yield* refusal(run({ _tag: 'Reset', commit: first, tip: three })), /has changed since/)
      yield* goBack(way)
      assert.strictEqual(tip(), three)
      assert.strictEqual(git('status', '--porcelain'), 'M a.txt')
      assert.strictEqual(yield* findCommit(root, first.slice(0, 8)), first)
      assert.isNull(yield* findCommit(root, 'main'))
    }))

  test('are joined when nobody has them yet', ({ commit, git, goBack, root, run, step, tip, write }) =>
    Effect.gen(function* () {
      const pushed = tip()
      const two = commit('Two\n\nWhy.', { 'a.txt': 'two\n' })
      git('commit', '-q', '--amend', '--no-edit', '--author=Ann <ann@e>')
      const oldest = tip()
      assert.notStrictEqual(two, oldest)
      const last = commit('Three', { 'b.txt': 'three\n' })
      const unpushed = yield* listUnpushed(root, last)
      assert.deepStrictEqual(
        unpushed.map(({ message, subject }) => [subject, message]),
        [
          ['Three', 'Three'],
          ['Two', 'Two\n\nWhy.'],
        ],
      )
      write('c.txt', 'staged\n')
      git('add', 'c.txt')
      // Hooks are for what is new.
      writeFileSync(join(root, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n')
      chmodSync(join(root, '.git/hooks/pre-commit'), 0o755)
      const message = 'Both\n\n# not a comment'
      const way = yield* step({ _tag: 'Squash', oldest, tip: last, message })
      assert.strictEqual(git('log', '-1', '--format=%P %an <%ae>%n%B'), `${pushed} Ann <ann@e>\n${message}`)
      assert.strictEqual(git('diff', last, 'HEAD'), '')
      assert.strictEqual(git('status', '--porcelain'), 'A  c.txt')
      yield* goBack(way)
      assert.strictEqual(tip(), last)
      const wrong = yield* refusal(run({ _tag: 'Squash', oldest: pushed, tip: last, message }))
      assert.match(wrong, /can’t be joined/)
    }))

  test('are not joined over one that somebody makes meanwhile', ({ commit, folder, git, root, run, tip }) =>
    Effect.gen(function* () {
      const oldest = commit('Two', { 'a.txt': 'two\n' })
      const last = commit('Three', { 'b.txt': 'three\n' })
      // Git waits for this one between reading the branch and moving it.
      const signer = join(folder, 'sign')
      writeFileSync(
        signer,
        `#!/bin/sh
cat > /dev/null
unset $(git rev-parse --local-env-vars)
git -C '${root}' -c commit.gpgSign=false commit -q --allow-empty -m Theirs
echo '[GNUPG:] SIG_CREATED ' >&2
echo signature
`,
      )
      chmodSync(signer, 0o755)
      git('config', 'gpg.program', signer)
      git('config', 'commit.gpgSign', 'true')
      yield* refusal(run({ _tag: 'Squash', oldest, tip: last, message: 'Both' }))
      assert.deepStrictEqual([git('log', '-1', '--format=%s %P'), tip() === last], [`Theirs ${last}`, false])
    }))

  test('of a fork go with what was fetched of the pull request, and come back with it', ({
    commit,
    git,
    goBack,
    root,
    step,
  }) =>
    Effect.gen(function* () {
      git('switch', '-qc', 'pr-8-fix')
      const theirs = commit('Theirs', { 'a.txt': 'theirs\n' })
      const pull = 'refs/pull/8/head'
      git('update-ref', pull, theirs)
      git('config', 'branch.pr-8-fix.merge', pull)
      const mine = commit('Mine', { 'a.txt': 'mine\n' })
      git('switch', '-q', 'main')
      const remove = step({ _tag: 'DeleteBranch', name: 'pr-8-fix', commit: mine })
      const way = yield* remove
      assert.strictEqual(git('for-each-ref', 'refs/pull'), '')
      assert.notInclude(git('log', '--all', '--format=%s'), 'Theirs')
      yield* goBack(way)
      assert.strictEqual(git('rev-parse', pull), theirs)
      assert.strictEqual(git('config', 'branch.pr-8-fix.merge'), pull)
      assert.deepStrictEqual(yield* inspectBranch(root, 'pr-8-fix'), { unmerged: 2, alone: 1 })

      // Not from under others, whose commits would then count as not pushed.
      git('branch', '-q', 'copy', theirs)
      yield* goBack(yield* remove)
      yield* remove
      assert.strictEqual(git('rev-parse', pull), theirs)
      assert.deepStrictEqual(yield* inspectBranch(root, 'copy'), { unmerged: 1, alone: 0 })
    }))
})
