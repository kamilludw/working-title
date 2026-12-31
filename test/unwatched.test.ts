import { execFileSync, spawn } from 'node:child_process'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { canBeMadeAgain, listOwnIgnored } from '../src/backend/worktrees/ignored.ts'
import * as Repo from '../src/backend/worktrees/repo.ts'
import { isWeekAgo, makeClockCheck, whyStays } from '../src/backend/worktrees/unwatched.ts'

const DAY = 24 * 60 * 60_000

describe('what goes unseen', () => {
  it('knows by its name what a tool makes again', () => {
    for (const path of [
      ...['node_modules/', 'apps/web/node_modules/', '.venv/lib/', 'dist/a.js', '.DS_Store', 'src/.DS_Store'],
      ...['src/__pycache__/', '.pytest_cache/', 'tsconfig.tsbuildinfo', '.eslintcache', 'target/', '.next/', '.turbo/'],
    ])
      assert.isTrue(canBeMadeAgain(path), path)
    for (const path of ['.env', 'outputs/', 'distance/', 'my-build/', 'cache.db', 'cached/', 'notes.txt'])
      assert.isFalse(canBeMadeAgain(path), path)
  })
  it('counts a week from the newest, and never by a moment that is unknown or still to come', () => {
    const now = 100 * DAY
    assert.isTrue(isWeekAgo([now - 7 * DAY, 0], now))
    assert.isFalse(isWeekAgo([now - 7 * DAY + 1, 0], now))
    assert.isFalse(isWeekAgo([0, null], now))
    assert.isFalse(isWeekAgo([0, now + 1], now))
  })
  it('does not believe a clock for a day after it was set, but a sleep is fine', () => {
    const isRight = makeClockCheck()
    assert.isTrue(isRight(1000 * DAY, 0))
    assert.isTrue(isRight(1002 * DAY + 5_000, 2 * DAY))
    assert.isFalse(isRight(1032 * DAY, 2 * DAY + 20_000))
    assert.isFalse(isRight(1032.5 * DAY, 2.5 * DAY))
    assert.isTrue(isRight(1033.1 * DAY, 3.1 * DAY))
    // Also when it is set back.
    assert.isFalse(isRight(1003.2 * DAY, 3.2 * DAY))
  })
})

/** A repo with an `.env`, and a worktree of a branch that was squashed into `main`, last used eight days ago. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'unwatched-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const [shop, tree, bin] = [join(dir, 'shop'), join(dir, 'shop-prices'), join(dir, 'bin')]
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${bin}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
  } as Env
  for (const folder of [shop, bin]) mkdirSync(folder)
  writeFileSync(join(dir, 'gitconfig'), '[user]\n  name = T > T\n  email = t@e\n')
  const gitAt = (days: number, cwd: string, ...args: ReadonlyArray<string>) => {
    const date = new Date(Date.now() - days * DAY).toISOString()
    return execFileSync('git', args, {
      cwd,
      env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim()
  }
  const git = (cwd: string, ...args: ReadonlyArray<string>) => gitAt(8, cwd, ...args)
  const write = (folder: string, name: string, text: string) => {
    mkdirSync(dirname(join(folder, name)), { recursive: true })
    writeFileSync(join(folder, name), text)
  }
  /** As if nobody had touched what git keeps of it for some days. */
  const rest = (days: number, folder = tree) => {
    const own = git(folder, 'rev-parse', '--absolute-git-dir')
    const at = new Date(Date.now() - days * DAY)
    for (const name of ['HEAD', 'index']) utimesSync(join(own, name), at, at)
  }
  git(shop, 'init', '-qb', 'main')
  write(shop, '.gitignore', 'node_modules\n.env*\noutputs\ncerts\n')
  write(shop, 'a.txt', 'one\n')
  git(shop, 'add', '.')
  git(shop, 'commit', '-qm', 'First')
  write(shop, '.env', 'KEY=1\n')
  const add = (path: string, branch: string) => {
    git(shop, 'worktree', 'add', '-q', '-b', branch, path)
    write(path, `${branch}.txt`, 'mine\n')
    git(path, 'add', '.')
    git(path, 'commit', '-qm', 'Work')
    git(shop, 'merge', '-q', '--squash', branch)
    git(shop, 'commit', '-qm', 'Merged')
    rest(8, path)
  }
  add(tree, 'prices')
  const tools = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(env))))
  const why = (path = tree, news: ReadonlyArray<number | null> = []) =>
    whyStays(shop, path, news).pipe(Effect.provide(tools))
  const look = (path = tree) =>
    Effect.gen(function* () {
      const worktree = (yield* Repo.listWorktrees(shop, [shop])).find((other) => other.path === path)
      if (!worktree) throw new Error('not listed')
      const { merged } = yield* Repo.inspect(shop, worktree, 'main', () => Effect.succeed(false))
      return { merged, ignored: yield* listOwnIgnored(path, shop) }
    }).pipe(Effect.provide(tools))
  return { add, bin, dir, git, gitAt, look, rest, shop, tools, tree, why, write }
})

