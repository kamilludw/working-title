import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer, Stream } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { runBranchAction } from '../src/backend/git/branches.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { agreeTo, listHeldBack, whoseCode } from '../src/backend/worktrees/heldBack.ts'
import * as Repo from '../src/backend/worktrees/repo.ts'
import { Commit } from '../src/shared/rpc/git.ts'

const HOOK = '.claude/settings.json'
const SERVERS = '.mcp.json'

/** `shop` and `colleague`, two clones of a remote with one commit on `main`. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'held-back-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const env = { ...process.env, HOME: dir, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_EDITOR: 'true' } as Env
  // The same author everywhere: that must not count.
  writeFileSync(join(dir, 'gitconfig'), '[user]\n  name = T\n  email = t@e\n[init]\n  defaultBranch = main\n')
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const commit = (folder: string, files: Readonly<Record<string, string>>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, name)), { recursive: true })
      writeFileSync(join(folder, name), text)
    }
    git(folder, 'add', '-f', '.')
    git(folder, 'commit', '-qm', 'Work')
  }
  git(dir, 'init', '-q', '--bare', 'remote.git')
  for (const name of ['shop', 'colleague']) git(dir, 'clone', '-q', 'remote.git', name)
  const [shop, colleague] = [join(dir, 'shop'), join(dir, 'colleague')]
  commit(shop, { 'a.txt': 'one\n', 'web/b.txt': 'one\n' })
  git(shop, 'push', '-q', 'origin', 'main')
  git(colleague, 'pull', '-q')
  git(colleague, 'switch', '-qc', 'theirs')
  /** A colleague's commit on their branch, which is then checked out here as it is. */
  const bring = (files: Readonly<Record<string, string>>) => {
    commit(colleague, files)
    git(colleague, 'push', '-q', 'origin', 'theirs')
    git(shop, 'fetch', '-q')
    git(shop, 'switch', '-q', 'theirs')
    git(shop, 'merge', '-q', '--ff-only', 'origin/theirs')
  }
  const tools = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(env))))
  const held = (folder = shop) =>
    Effect.gen(function* () {
      const files = yield* listHeldBack(folder)
      assert.strictEqual(yield* whoseCode(folder), files.length > 0 ? 'changed' : 'own')
      return files
    }).pipe(Effect.provide(tools))
  const names = (folder = shop) => Effect.map(held(folder), (files) => files.map(({ path }) => path))
  return { dir, shop, colleague, git, commit, bring, tools, held, names }
})

