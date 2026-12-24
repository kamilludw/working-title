import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Layer, type Scope } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { readDiff } from '../src/backend/git/diff.ts'
import { applyParts, putBack, take } from '../src/backend/git/parts.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { fingerprintOf, type Part } from '../src/shared/rpc/parts.ts'

const Tools = Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))
/** Lines `a` to `b` before became lines `c` to `d`, counted from 0 and without the last. */
const part = (a: number, b: number, c: number, d: number): Part => ({
  before: { from: a, to: b },
  after: { from: c, to: d },
})

const setup = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'parts-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: root, encoding: 'utf8' })
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  const commit = (files: Readonly<Record<string, string | Buffer>>) => {
    for (const [path, content] of Object.entries(files)) write(path, content)
    git('add', '-A')
    git('commit', '-qm', 'Next')
  }
  git('init', '-qb', 'main')
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@e')
  const apply = Effect.fnUntraced(function* (
    how: 'stage' | 'unstage' | 'discard',
    path: string,
    parts: ReadonlyArray<Part>,
    from: string | null = null,
  ) {
    const comparison = { _tag: how === 'unstage' ? 'Staged' : 'Unstaged' } as const
    const diff = { comparison, path, from, submodule: false }
    const shown = yield* readDiff(root, diff)
    const seen = shown._tag === 'Text' ? yield* Effect.promise(() => fingerprintOf(shown)) : ''
    return yield* applyParts(root, { diff, how, parts, seen })
  })
  return {
    ...{ root, git, write, commit, apply },
    staged: (path: string) => git('cat-file', 'blob', `:0:${path}`),
    text: (path: string) => readFileSync(join(root, path), 'utf8'),
  }
})
const test = (
  name: string,
  body: (repo: Effect.Success<typeof setup>) => Effect.Effect<void, unknown, Exec | Scope.Scope>,
) => it.live(name, () => setup.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(Tools)), 30_000)
const refusal = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.map(Effect.exit(effect), (exit) => {
    assert(Exit.isFailure(exit))
    return Cause.prettyErrors(exit.cause)[0]?.message ?? ''
  })

describe('taking lines', () => {
  const all = { from: 0, to: 9 }
  const none = { from: 0, to: 0 }
  it('keeps the ends of lines, and of the file', () => {
    assert.strictEqual(
      take('a\r\nb\r\nc', 'a\r\nB\r\nc', [{ out: { from: 1, to: 2 }, in: { from: 1, to: 2 } }]),
      'a\r\nB\r\nc',
    )
    assert.strictEqual(take('a\nb', 'a\nb\n', [{ out: { from: 2, to: 2 }, in: { from: 2, to: 3 } }]), 'a\nb\n')
    assert.strictEqual(take('a\nb\n', 'a\nB', [{ out: { from: 1, to: 3 }, in: { from: 1, to: 2 } }]), 'a\nB')
    const crlf = take('a\r\nb\r\n', 'a\nx\nb\n', [{ out: { from: 1, to: 1 }, in: { from: 1, to: 2 } }], true)
    assert.strictEqual(crlf, 'a\r\nx\r\nb\r\n')
  })
  it('knows a file that comes or goes', () => {
    const [first, second] = [
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ]
    assert.strictEqual(take(null, 'a\nb\n', [{ out: none, in: first }]), 'a\n')
    assert.strictEqual(take(null, 'a\nb', [{ out: none, in: first }]), 'a\n')
    assert.strictEqual(take(null, 'a\nb', [{ out: none, in: second }]), 'b')
    assert.strictEqual(take(null, 'a\nb\n', [{ out: none, in: all }]), 'a\nb\n')
    assert.strictEqual(take('a\nb\n', null, [{ out: second, in: none }]), 'a\n')
    assert.isNull(take('a\nb\n', null, [{ out: { from: 0, to: 2 }, in: none }]))
    assert.isNull(take('a\nb', null, [{ out: all, in: none }]))
    assert.strictEqual(take('', 'a\nb\n', [{ out: first, in: first }]), 'a\n')
    assert.strictEqual(take('a\n', '', [{ out: all, in: all }]), '')
  })
})

