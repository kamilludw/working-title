import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Text } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Layer, type Scope, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { makeBlameReader } from '../src/backend/git/blame.ts'
import { makeDiffReader } from '../src/backend/git/diff.ts'
import { findCommits, gitHubUrl, listCommits, listStashes, PAGE, readCommit } from '../src/backend/git/history.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { age } from '../src/renderer/ages.ts'
import { placeBlame } from '../src/renderer/files/blame.ts'
import { Commit, type GitAction } from '../src/shared/rpc/git.ts'
import type { CommitDetails, LoggedCommit } from '../src/shared/rpc/history.ts'
import { addCommits } from './commits.ts'
import { textDiff } from './textDiff.ts'

const Tools = Layer.mergeAll(
  Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env)))),
  Layer.succeed(Desktop, { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }),
)

const setup = Effect.gen(function* () {
  const folder = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'history-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const root = join(folder, 'shop')
  mkdirSync(root)
  const git = (...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), text)
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'Ana')
  git('config', 'user.email', 'ana@example.com')
  const commit = (message: string, files: Readonly<Record<string, string>> = {}) => {
    for (const [path, text] of Object.entries(files)) write(path, text)
    git('add', '-A')
    git('commit', '-q', '--allow-empty', '-m', message)
    return Commit.make(git('rev-parse', 'HEAD'))
  }
  const list = (path: string | null = null, skip = 0, from = root) =>
    listCommits(from, { path, skip, tip: Commit.make(git('rev-parse', 'HEAD')) })
  const run = (action: GitAction) => Stream.runDrain(runAction(root, action))
  const refusal = (action: GitAction) =>
    Effect.map(Effect.exit(run(action)), (exit) => {
      assert(Exit.isFailure(exit))
      return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
    })
  return { folder, root, git, write, commit, list, run, refusal }
})
const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | Desktop | Scope.Scope>,
) => it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)))

const short = ({ path, refs, subject, unpushed }: LoggedCommit) =>
  [subject, ...refs.map(({ kind, name }) => `${kind}:${name}`), path, unpushed && 'unpushed'].filter(Boolean).join(' ')
const files = ({ groups }: CommitDetails) =>
  groups.map((group) => group.files.map(({ from, path, status }) => [status, from, path].filter(Boolean).join(' ')))