describe('a merged worktree that nobody used for a week', () => {
  it.live('goes with its packages and the project’s own .env, also after git gc, and its branch stays', () =>
    Effect.gen(function* () {
      const { git, look, rest, shop, tools, tree, why, write } = yield* setup
      write(tree, 'node_modules/left/index.js', '')
      write(tree, '.env', 'KEY=1\n')
      write(tree, 'certs/dev.pem', 'same')
      write(shop, 'certs/dev.pem', 'same')
      const { ignored, merged } = yield* look()
      assert.deepStrictEqual({ ignored, merged }, { ignored: [], merged: true })
      assert.isNull(yield* why())
      git(shop, 'gc', '-q')
      assert.isNull(yield* why())
      yield* Repo.removeWorktree(shop, tree, false).pipe(Effect.provide(tools))
      assert.isFalse(existsSync(tree))
      assert.strictEqual(git(shop, 'branch', '--list', 'prices'), 'prices')
      // The rest(8) of the helper is what makes it old, so it has to matter.
      git(shop, 'worktree', 'add', '-q', tree, 'prices')
      assert.strictEqual(yield* why(), 'It was used in the last week.')
      rest(8)
      assert.isNull(yield* why())
    }),
  )

  it.live('stays for an ignored file that only it has, and names it', () =>
    Effect.gen(function* () {
      const { look, shop, tree, why, write } = yield* setup
      write(tree, '.env', 'KEY=2\n')
      assert.deepStrictEqual((yield* look()).ignored, [{ path: '.env', files: 1, repo: false }])
      assert.strictEqual(yield* why(), 'Only it has .env.')
      rmSync(join(tree, '.env'))
      write(tree, 'outputs/report.csv', 'a')
      assert.deepStrictEqual((yield* look()).ignored, [{ path: 'outputs/', files: 1, repo: false }])
      assert.strictEqual(yield* why(), 'Only it has outputs/.')
      // One file more than the project has is enough, and so is a link in place of the same text.
      write(shop, 'outputs/other.csv', 'a')
      assert.strictEqual(yield* why(), 'Only it has outputs/.')
      write(shop, 'outputs/report.csv', 'a')
      assert.isNull(yield* why())
      rmSync(join(tree, 'outputs/report.csv'))
      symlinkSync(join(shop, 'outputs/report.csv'), join(tree, 'outputs/report.csv'))
      assert.strictEqual(yield* why(), 'Only it has outputs/.')
    }),
  )

  it.live('counts what only it has in a folder, up to a thousand and one, and tells of a repo there', () =>
    Effect.gen(function* () {
      const { git, look, shop, tree, write } = yield* setup
      const own = Effect.map(look(), ({ ignored }) => ignored)
      mkdirSync(join(tree, 'outputs/empty'), { recursive: true })
      assert.deepStrictEqual(yield* own, [])
      for (const name of ['a', 'b', 'same']) write(tree, `outputs/deep/${name}`, name)
      write(shop, 'outputs/deep/a', 'x')
      write(shop, 'outputs/deep/same', 'same')
      assert.deepStrictEqual(yield* own, [{ path: 'outputs/', files: 2, repo: false }])
      git(tree, 'init', '-q', 'outputs/clone')
      write(tree, 'outputs/clone/c', 'c')
      assert.deepStrictEqual(yield* own, [{ path: 'outputs/', files: 3, repo: true }])
      for (let at = 0; at < 1100; at++) write(tree, `outputs/many/${at}`, '')
      assert.deepStrictEqual(yield* own, [{ path: 'outputs/', files: 1001, repo: true }])
    }),
  )

  it.live('takes a clone for the same by its size and time once it is too much to read', () =>
    Effect.gen(function* () {
      const { look, shop, tree } = yield* setup
      const [mine, theirs] = [tree, shop].map((folder) => join(folder, 'outputs/model.bin')) as [string, string]
      for (const file of [mine, theirs]) {
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, '')
        truncateSync(file, 201 * 1024 * 1024)
        utimesSync(file, 1_000, 1_000)
      }
      assert.deepStrictEqual((yield* look()).ignored, [])
      utimesSync(mine, 2_000, 2_000)
      assert.deepStrictEqual((yield* look()).ignored, [{ path: 'outputs/', files: 1, repo: false }])
    }),
  )

  it.live('stays after a commit, a switch or staging in that week, or with news in a chat', () =>
    Effect.gen(function* () {
      const { git, gitAt, rest, tree, why } = yield* setup
      const RECENT = 'It was used in the last week.'
      assert.strictEqual(yield* why(tree, [Date.now() - 6 * DAY]), RECENT)
      assert.strictEqual(yield* why(tree, [Date.now() - 8 * DAY, null]), RECENT)
      assert.strictEqual(yield* why(tree, [Date.now() + DAY]), RECENT)
      assert.isNull(yield* why(tree, [Date.now() - 8 * DAY]))
      rest(6)
      assert.strictEqual(yield* why(), RECENT)
      gitAt(6, tree, 'switch', '-q', '--detach')
      gitAt(6, tree, 'switch', '-q', 'prices')
      rest(8)
      assert.strictEqual(yield* why(), RECENT)
      git(tree, 'switch', '-q', '--detach')
      git(tree, 'switch', '-q', 'prices')
      rest(8)
      assert.isNull(yield* why())
      gitAt(6, tree, 'commit', '-q', '--allow-empty', '-m', 'More')
      git(tree, 'switch', '-q', '--detach')
      rest(8)
      assert.strictEqual(yield* why(), RECENT)
    }),
  )

  it.live('stays while it is locked, also by a Claude that is gone', () =>
    Effect.gen(function* () {
      const { add, git, shop, why } = yield* setup
      const own = join(shop, '.claude/worktrees/try-it')
      add(own, 'try-it')
      assert.isNull(yield* why(own))
      git(shop, 'worktree', 'lock', '--reason', 'claude session x (pid 999999)', own)
      assert.match((yield* why(own)) ?? '', /^It is locked/)
      git(shop, 'worktree', 'unlock', own)
      git(shop, 'worktree', 'lock', own)
      assert.match((yield* why(own)) ?? '', /^It is locked/)
    }),
  )

  it.live('stays while a program works in a folder of it, or has a file open', () =>
    Effect.gen(function* () {
      const { add, dir, tree, why, write } = yield* setup
      const named = join(dir, 'shop-é [x]')
      add(named, 'accent')
      write(tree, 'node_modules/server/index.js', '')
      const inside = Effect.fnUntraced(function* (command: string, args: ReadonlyArray<string>, cwd: string) {
        const child = spawn(command, args, { cwd, stdio: 'ignore' })
        yield* Effect.addFinalizer(() => Effect.sync(() => child.kill()))
        yield* Effect.promise(() => new Promise((done) => child.once('spawn', done)))
        yield* Effect.sleep('200 millis')
      })
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* inside('sleep', ['60'], join(tree, 'node_modules/server'))
          assert.strictEqual(yield* why(), 'A program works there.')
          assert.isNull(yield* why(named))
          yield* inside('sleep', ['60'], named)
          assert.strictEqual(yield* why(named), 'A program works there.')
        }),
      )
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* inside('tail', ['-f', join(tree, 'a.txt')], dir)
          assert.strictEqual(yield* why(), 'A program works there.')
        }),
      )
      yield* Effect.sleep('200 millis')
      assert.isNull(yield* why())
    }),
  )

  it.live('stays when it is not where git made it, a link, a copy or another app’s', () =>
    Effect.gen(function* () {
      const { add, dir, git, shop, tree, why } = yield* setup
      const [away, other] = [join(dir, 'away'), join(dir, '.codex/worktrees/1/shop')]
      add(other, 'other')
      assert.strictEqual(yield* why(other), 'Another app made it.')
      renameSync(tree, away)
      assert.match((yield* why()) ?? '', /^It is locked, not where/)
      assert.match((yield* why(away)) ?? '', /^It is locked, not where/)
      symlinkSync(away, tree)
      assert.match((yield* why()) ?? '', /^It is locked, not where/)
      rmSync(tree)
      cpSync(away, tree, { recursive: true, preserveTimestamps: true })
      // Git takes this one for the one it made, and so it is.
      assert.isNull(yield* why())
      // A repo of its own in that place isn't.
      rmSync(tree, { recursive: true })
      mkdirSync(tree)
      git(tree, 'init', '-q')
      assert.match((yield* why()) ?? '', /^It is locked, not where/)
      assert.match((yield* why(shop)) ?? '', /^It is locked, not where/)
    }),
  )

  it.live('stays with a submodule', () =>
    Effect.gen(function* () {
      const { dir, git, rest, shop, tree, why, write } = yield* setup
      const lib = join(dir, 'lib')
      write(lib, 'lib.txt', 'lib')
      git(lib, 'init', '-q')
      git(lib, 'add', '.')
      git(lib, 'commit', '-qm', 'Lib')
      git(tree, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', lib, 'lib')
      git(tree, 'commit', '-qm', 'Lib')
      git(shop, '-c', 'protocol.file.allow=always', 'merge', '-q', 'prices', '-m', 'Merged again')
      rest(8)
      assert.strictEqual(yield* why(), 'It has repos inside.')
    }),
  )

  it.live('stays when git or lsof fails, and when something is written while it looks', () =>
    Effect.gen(function* () {
      const { bin, tree, why } = yield* setup
      const real = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
      const fake = (when: string, then: string) => {
        writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *"${when}"*) ${then};; esac\nexec '${real}' "$@"\n`)
        chmodSync(join(bin, 'git'), 0o755)
      }
      for (const step of ['ls-files', 'log -1', 'status --porcelain']) {
        fake(step, 'echo broken >&2; exit 1')
        assert.strictEqual((yield* Effect.flip(why())).message, 'broken', step)
      }
      fake('ls-files', `echo KEY=3 > '${tree}/.env'`)
      assert.strictEqual(yield* why(), 'Only it has .env.')
      rmSync(join(tree, '.env'))
      fake('status --porcelain', `touch "$('${real}' rev-parse --absolute-git-dir)/index"`)
      assert.strictEqual(yield* why(), 'It changed meanwhile.')
      assert.include(readFileSync(join(tree, 'a.txt'), 'utf8'), 'one')
    }),
  )
})