describe('parts of a file', () => {
  const old = '1\n2\n3\n4\n5\n6\n'
  const now = '1\nTWO\n3\n4\n5\n6\n7\n'

  test('are staged, unstaged and discarded one by one', ({ apply, commit, git, staged, text, write }) =>
    Effect.gen(function* () {
      commit({ 'a.txt': old })
      write('a.txt', now)
      assert.isNull(yield* apply('stage', 'a.txt', [part(6, 6, 6, 7)]))
      assert.strictEqual(staged('a.txt'), '1\n2\n3\n4\n5\n6\n7\n')
      assert.strictEqual(text('a.txt'), now)
      yield* apply('stage', 'a.txt', [part(1, 2, 1, 2)])
      assert.strictEqual(git('diff'), '')
      yield* apply('unstage', 'a.txt', [part(6, 6, 6, 7)])
      assert.strictEqual(staged('a.txt'), '1\nTWO\n3\n4\n5\n6\n')
      yield* apply('discard', 'a.txt', [part(6, 6, 6, 7)])
      assert.strictEqual(text('a.txt'), '1\nTWO\n3\n4\n5\n6\n')
      assert.strictEqual(git('diff'), '')
    }))

  test('are refused when somebody changed the file', ({ commit, root, staged, text, write }) =>
    Effect.gen(function* () {
      commit({ 'a.txt': old })
      write('a.txt', now)
      const diff = { comparison: { _tag: 'Unstaged' }, path: 'a.txt', from: null, submodule: false } as const
      const seen = yield* Effect.promise(() => fingerprintOf({ before: old, after: now }))
      write('a.txt', `${now}8\n`)
      for (const how of ['stage', 'discard'] as const)
        assert.match(
          yield* refusal(applyParts(root, { diff, how, parts: [part(1, 2, 1, 2)], seen })),
          /a\.txt changed meanwhile/,
        )
      assert.strictEqual(staged('a.txt'), old)
      assert.strictEqual(text('a.txt'), `${now}8\n`)
    }))

  test('can be of new and deleted files', ({ apply, commit, git, root, staged, write }) =>
    Effect.gen(function* () {
      commit({ 'gone.txt': 'a\nb\nc\n' })
      write('new.sh', 'a\nb\nc\n')
      chmodSync(join(root, 'new.sh'), 0o755)
      yield* apply('stage', 'new.sh', [part(0, 0, 1, 2)])
      assert.strictEqual(staged('new.sh'), 'b\n')
      assert.match(git('ls-files', '-s', 'new.sh'), /^100755/)
      yield* apply('stage', 'new.sh', [part(0, 0, 0, 1), part(1, 1, 2, 3)])
      assert.strictEqual(git('diff', '--', 'new.sh'), '')
      yield* apply('unstage', 'new.sh', [part(0, 0, 1, 3)])
      assert.strictEqual(staged('new.sh'), 'a\n')
      yield* apply('unstage', 'new.sh', [part(0, 0, 0, 1)])
      assert.strictEqual(git('ls-files', 'new.sh'), '')

      rmSync(join(root, 'gone.txt'))
      yield* apply('stage', 'gone.txt', [part(0, 1, 0, 0)])
      assert.strictEqual(staged('gone.txt'), 'b\nc\n')
      yield* apply('stage', 'gone.txt', [part(0, 2, 0, 0)])
      assert.strictEqual(git('status', '--porcelain', 'gone.txt'), 'D  gone.txt\n')
      yield* apply('unstage', 'gone.txt', [part(1, 2, 0, 0)])
      assert.strictEqual(staged('gone.txt'), 'b\n')
    }))

  test('can be of a file that git was only told about', ({ apply, commit, git, staged, write }) =>
    Effect.gen(function* () {
      commit({ 'a.txt': old })
      write('new.txt', 'a\nb\n')
      git('add', '--intent-to-add', 'new.txt')
      yield* apply('stage', 'new.txt', [part(0, 1, 0, 1)])
      assert.strictEqual(staged('new.txt'), 'a\n')
    }))

  test('can be of a renamed file', ({ apply, commit, git, staged, write }) =>
    Effect.gen(function* () {
      commit({ 'old.txt': `${old}7\n8\n9\n` })
      git('mv', 'old.txt', 'new.txt')
      write('new.txt', `ONE\n${`${old}7\n8\n`.slice(2)}NINE\n`)
      git('add', '.')
      yield* apply('unstage', 'new.txt', [part(0, 1, 0, 1)], 'old.txt')
      assert.strictEqual(staged('new.txt'), `${old}7\n8\nNINE\n`)
      assert.strictEqual(git('ls-files'), 'new.txt\n')
    }))

  test('keep line ends, and what is missing at the end', ({ apply, commit, git, root, staged, text, write }) =>
    Effect.gen(function* () {
      commit({ 'crlf.txt': 'a\r\nb\r\nc\r\n', 'open.txt': 'a\nb', 'empty.txt': '' })
      write('crlf.txt', 'A\r\nb\r\nC\r\n')
      yield* apply('stage', 'crlf.txt', [part(0, 1, 0, 1)])
      assert.strictEqual(staged('crlf.txt'), 'A\r\nb\r\nc\r\n')
      yield* apply('discard', 'crlf.txt', [part(2, 3, 2, 3)])
      assert.strictEqual(text('crlf.txt'), 'A\r\nb\r\nc\r\n')

      write('open.txt', 'A\nb\nc')
      yield* apply('stage', 'open.txt', [part(0, 1, 0, 1)])
      assert.strictEqual(staged('open.txt'), 'A\nb')
      yield* apply('stage', 'open.txt', [part(2, 2, 2, 3)])
      assert.strictEqual(git('diff', '--', 'open.txt'), '')
      write('empty.txt', 'x\ny\n')
      yield* apply('stage', 'empty.txt', [part(0, 1, 0, 1)])
      assert.strictEqual(staged('empty.txt'), 'x\n')

      // Git stores these with `\n`, whatever the file has.
      git('config', 'core.autocrlf', 'true')
      commit({ 'auto.txt': 'a\r\nb\r\nc\r\n' })
      assert.strictEqual(staged('auto.txt'), 'a\nb\nc\n')
      write('auto.txt', 'A\r\nb\r\nC\r\n')
      yield* apply('stage', 'auto.txt', [part(0, 1, 0, 1)])
      assert.strictEqual(staged('auto.txt'), 'A\nb\nc\n')
      yield* apply('discard', 'auto.txt', [part(2, 3, 2, 3)])
      assert.strictEqual(readFileSync(join(root, 'auto.txt'), 'utf8'), 'A\r\nb\r\nc\r\n')
    }))

  const odd = ['with space ', '"q" \\ü\t.txt', 'new\nline', '-n', ':(glob)*', '[a] b/ c.txt']
  test('do not mind odd names, settings or white space', ({ apply, commit, git, staged, write }) =>
    Effect.gen(function* () {
      git('config', 'apply.whitespace', 'fix')
      git('config', 'apply.ignoreWhitespace', 'change')
      commit(Object.fromEntries(odd.map((name) => [name, 'a\nb\nc\n'])))
      for (const name of odd) {
        write(name, 'a  \t\nb\nC\n')
        yield* apply('stage', name, [part(0, 1, 0, 1)])
        assert.strictEqual(staged(name), 'a  \t\nb\nc\n', name)
      }
    }))
  test('do not mind odd names of new files', ({ apply, staged, write }) =>
    Effect.gen(function* () {
      for (const name of odd) {
        write(name, 'x\ny\n')
        yield* apply('stage', name, [part(0, 0, 0, 1)])
        assert.strictEqual(staged(name), 'x\n', name)
      }
    }))

  test('are only taken from what is text', ({ apply, commit, root, staged, write }) =>
    Effect.gen(function* () {
      commit({ 'latin.txt': Buffer.from('caf\xe9\nb\n', 'latin1'), 'a.txt': old })
      write('latin.txt', Buffer.from('caf\xe9\nB\n', 'latin1'))
      assert.match(yield* refusal(apply('stage', 'latin.txt', [part(1, 2, 1, 2)])), /not in UTF-8/)
      symlinkSync('a.txt', join(root, 'link'))
      assert.match(yield* refusal(apply('stage', 'link', [part(0, 0, 0, 1)])), /is a link/)
      const outside = { comparison: { _tag: 'Unstaged' }, path: '../x', from: null, submodule: false } as const
      const all = { diff: outside, how: 'stage', parts: [part(0, 0, 0, 1)], seen: '' } as const
      assert.match(yield* refusal(applyParts(root, all)), /not a file of this repository/)
      write('new.txt', 'a\n')
      assert.match(yield* refusal(apply('discard', 'new.txt', [part(0, 0, 0, 2)])), /Discard all of new\.txt/)
      assert.isTrue(existsSync(join(root, 'new.txt')))
      assert.strictEqual(staged('a.txt'), old)
    }))

  test('are not taken when git stores another text than the file has', ({ apply, commit, git, text, write }) =>
    Effect.gen(function* () {
      git('config', 'filter.loud.clean', 'tr a-z A-Z')
      git('config', 'filter.loud.smudge', 'tr A-Z a-z')
      commit({ '.gitattributes': 'a.txt filter=loud\n', 'a.txt': 'a\nb\n' })
      write('a.txt', 'a\nc\n')
      for (const how of ['stage', 'discard'] as const)
        assert.match(yield* refusal(apply(how, 'a.txt', [part(1, 2, 1, 2)])), /another form/)
      assert.strictEqual(text('a.txt'), 'a\nc\n')
    }))

  test('come back after discarding, next to what changed since', ({ apply, commit, root, text, write }) =>
    Effect.gen(function* () {
      commit({ 'a.txt': old })
      write('a.txt', now)
      chmodSync(join(root, 'a.txt'), 0o755)
      const discarded = yield* apply('discard', 'a.txt', [part(1, 2, 1, 2)])
      assert(discarded !== null)
      write('a.txt', text('a.txt').replace('7', 'SEVEN'))
      yield* putBack(root, discarded)
      assert.strictEqual(text('a.txt'), now.replace('7', 'SEVEN'))
      assert.strictEqual(statSync(join(root, 'a.txt')).mode & 0o777, 0o755)
      write('a.txt', '1\nother\n3\n')
      assert.match(yield* refusal(putBack(root, discarded)), /same lines of a\.txt changed/)
      assert.strictEqual(text('a.txt'), '1\nother\n3\n')
    }))
})