describe('commits', () => {
  test('are found by their hashes, without a word on those that are not there', ({ commit, git, root }) =>
    Effect.gen(function* () {
      const first = commit('First', { 'a.ts': 'a' })
      commit('Second: keep  two spaces')
      const second = git('rev-parse', 'HEAD')
      const [file, folder] = [git('rev-parse', 'HEAD:a.ts'), git('rev-parse', 'HEAD^{tree}')]
      const asked = [second.slice(0, 7), 'abcdef0', '0123456789'.repeat(4), file, folder, first]
      const found = yield* findCommits(root, asked)
      assert.deepStrictEqual(
        found.map(({ commit, subject }) => [commit, subject]),
        [
          [second, 'Second: keep  two spaces'],
          [first, 'First'],
        ],
      )
      assert.isAbove(found[0]?.at ?? 0, Date.now() - 60_000)
      assert.deepStrictEqual(yield* findCommits(root, []), [])
      assert.deepStrictEqual(yield* findCommits(root, ['abcdef0']), [])
    }))
  test('are listed with their refs, and what no remote has', ({ commit, folder, git, list }) =>
    Effect.gen(function* () {
      commit('First')
      git('tag', '-a', 'v1', '-m', 'One')
      git('update-ref', 'refs/hearthside/x/y', 'HEAD')
      const alone = yield* list()
      assert.deepStrictEqual(alone.commits.map(short), ['First tag:v1 branch:main'])
      assert.isFalse(alone.more)

      git('init', '-q', '--bare', join(folder, 'server.git'))
      git('remote', 'add', 'origin', join(folder, 'server.git'))
      assert.deepStrictEqual((yield* list()).commits.map(short), ['First tag:v1 branch:main unpushed'])
      git('push', '-qu', 'origin', 'main')
      commit('Second, with a, comma')
      git('branch', 'a,b')
      assert.deepStrictEqual((yield* list()).commits.map(short), [
        'Second, with a, comma branch:main branch:a,b unpushed',
        'First tag:v1 remote:origin/main',
      ])
      // How the commits of a fork's pull request get here.
      git('update-ref', 'refs/pull/7/head', 'HEAD')
      assert.isFalse((yield* list()).commits.some(({ unpushed }) => unpushed))
    }))

  test('come in pages', ({ commit, list, root }) =>
    Effect.gen(function* () {
      commit('0')
      addCommits(root, PAGE)
      const first = yield* list()
      assert.strictEqual(first.commits.length, PAGE)
      assert.isTrue(first.more)
      const { commits, more } = yield* list(null, PAGE)
      assert.deepStrictEqual([commits.map(({ subject }) => subject), more], [['0'], false])
    }))

  test('of one file follow it through renames, from a folder in the repo', ({ commit, list, root, git }) =>
    Effect.gen(function* () {
      const text = 'one\ntwo\nthree\nfour\n'
      commit('Add', { 'apps/a b.ts': text })
      commit('Other', { 'x.ts': '' })
      git('mv', 'apps/a b.ts', 'apps/[c].ts')
      commit('Move')
      commit('Change', { 'apps/[c].ts': `${text}five\n` })
      git('config', 'diff.relative', 'true')
      const { commits } = yield* list('[c].ts', 0, join(root, 'apps'))
      assert.deepStrictEqual(commits.map(short), [
        'Change branch:main apps/[c].ts',
        'Move apps/[c].ts',
        'Add apps/a b.ts',
      ])
    }))

  test('of one file come in pages too, whatever else was committed', ({ commit, git, list, root }) =>
    Effect.gen(function* () {
      commit('0', { 'old.ts': 'a\nb\nc\n' })
      git('mv', 'old.ts', 'a.ts')
      commit('Move')
      const data = (text: string) => `data ${text.length}\n${text}\n`
      const commits = Array.from({ length: 2 * PAGE }, (_, index) =>
        [
          'commit refs/heads/main',
          `committer T <t@e> ${1_700_000_000 + index} +0000`,
          `${data(`${index}`)}${index === 0 ? 'from refs/heads/main^0\n' : ''}M 100644 inline ${index % 2 === 0 ? 'a.ts' : 'b.ts'}`,
          data(`a\nb\nc\n${index}\n`),
        ].join('\n'),
      )
      execFileSync('git', ['fast-import', '--quiet'], { cwd: root, input: commits.join('\n') })
      const first = yield* list('a.ts')
      assert.strictEqual(first.commits.length, PAGE)
      assert.isTrue(first.more)
      const { commits: rest, more } = yield* list('a.ts', PAGE)
      assert.deepStrictEqual([rest.map(short), more], [['Move a.ts', '0 old.ts'], false])
    }))

  test('can have any character in their subject', ({ commit, list }) =>
    Effect.gen(function* () {
      const subject = 'One\u2028two\rthree'
      commit('First')
      commit(subject)
      assert.deepStrictEqual(
        (yield* list()).commits.map((it) => [it.subject, it.path]),
        [
          [subject, null],
          ['First', null],
        ],
      )
    }))

  test('show what they changed', ({ commit, git, root }) =>
    Effect.gen(function* () {
      const first = commit('First', { 'a.ts': 'one\ntwo\nthree\n' })
      git('mv', 'a.ts', 'b.ts')
      const second = commit('Subject\n\nBody\n\n- more', { 'b.ts': 'one\ntwo\nthree\nfour\n' })
      const details = yield* readCommit(root, second, false)
      assert.deepStrictEqual(files(details), [['renamed a.ts b.ts']])
      assert.strictEqual(details.message, 'Subject\n\nBody\n\n- more')
      assert.deepStrictEqual([details.author, details.email, details.url], ['Ana', 'ana@example.com', null])
      assert.isBelow(Math.abs(Date.now() - details.at), 60_000)
      const old = yield* readCommit(root, first, false)
      assert.deepStrictEqual(files(old), [['added a.ts']])

      const diffOf = (of: CommitDetails, path: string, from: string | null) =>
        makeDiffReader(root, { comparison: of.groups[0]?.comparison as never, path, from, submodule: false })
      assert.deepStrictEqual(
        yield* diffOf(details, 'b.ts', 'a.ts'),
        textDiff('one\ntwo\nthree\n', 'one\ntwo\nthree\nfour\n'),
      )
      assert.deepStrictEqual(yield* diffOf(old, 'a.ts', null), textDiff(null, 'one\ntwo\nthree\n'))
    }))

  it('have a page on GitHub, whatever the address of the remote', () => {
    const at = (remote: string) => gitHubUrl(remote, 'abc')
    const url = 'https://github.com/acme/shop/commit/abc'
    for (const remote of [
      'git@github.com:acme/shop.git',
      'https://github.com/acme/shop',
      'https://me:secret@github.com/acme/shop.git/',
      'ssh://git@ssh.github.com:443/acme/shop.git',
      'git@github.com-work:acme/shop.git',
    ])
      assert.strictEqual(at(remote), url, remote)
    assert.strictEqual(at('git@github.acme.com:a/b'), 'https://github.acme.com/a/b/commit/abc')
    for (const remote of ['/srv/acme/shop.git', '../github.com/acme/shop', 'git@gitlab.com:acme/shop.git', 'x'])
      assert.isNull(at(remote), remote)
  })

  it('say in little room how old they are', () => {
    const now = Date.UTC(2026, 11, 23)
    const minutes = [0, 5, 59, 60, 47 * 60, 29 * 24 * 60, 40 * 24 * 60, 800 * 24 * 60]
    assert.deepStrictEqual(
      minutes.map((it) => age(now - it * 60_000, now)),
      ['now', '5 min', '59 min', '1 h', '1 d', '29 d', '1 mo', '2 y'],
    )
    assert.strictEqual(age(now + 60_000, now), 'now')
  })
})