describe('what somebody else’s branch brings', () => {
  it.live('is held back until the user agrees to just that', () =>
    Effect.gen(function* () {
      const { bring, held, names, shop, tools } = yield* setup
      assert.deepStrictEqual(yield* names(), [])
      bring({ 'a.txt': 'two\n' })
      assert.deepStrictEqual(yield* names(), [])
      bring({ [HOOK]: '1', [SERVERS]: '1' })
      const seen = yield* held()
      assert.deepStrictEqual(yield* names(), [HOOK, SERVERS])
      yield* agreeTo(shop, seen.slice(0, 1)).pipe(Effect.provide(tools))
      assert.deepStrictEqual(yield* names(), [SERVERS])
      yield* agreeTo(shop, seen).pipe(Effect.provide(tools))
      assert.deepStrictEqual(yield* names(), [])
      bring({ [HOOK]: '2', 'a.txt': 'three\n' })
      assert.deepStrictEqual(yield* names(), [HOOK])
      // What the user saw before this change.
      yield* agreeTo(shop, seen).pipe(Effect.provide(tools))
      assert.deepStrictEqual(yield* names(), [HOOK])
    }),
  )

  it.live('stays theirs in a branch, commit or amend of the user’s', () =>
    Effect.gen(function* () {
      const { bring, commit, git, names, shop } = yield* setup
      bring({ [HOOK]: '1' })
      const theirs = git(shop, 'rev-parse', 'HEAD')
      git(shop, 'switch', '-qc', 'mine')
      assert.deepStrictEqual(yield* names(), [HOOK])
      commit(shop, { [HOOK]: '1 and mine' })
      assert.deepStrictEqual(yield* names(), [HOOK])
      git(shop, 'checkout', '-q', theirs)
      assert.deepStrictEqual(yield* names(), [HOOK])
      git(shop, 'commit', '-q', '--amend', '-m', 'Other words')
      assert.deepStrictEqual(yield* names(), [HOOK])
      git(shop, 'switch', '-qC', 'picked', 'main')
      commit(shop, { 'c.txt': 'mine\n' })
      assert.deepStrictEqual(yield* names(), [])
      git(shop, 'cherry-pick', theirs)
      assert.deepStrictEqual(yield* names(), [HOOK])
      git(shop, 'reset', '-q', '--hard', 'main')
      commit(shop, { 'c.txt': 'mine\n' })
      git(shop, 'merge', '-q', '-m', 'Take it', 'theirs')
      assert.deepStrictEqual(yield* names(), [HOOK])
    }),
  )

  it.live('stays theirs when their words are those of git’s own log', () =>
    Effect.gen(function* () {
      const { bring, colleague, commit, git, names, shop } = yield* setup
      bring({ [HOOK]: '1' })
      const words = "Merge made by the 'ort' strategy."
      git(colleague, 'commit', '-q', '--amend', '-m', words)
      git(colleague, 'push', '-qf', 'origin', 'theirs')
      git(colleague, 'switch', '-q', 'main')
      commit(colleague, { 'a.txt': 'two\n' })
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      git(shop, 'reset', '-q', '--hard', 'origin/theirs')
      const theirs = git(shop, 'rev-parse', 'HEAD')
      const last = () => git(shop, 'log', '-g', '-1', '--format=%gs')

      git(shop, 'switch', '-qc', 'picked', 'origin/main')
      git(shop, 'cherry-pick', theirs)
      assert.strictEqual(last(), `cherry-pick: ${words}`)
      assert.deepStrictEqual(yield* names(), [HOOK])
      for (const [name, ...how] of [
        ['rebased', 'rebase', '-q', 'origin/main'],
        ['pulled', 'pull', '-q', '--rebase', 'origin', 'main'],
      ] as const) {
        git(shop, 'switch', '-qc', name, theirs)
        git(shop, ...how)
        assert.include(git(shop, 'log', '-g', '--format=%gs'), `(pick): ${words}`)
        assert.deepStrictEqual(yield* names(), [HOOK], name)
      }
    }),
  )

  it.live('is not asked about when a pull request took it in from the main branch', () =>
    Effect.gen(function* () {
      const { bring, colleague, commit, git, names, shop, tools } = yield* setup
      bring({ 'b.txt': '1\n' })
      /** As “Update branch” on GitHub does, after somebody changed the file on main. */
      const takeIn = (text: string) => {
        git(colleague, 'switch', '-q', 'main')
        commit(colleague, { [HOOK]: text })
        git(colleague, 'switch', '-q', 'theirs')
        git(colleague, 'merge', '-q', '-m', 'Update', 'main')
        git(colleague, 'push', '-q', 'origin', 'main', 'theirs', 'theirs:release', 'theirs:refs/pull/7/head')
      }
      const source = { number: 7, remote: 'origin', base: 'release', head: 'theirs', isFork: false }
      takeIn('1')
      yield* Repo.catchUp(shop, 'theirs', source).pipe(Effect.provide(tools))
      assert.strictEqual(git(shop, 'show', `HEAD:${HOOK}`), '1')
      assert.deepStrictEqual(yield* names(), [])
      takeIn('2')
      yield* Repo.checkOutPullRequest(shop, source, Effect.void).pipe(Effect.provide(tools))
      assert.strictEqual(git(shop, 'show', `HEAD:${HOOK}`), '2')
      assert.deepStrictEqual(yield* names(), [])
    }),
  )

  it.live('is not asked about when it is the user’s own or the main branch’s', () =>
    Effect.gen(function* () {
      const { bring, colleague, commit, git, names, shop, tools } = yield* setup
      git(shop, 'switch', '-qc', 'mine')
      commit(shop, { [HOOK]: 'mine\nand\nmore\n' })
      assert.deepStrictEqual(yield* names(), [])
      commit(shop, { [HOOK]: 'mine, again\nand\nmore\n' })
      git(shop, 'commit', '-q', '--amend', '-m', 'Other words')
      assert.deepStrictEqual(yield* names(), [])
      git(shop, 'switch', '-qc', 'from-mine')
      assert.deepStrictEqual(yield* names(), [])

      git(colleague, 'switch', '-q', 'main')
      commit(colleague, { 'a.txt': 'two\n' })
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      git(shop, 'rebase', '-q', 'origin/main')
      assert.deepStrictEqual(yield* names(), [])
      const [tip = '', oldest = ''] = git(shop, 'rev-list', '--max-count=2', 'HEAD').split('\n')
      const squash = { _tag: 'Squash', message: 'One', oldest: Commit.make(oldest), tip: Commit.make(tip) } as const
      yield* Stream.runDrain(runBranchAction(shop, squash)).pipe(Effect.provide(tools))
      assert.strictEqual(git(shop, 'rev-list', '--count', 'origin/main..HEAD'), '1')
      assert.deepStrictEqual(yield* names(), [])

      // Both changed it, and git joins that by itself.
      commit(colleague, { [HOOK]: 'mine\nand\nmore\n' })
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      git(shop, 'switch', '-qC', 'joined', 'origin/main')
      commit(shop, { [HOOK]: 'mine, again\nand\nmore\n' })
      commit(colleague, { [HOOK]: 'mine\nand\nmore, by them\n' })
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      git(shop, 'merge', '-q', '-m', 'Update', 'origin/main')
      assert.deepStrictEqual(yield* names(), [])

      git(colleague, 'switch', '-q', 'theirs')
      bring({ [SERVERS]: '1' })
      assert.deepStrictEqual(yield* names(), [SERVERS])
      git(colleague, 'switch', '-q', 'main')
      git(colleague, 'merge', '--squash', 'theirs')
      git(colleague, 'commit', '-qm', 'Squashed')
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      assert.deepStrictEqual(yield* names(), [])
      git(shop, 'switch', '-q', 'main')
      git(shop, 'pull', '-q')
      assert.deepStrictEqual(yield* names(), [])
      // Main went on since: that isn't a change of this branch.
      commit(colleague, { [HOOK]: '3', [SERVERS]: '3' })
      git(colleague, 'push', '-q', 'origin', 'main')
      git(shop, 'fetch', '-q')
      assert.deepStrictEqual(yield* names(), [])
    }),
  )

  it.live('stays the user’s own once its branch and worktree are gone, also when that was rebased', () =>
    Effect.gen(function* () {
      const { bring, commit, dir, git, names, shop, tools } = yield* setup
      const child = join(dir, 'child')
      const finish = Effect.fnUntraced(function* (branch: string) {
        yield* Repo.removeWorktree(shop, child, false)
        yield* Repo.deleteBranch(shop, branch)
        // As git does after a while.
        git(shop, 'gc', '-q', '--prune=now')
      }, Effect.provide(tools))
      git(shop, 'switch', '-qc', 'feature')
      git(shop, 'worktree', 'add', '-q', '-b', 'child', child)
      commit(child, { [SERVERS]: '1' })
      git(shop, 'merge', '-q', '--ff-only', 'child')
      yield* finish('child')
      assert.deepStrictEqual(yield* names(), [])

      git(shop, 'worktree', 'add', '-q', '-b', 'next', child)
      commit(child, { [HOOK]: '1' })
      commit(shop, { 'a.txt': 'two\n' })
      git(child, 'rebase', '-q', 'feature')
      git(shop, 'merge', '-q', '--ff-only', 'next')
      yield* finish('next')
      assert.deepStrictEqual(yield* names(), [])

      // What came from somebody else is theirs, also after such a branch of it.
      bring({ [HOOK]: '2' })
      git(shop, 'worktree', 'add', '-q', '-b', 'on-theirs', child)
      commit(child, { [HOOK]: '2 and mine' })
      git(shop, 'merge', '-q', '--ff-only', 'on-theirs')
      yield* finish('on-theirs')
      assert.deepStrictEqual(yield* names(), [HOOK])
    }),
  )

  it.live('counts where an agent looks: here, above, behind a link and in capitals', () =>
    Effect.gen(function* () {
      const { bring, colleague, git, names, shop } = yield* setup
      bring({ 'api/.mcp.json': '1' })
      assert.deepStrictEqual(yield* names(join(shop, 'web')), [])
      bring({ [SERVERS]: '1', 'web/.codex/config.toml': '1' })
      assert.deepStrictEqual(yield* names(join(shop, 'web')), [SERVERS, 'web/.codex/config.toml'])
      assert.deepStrictEqual(yield* names(), [SERVERS])
      git(colleague, 'rm', '-q', SERVERS)
      symlinkSync('tools', join(colleague, '.claude'))
      bring({ 'tools/settings.json': '1' })
      assert.deepStrictEqual(yield* names(), ['tools/settings.json'])
      git(colleague, 'rm', '-q', '.claude')
      bring({ '.Claude/Settings.json': '1' })
      assert.deepStrictEqual(yield* names(), ['.Claude/Settings.json'])
    }),
  )

  it.live('is none of this in a fork’s branch, a folder without git or a repo without a main branch', () =>
    Effect.gen(function* () {
      const { bring, dir, git, shop, tools } = yield* setup
      bring({ [HOOK]: '1' })
      git(shop, 'config', 'branch.theirs.hearthside-fork', 'true')
      const run = Effect.provide(tools)
      assert.deepStrictEqual(yield* run(listHeldBack(shop)), [])
      assert.strictEqual(yield* run(whoseCode(shop)), 'strange')
      mkdirSync(join(dir, 'plain'))
      assert.strictEqual(yield* run(whoseCode(join(dir, 'plain'))), 'own')
      git(dir, 'init', '-q', '-b', 'trunk', 'new')
      assert.strictEqual(yield* run(whoseCode(join(dir, 'new'))), 'own')
    }),
  )
})