describe('stashes', () => {
  test('take everything, but no repo inside, and give it back', ({ commit, git, refusal, root, run, write }) =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* listStashes(root), [])
      commit('First', { 'a.ts': 'one\n' })
      write('a.ts', 'two\n')
      write('new.ts', 'new\n')
      git('worktree', 'add', '-q', '-b', 'other', 'inside')
      yield* run({ _tag: 'Stash', name: ' On main: try --this ' })
      assert.strictEqual(readFileSync(join(root, 'a.ts'), 'utf8'), 'one\n')
      assert.isFalse(existsSync(join(root, 'new.ts')))
      assert.isTrue(existsSync(join(root, 'inside/a.ts')))
      write('a.ts', 'three\n')
      yield* run({ _tag: 'Stash', name: '' })
      const [unnamed, named] = yield* listStashes(root)
      assert(unnamed && named)
      assert.deepStrictEqual([unnamed.name, named.name, named.branch], [null, 'On main: try --this', 'main'])
      const details = yield* readCommit(root, named.commit, true)
      assert.deepStrictEqual(files(details), [['modified a.ts'], ['added new.ts']])
      assert.deepStrictEqual(files(yield* readCommit(root, unnamed.commit, true)), [['modified a.ts']])

      // The older one: its number is not its place in time.
      yield* run({ _tag: 'Unstash', commit: named.commit, drop: true })
      assert.strictEqual(readFileSync(join(root, 'a.ts'), 'utf8'), 'two\n')
      assert.isTrue(existsSync(join(root, 'new.ts')))
      assert.deepStrictEqual(
        (yield* listStashes(root)).map((it) => it.commit),
        [unnamed.commit],
      )
      assert.include(yield* refusal({ _tag: 'DropStash', commit: named.commit }), 'no longer there')

      // One that can't be applied stays, also when it should go.
      assert.include(yield* refusal({ _tag: 'Unstash', commit: unnamed.commit, drop: true }), 'a.ts')
      commit('Second')
      assert.include(yield* refusal({ _tag: 'Unstash', commit: unnamed.commit, drop: true }), 'CONFLICT')
      assert.strictEqual((yield* listStashes(root)).length, 1)
      git('reset', '-q', '--hard')
      yield* run({ _tag: 'DropStash', commit: unnamed.commit })
      assert.deepStrictEqual(yield* listStashes(root), [])
    }))

  test('come back with what was staged, or stay when that no longer fits', ({ commit, git, root, run, write }) =>
    Effect.gen(function* () {
      commit('First', { 'a.ts': '1\n2\n3\n4\n5\n6\n7\n8\n9\n' })
      const stash = Effect.gen(function* () {
        write('a.ts', 'staged\n2\n3\n4\n5\n6\n7\n8\n9\n')
        git('add', 'a.ts')
        write('a.ts', 'staged\n2\n3\n4\n5\n6\n7\n8\nlater\n')
        yield* run({ _tag: 'Stash', name: '' })
        const [stash] = yield* listStashes(root)
        assert(stash)
        return stash.commit
      })
      yield* run({ _tag: 'Unstash', commit: yield* stash, drop: true })
      assert.match(git('show', ':a.ts'), /^staged[\s\S]*9$/)
      assert.match(readFileSync(join(root, 'a.ts'), 'utf8'), /^staged[\s\S]*later\n$/)
      assert.deepStrictEqual(yield* listStashes(root), [])

      git('reset', '-q', '--hard')
      const again = yield* stash
      write('b.ts', '')
      git('mv', 'a.ts', 'c.ts')
      git('commit', '-qm', 'Moved')
      yield* run({ _tag: 'Unstash', commit: again, drop: true })
      assert.match(readFileSync(join(root, 'c.ts'), 'utf8'), /^staged[\s\S]*later\n$/)
      assert.strictEqual((yield* listStashes(root)).length, 1)
    }))

  test('stay when they would replace a file that git ignores', ({ commit, git, refusal, root, write }) =>
    Effect.gen(function* () {
      commit('First', { 'a.ts': 'one\n', '.gitignore': '.env\n' })
      write('.env', 'old\n')
      git('add', '-f', '.env')
      git('stash', 'push', '-q')
      write('.env', 'mine\n')
      const [stash] = yield* listStashes(root)
      assert(stash)
      assert.include(yield* refusal({ _tag: 'Unstash', commit: stash.commit, drop: true }), 'overwrite .env')
      assert.strictEqual(readFileSync(join(root, '.env'), 'utf8'), 'mine\n')
      assert.strictEqual((yield* listStashes(root)).length, 1)
    }))

  test('change nothing when one of their new files is there again', ({ commit, git, refusal, root, run, write }) =>
    Effect.gen(function* () {
      const text = (path: string) => readFileSync(join(root, path), 'utf8')
      commit('First', { 'a.ts': 'one\n' })
      for (const again of ['mine\n', 'new\n']) {
        write('a.ts', 'two\n')
        write('new.ts', 'new\n')
        yield* run({ _tag: 'Stash', name: '' })
        const [stash] = yield* listStashes(root)
        assert(stash)
        const pop = { _tag: 'Unstash', commit: stash.commit, drop: true } as const
        write('new.ts', again)
        assert.include(yield* refusal(pop), 'overwrite new.ts')
        assert.deepStrictEqual([text('a.ts'), text('new.ts')], ['one\n', again])
        rmSync(join(root, 'new.ts'))
        yield* run(pop)
        assert.deepStrictEqual([text('a.ts'), text('new.ts')], ['two\n', 'new\n'])
        assert.deepStrictEqual(yield* listStashes(root), [])
        git('checkout', '-q', '.')
        rmSync(join(root, 'new.ts'))
      }
    }))

  test('come back with a new file or folder in place of what they delete', ({ commit, git, root, run, write }) =>
    Effect.gen(function* () {
      commit('First', { 'folder/a': 'one\n', file: 'one\n' })
      git('rm', '-qr', 'folder', 'file')
      write('folder', 'new\n')
      write('file/a', 'new\n')
      yield* run({ _tag: 'Stash', name: '' })
      const [stash] = yield* listStashes(root)
      assert(stash)
      yield* run({ _tag: 'Unstash', commit: stash.commit, drop: true })
      for (const path of ['folder', 'file/a']) assert.strictEqual(readFileSync(join(root, path), 'utf8'), 'new\n')
    }))

  test('change nothing when what their new files replace would stay', ({ commit, git, refusal, root, run, write }) =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [taken: string, added: string, since: () => void]> = [
        ['d/a', 'd', () => commit('Changed since', { 'd/a': 'changed\n' })],
        ['d', 'd/x', () => commit('Gone since')],
        ['d', 'd/x', () => git('rm', '-q', '--cached', 'd')],
      ]
      for (const [taken, added, since] of cases) {
        rmSync(join(root, 'd'), { recursive: true, force: true })
        commit('First', { [taken]: 'one\n', z: 'one\n' })
        git('rm', '-qr', 'd')
        write(added, 'new\n')
        write('z', 'two\n')
        yield* run({ _tag: 'Stash', name: '' })
        const [stash] = yield* listStashes(root)
        assert(stash)
        if (taken === 'd') rmSync(join(root, 'd'))
        since()
        write(taken, 'changed\n')
        const before = git('status', '--short')
        assert.include(yield* refusal({ _tag: 'Unstash', commit: stash.commit, drop: true }), `overwrite ${taken}.`)
        assert.strictEqual(git('status', '--short'), before)
      }
    }))

  test('come back with a new file named like a folder they delete, but for its capitals', (repo) =>
    Effect.gen(function* () {
      const { commit, root, run, write } = repo
      commit('First', { 'Docs/a': 'one\n' })
      rmSync(join(root, 'Docs'), { recursive: true })
      write('docs', 'new\n')
      yield* run({ _tag: 'Stash', name: '' })
      const [stash] = yield* listStashes(root)
      assert(stash)
      yield* run({ _tag: 'Unstash', commit: stash.commit, drop: true })
      assert.strictEqual(readFileSync(join(root, 'docs'), 'utf8'), 'new\n')
    }))

  test('are only dropped if they are the one', ({ commit, git, root, write }) =>
    Effect.gen(function* () {
      commit('First', { 'a.ts': 'one\n' })
      const stash = (name: string) => {
        write('a.ts', name)
        git('stash', 'push', '-qm', name)
      }
      stash('old')
      const [old] = yield* listStashes(root)
      assert(old)
      const exec = yield* Exec
      // Another worktree puts something away between looking for the number and using it.
      const racing = Exec.of({
        run: (command, args, options) =>
          Effect.tap(exec.run(command, args, options), () =>
            Effect.sync(() => args.includes('list') && stash('Theirs: new')),
          ),
      })
      const drop = Stream.runDrain(runAction(root, { _tag: 'DropStash', commit: old.commit }))
      yield* Effect.exit(Effect.provideService(drop, Exec, racing))
      assert.include(
        (yield* listStashes(root)).map(({ name }) => name),
        'Theirs: new',
      )
    }))
})

describe('blame', () => {
  test('knows the commit of every line, and reads again only when that can have changed', ({
    commit,
    folder,
    git,
    root,
    write,
  }) =>
    Effect.gen(function* () {
      const first = commit('First', { 'src/a.ts': 'one\ntwo\nthree\n' })
      git('mv', 'src/a.ts', 'src/b.ts')
      const second = commit('Second', { 'src/b.ts': 'one\n2\nthree\n' })
      write('src/b.ts', 'one\n2\nthree\nfour\n')
      const read = makeBlameReader(join(root, 'src'), 'b.ts')
      const blame = yield* read
      assert(blame)
      const by = blame.lines.map((place) => blame.commits[place])
      assert.deepStrictEqual(
        by.map((it) => it && [it.commit, it.subject, it.author, it.path]),
        [
          [first, 'First', 'Ana', 'src/a.ts'],
          [second, 'Second', 'Ana', 'src/b.ts'],
          [first, 'First', 'Ana', 'src/a.ts'],
          undefined,
        ],
      )
      assert.isNull(yield* read)
      commit('Third')
      assert.strictEqual((yield* read)?.commits.length, 3)

      write('src/new.ts', 'x\n')
      assert.deepStrictEqual((yield* makeBlameReader(join(root, 'src'), 'new.ts'))?.lines, [])
      assert.include((yield* Effect.flip(makeBlameReader(join(root, 'src'), '../../x'))).message, 'not a file')

      // Blame stays on for every project, also for one without git.
      writeFileSync(join(folder, 'note.md'), 'x\n')
      assert.deepStrictEqual((yield* makeBlameReader(folder, 'note.md'))?.lines, [])
    }))

  it('stays at its lines next to unsaved text', () => {
    const text = (lines: string) => Text.of(lines.split(' '))
    assert.deepStrictEqual(placeBlame([0, 1, 2], text('a b c'), text('a b c')), [0, 1, 2])
    assert.deepStrictEqual(placeBlame([0, 1, 2], text('a b c'), text('a x y c')), [0, -1, -1, 2])
    assert.deepStrictEqual(placeBlame([0, 1, 2], text('a b c'), text('c')), [2])
    assert.deepStrictEqual(placeBlame([], text('a'), text('a b')), [-1, -1])
  })
})
