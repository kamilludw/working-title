import { execFileSync, spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Layer, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { runAction } from '../src/backend/git/actions.ts'
import { inspectBranch, runBranchAction } from '../src/backend/git/branches.ts'
import { readChanges } from '../src/backend/git/changes.ts'
import { recase } from '../src/backend/git/recase.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { isFromFork, markAsFork, readHead } from '../src/backend/worktrees/head.ts'
import { copyIncluded, reaches } from '../src/backend/worktrees/include.ts'
import * as Repo from '../src/backend/worktrees/repo.ts'
import { Rejected } from '../src/shared/rejected.ts'
import { Commit } from '../src/shared/rpc/git.ts'
import { branchIn } from '../src/shared/rpc/worktrees.ts'
import { ticketIn } from '../src/shared/ticket.ts'

/** A clone called `shop` of a remote with one commit on `main`, and a folder for fake tools. */
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'worktrees-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const shop = join(dir, 'shop')
  const env = {
    ...process.env,
    HOME: dir,
    PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
    GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
  } as Env
  writeFileSync(join(dir, 'gitconfig'), '[user]\n  name = T\n  email = t@e\n[init]\n  defaultBranch = main\n')
  const git = (cwd: string, ...args: ReadonlyArray<string>) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
  const write = (folder: string, files: Readonly<Record<string, string>>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(folder, name)), { recursive: true })
      writeFileSync(join(folder, name), text)
    }
  }
  const commit = (folder: string, files: Readonly<Record<string, string>>) => {
    write(folder, files)
    git(folder, 'add', '.')
    git(folder, 'commit', '-qm', 'Work')
  }
  const fakeGh = (script: string) => {
    write(dir, { 'bin/gh': `#!/bin/sh\n${script}\n` })
    chmodSync(join(dir, 'bin/gh'), 0o755)
  }
  fakeGh('exit 1')
  git(dir, 'init', '-q', '--bare', 'remote.git')
  git(dir, 'clone', '-q', 'remote.git', 'shop')
  commit(shop, { 'a.txt': 'one\n', '.gitignore': 'node_modules\n.env*\nsecret/\n' })
  git(shop, 'push', '-q', 'origin', 'main')
  const tools = Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(env))))
  const add = (branch: string) =>
    Repo.addWorktree(shop, branch, Effect.void).pipe(Effect.map(({ worktree }) => worktree.path))
  const stateOf = Effect.fnUntraced(function* (path: string) {
    const worktree = (yield* Repo.listWorktrees(shop, [])).find((other) => other.path === path)
    assert.isDefined(worktree)
    if (!worktree) throw new Error()
    return yield* Repo.inspect(shop, worktree, yield* Repo.defaultBranch(shop), (branch) =>
      Repo.mergedOnGitHub(shop, branch).pipe(Effect.provide(tools)),
    )
  })
  return { dir, shop, git, write, commit, fakeGh, tools, add, stateOf }
})

describe('worktree names', () => {
  it('finds the ticket of a branch', () => {
    assert.strictEqual(ticketIn('feature.ADPLAT-1234.fix-x'), 'ADPLAT-1234')
    assert.strictEqual(ticketIn('ADPLAT-1/fix'), 'ADPLAT-1')
    assert.isNull(ticketIn('upgrade-node-26'))
    assert.isNull(ticketIn('main'))
    // Names of standards look the same.
    assert.isNull(ticketIn('read files as UTF-8'))
    assert.strictEqual(ticketIn('SHA-256 for ADPLAT-7'), 'ADPLAT-7')
  })
  it('names the folder after the ticket, or else the branch', () => {
    assert.strictEqual(Repo.slugOf('feature.ADPLAT-1234.fix-x'), 'adplat1234')
    assert.strictEqual(Repo.slugOf('feature/New_Thing!'), 'feature-new-thing')
    assert.strictEqual(Repo.slugOf('新しい'), 'worktree')
  })
  it('only opens ignored folders that a pattern names', () => {
    assert.isFalse(reaches('.env', 'node_modules/'))
    assert.isTrue(reaches('node_modules', 'apps/web/node_modules/'))
    assert.isTrue(reaches('secret/keys/*.json', 'secret/'))
    assert.isFalse(reaches('/secret', 'apps/secret/'))
    assert.isTrue(reaches('.env*', 'apps/.env.d/'))
    assert.isTrue(reaches('**/secret/*.json', 'apps/web/secret/'))
    assert.isTrue(reaches('apps/**/secret/*.json', 'apps/web/api/secret/'))
    assert.isTrue(reaches('apps/**', 'apps/web/dist/'))
    assert.isFalse(reaches('**/.env', 'apps/node_modules/'))
  })
})

describe('worktrees', () => {
  it.live('makes a folder per branch, from what is on the remote', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools } = yield* setup
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      commit(join(dir, 'colleague'), { 'b.txt': 'new\n' })
      git(join(dir, 'colleague'), 'push', '-q', 'origin', 'main', 'main:theirs')
      git(shop, 'branch', 'mine')
      yield* Effect.gen(function* () {
        const { notices, worktree } = yield* Repo.addWorktree(shop, 'feature.ADPLAT-12.x', Effect.void)
        assert.deepStrictEqual(worktree, { path: join(dir, 'shop-adplat12'), base: 'origin/main' })
        assert.deepStrictEqual(notices, [])
        assert.isTrue(existsSync(join(worktree.path, 'b.txt')))
        assert.throws(() => git(worktree.path, 'rev-parse', '@{upstream}'))
        assert.strictEqual(yield* add('bugfix.ADPLAT-12.y'), join(dir, 'shop-adplat12-2'))

        const theirs = yield* add('theirs')
        assert.strictEqual(git(theirs, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/theirs')
        assert.isFalse(existsSync(join(yield* add('mine'), 'b.txt')))

        assert.strictEqual(yield* Repo.branchFrom(shop, ' origin/fix login '), 'fix-login')
        assert.include((yield* Effect.flip(Repo.branchFrom(shop, 'mine'))).message, 'already open in shop-mine')
        for (const bad of ['', '--force', 'a..b', '@{-1}'])
          assert.isDefined(yield* Effect.flip(Repo.branchFrom(shop, bad)))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells a branch of a fork by where it comes from', () =>
    Effect.gen(function* () {
      const { git, shop, tools } = yield* setup
      git(shop, 'remote', 'set-url', 'origin', 'git@github.com:Kim/Shop.git')
      git(shop, 'remote', 'add', 'friend', 'https://github.com/friend/shop')
      for (const [key, remote, isStrangers] of [
        ['remote', 'https://github.com/stranger/shop.git', true],
        ['remote', 'git@github.com:stranger/shop.git', true],
        ['pushRemote', 'ssh://git@github.com/stranger/shop.git', true],
        ['remote', 'https://github.com/kim/shop.git', false],
        ['remote', 'https://github.com/friend/shop.git', false],
        ['remote', 'origin', false],
        ['remote', 'friend', false],
        // Another branch here, and a remote that was removed.
        ['remote', '.', false],
        ['remote', 'team/gone', false],
      ] as const) {
        git(shop, 'config', 'branch.patch.merge', 'refs/heads/patch')
        git(shop, 'config', `branch.patch.${key}`, remote)
        assert.strictEqual(yield* Repo.hasForksCode(shop, 'patch').pipe(Effect.provide(tools)), isStrangers, remote)
        git(shop, 'config', '--remove-section', 'branch.patch')
      }
    }),
  )

  it.live('tells a fork’s commit that is checked out without a branch, until a server’s branch has it', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const remote = join(dir, 'remote.git')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      const theirs = join(dir, 'colleague')
      git(theirs, 'switch', '-qc', 'patch')
      commit(theirs, { 'a.txt': 'theirs\n' })
      git(theirs, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head')
      yield* Effect.gen(function* () {
        const isStrange = Repo.isStrange(shop)
        // A commit of one's own, and one that the server's branch has.
        git(shop, 'checkout', '-q', '--detach')
        commit(shop, { 'b.txt': 'mine\n' })
        assert.isFalse(yield* isStrange)
        git(shop, 'commit', '-q', '--amend', '-m', 'Say how to get to FETCH_HEAD')
        assert.isFalse(yield* isStrange)
        git(shop, 'fetch', '-q', 'origin', 'main')
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        commit(shop, { 'b.txt': 'mine too\n' })
        assert.isFalse(yield* isStrange)

        git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head')
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        assert.isTrue(yield* isStrange)
        commit(shop, { 'b.txt': 'on top\n' })
        assert.isTrue(yield* isStrange)
        git(shop, 'commit', '-q', '--amend', '-m', 'Other words')
        assert.isTrue(yield* isStrange)
        git(shop, 'switch', '-q', 'main')
        assert.isFalse(yield* isStrange)
        // Git's log then only has its number.
        git(shop, 'checkout', '-q', '@{-1}~1')
        assert.isTrue(yield* isStrange)
        git(shop, 'switch', '-qc', 'mine')
        git(shop, 'switch', '-q', 'main')
        git(shop, 'checkout', '-q', '--detach')
        assert.isFalse(yield* isStrange)
        git(shop, 'reset', '-q', '--hard', 'mine')
        assert.isTrue(yield* isStrange)

        git(remote, 'update-ref', 'refs/heads/main', 'refs/pull/7/head')
        git(shop, 'fetch', '-q', 'origin')
        assert.isFalse(yield* isStrange)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells a branch that was made of a fork’s commit, or set to it, with git alone', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      const theirs = join(dir, 'colleague')
      git(theirs, 'switch', '-qc', 'patch')
      commit(theirs, { 'a.txt': 'theirs\n' })
      git(theirs, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head', 'main:release')
      yield* Effect.gen(function* () {
        const isStrange = Repo.isStrange(shop)
        // Commits of one's own, made without a branch.
        git(shop, 'checkout', '-q', '--detach')
        commit(shop, { 'b.txt': 'mine\n' })
        git(shop, 'switch', '-qc', 'own')
        assert.isFalse(yield* isStrange)
        for (const name of ['old', 'reused', 'reset']) git(shop, 'branch', name, 'main')

        git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head')
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        git(shop, 'switch', '-qc', 'after')
        assert.isTrue(yield* isStrange)
        commit(shop, { 'b.txt': 'on top\n' })
        assert.isTrue(yield* isStrange)
        git(shop, 'commit', '-q', '--amend', '-m', 'Other words')
        git(shop, 'branch', '-m', 'renamed')
        assert.isTrue(yield* isStrange)

        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        commit(shop, { 'b.txt': 'on top too\n' })
        git(shop, 'switch', '-qc', 'after-commit')
        assert.isTrue(yield* isStrange)
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        git(shop, 'commit', '-q', '--amend', '-m', 'Again')
        git(shop, 'switch', '-qc', 'after-amend')
        assert.isTrue(yield* isStrange)
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        git(shop, 'switch', '-qC', 'reused')
        assert.isTrue(yield* isStrange)

        git(shop, 'switch', '-qC', 'old', 'FETCH_HEAD')
        assert.isTrue(yield* isStrange)
        git(shop, 'switch', '-q', 'reset')
        git(shop, 'reset', '-q', '--hard', 'FETCH_HEAD')
        assert.isTrue(yield* isStrange)
        // Used for one's own work again.
        git(shop, 'reset', '-q', '--hard', 'main')
        commit(shop, { 'b.txt': 'mine again\n' })
        assert.isFalse(yield* isStrange)
        // A branch that the remote has.
        git(shop, 'fetch', '-q', 'origin', 'release')
        git(shop, 'reset', '-q', '--hard', 'FETCH_HEAD')
        commit(shop, { 'b.txt': 'on a release\n' })
        assert.isFalse(yield* isStrange)
        git(shop, 'switch', '-q', 'own')
        assert.isFalse(yield* isStrange)

        git(join(dir, 'remote.git'), 'update-ref', 'refs/heads/main', 'refs/pull/7/head')
        git(shop, 'fetch', '-q', 'origin')
        for (const name of ['renamed', 'after-commit', 'reused', 'old']) {
          git(shop, 'switch', '-q', name)
          assert.isFalse(yield* isStrange, name)
        }
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells a branch that git itself made of a pull request, until a server’s branch has it', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      const theirs = join(dir, 'colleague')
      git(theirs, 'switch', '-qc', 'patch')
      commit(theirs, { 'a.txt': 'theirs\n' })
      git(theirs, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head', 'main:release')
      git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head:pr-7', 'release:release')
      git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head')
      git(shop, 'branch', 'made', 'FETCH_HEAD')
      const areStrange = Effect.forEach(['pr-7', 'made', 'release'], (branch) => Repo.hasForksCode(shop, branch)).pipe(
        Effect.provide(tools),
      )
      assert.deepStrictEqual(yield* areStrange, [true, true, false])
      git(shop, 'switch', '-q', 'pr-7')
      commit(shop, { 'b.txt': 'on top\n' })
      assert.deepStrictEqual(yield* areStrange, [true, true, false])
      git(join(dir, 'remote.git'), 'update-ref', 'refs/heads/main', 'refs/pull/7/head')
      git(shop, 'fetch', '-q', 'origin')
      assert.deepStrictEqual(yield* areStrange, [false, false, false])
    }),
  )

  it.live('takes no branch of one’s own for a stranger’s because git fetched it by itself', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const areStrange = (...branches: ReadonlyArray<string>) =>
        Effect.forEach(branches, (branch) => Repo.hasForksCode(shop, branch)).pipe(Effect.provide(tools))
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      const theirs = join(dir, 'colleague')
      git(theirs, 'switch', '-qc', 'patch')
      commit(theirs, { 'a.txt': 'theirs\n' })
      git(theirs, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head', 'HEAD:feature')
      // As in a clone of a single branch, where no `origin/feature` ever comes.
      git(shop, 'config', 'remote.origin.fetch', '+refs/heads/main:refs/remotes/origin/main')
      git(shop, 'fetch', '-q', '--no-tags', 'origin', 'feature:feature')
      assert.deepStrictEqual(yield* areStrange('feature'), [false])

      git(shop, 'fetch', '-q', 'origin', '+pull/7/head:pr-7', 'pull/7/head:amended')
      git(shop, 'fetch', '-q', theirs, 'patch:by-address')
      git(shop, 'switch', '-q', 'amended')
      git(shop, 'commit', '-q', '--amend', '-m', 'Other words')
      git(shop, 'switch', '-q', 'pr-7')
      assert.deepStrictEqual(yield* areStrange('pr-7', 'amended', 'by-address'), [true, true, true])
      // Used for something else, and then back again.
      git(shop, 'reset', '-q', '--hard', 'origin/main')
      commit(shop, { 'b.txt': 'mine\n' })
      assert.deepStrictEqual(yield* areStrange('pr-7'), [false])
      git(shop, 'reset', '-q', '--hard', 'pr-7@{2}')
      assert.deepStrictEqual(yield* areStrange('pr-7'), [true])
    }),
  )

  it.live('tells a fork’s commit without a branch also once it was written anew', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      const theirs = join(dir, 'colleague')
      git(theirs, 'switch', '-qc', 'patch')
      commit(theirs, { 'a.txt': 'theirs\n' })
      git(theirs, 'push', '-q', 'origin', 'HEAD:refs/pull/7/head')
      yield* Effect.gen(function* () {
        const isStrange = Repo.isStrange(shop)
        const comeBack = Effect.suspend(() => {
          git(shop, 'switch', '-q', 'main')
          git(shop, 'switch', '-q', '--detach', '@{-1}')
          return isStrange
        })
        commit(shop, { 'c.txt': 'not pushed\n' })

        git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head')
        git(shop, 'checkout', '-q', 'FETCH_HEAD')
        git(shop, 'commit', '-q', '--amend', '-m', 'Again')
        assert.isTrue(yield* comeBack)
        git(shop, 'rebase', '-q', 'main')
        assert.isTrue(yield* comeBack)

        // What it was put on is still one's own.
        git(shop, 'checkout', '-q', '--detach', 'main')
        commit(shop, { 'd.txt': 'mine\n' })
        assert.isFalse(yield* isStrange)

        // Taken in under its new number, and gone on from.
        git(shop, 'switch', '-q', '--detach', '@{-1}')
        assert.isTrue(yield* isStrange)
        git(shop, 'push', '-q', 'origin', 'HEAD:main')
        git(shop, 'switch', '-q', 'main')
        git(shop, 'merge', '-q', '--ff-only', 'origin/main')
        commit(shop, { 'd.txt': 'mine too\n' })
        git(shop, 'checkout', '-q', '--detach')
        assert.isFalse(yield* isStrange)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('takes a folder for a stranger’s when git can’t say, unless it was known before', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const plain = join(dir, 'plain')
      mkdirSync(plain)
      git(shop, 'switch', '-qc', 'theirs')
      commit(shop, { 'a.txt': 'theirs\n' })
      yield* Effect.gen(function* () {
        assert.isFalse(yield* Repo.seemsStrange(plain))
        assert.isFalse(yield* Repo.seemsStrange(shop))
        git(shop, 'config', 'branch.theirs.merge', 'refs/pull/7/head')
        assert.isTrue(yield* Repo.seemsStrange(shop))
        commit(shop, { 'a.txt': 'more\n' })
        assert.throws(() => git(shop, 'rebase', '-q', '--exec', 'false', 'HEAD~1'))
        assert.isTrue(yield* Repo.seemsStrange(shop))
        // Git can't be started there.
        assert.isTrue(yield* Repo.seemsStrange(join(dir, 'gone')))
        assert.isFalse(yield* Repo.seemsStrange(join(dir, 'gone'), false))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('still makes one when the remote can’t be reached, and without a remote', () =>
    Effect.gen(function* () {
      const { dir, git, shop, tools } = yield* setup
      git(shop, 'remote', 'set-url', 'origin', join(dir, 'nowhere'))
      yield* Effect.gen(function* () {
        const { notices, worktree } = yield* Repo.addWorktree(shop, 'x', Effect.void)
        assert.include(notices[0], 'Could not fetch')
        assert.isTrue(existsSync(worktree.path))
        git(shop, 'remote', 'remove', 'origin')
        assert.deepStrictEqual(yield* Repo.addWorktree(shop, 'y', Effect.void), {
          isFork: false,
          notices: [],
          worktree: { path: join(dir, 'shop-y'), base: 'main' },
        })
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('says why the server refused, not what ssh warned of before', () =>
    Effect.gen(function* () {
      const { dir, git, shop, tools, write } = yield* setup
      git(shop, 'remote', 'set-url', 'origin', 'git@example.com:acme/shop.git')
      const denied = 'git@example.com: Permission denied (publickey).'
      const cases = [
        [denied, denied],
        [
          `** WARNING: connection is not using a post-quantum key exchange algorithm.\n** Be careful.\n${denied}`,
          denied,
        ],
        [`Warning: Permanently added 'example.com' (ED25519) to the list of known hosts.\n${denied}`, denied],
        [
          `@@@@@@@@@@\n@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @\n@@@@@@@@@@\nSomeone could be listening!\nHost key verification failed.`,
          'Host key verification failed.',
        ],
        [
          'remote: \nremote: ========\nremote: ERROR: Repository not found.\nremote: \nremote: ========',
          'ERROR: Repository not found.',
        ],
        [
          "ERROR: The `acme' organization has enabled or enforced SAML SSO.\nTo access this repository, you must use the HTTPS remote.\nVisit https://docs.github.com/articles/saml for more information.\n",
          "ERROR: The `acme' organization has enabled or enforced SAML SSO.",
        ],
      ] as const
      yield* Effect.gen(function* () {
        for (const [index, [said, reason]] of cases.entries()) {
          write(dir, { 'bin/ssh': `#!/bin/sh\ncat >&2 <<'END'\n${said}\nEND\nexit 255\n` })
          chmodSync(join(dir, 'bin/ssh'), 0o755)
          const { notices } = yield* Repo.addWorktree(shop, `x${index}`, Effect.void)
          assert.strictEqual(notices[0], `Could not fetch, so this starts from what was fetched last. ${reason}`)
        }
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('starts at a chosen branch, and compares with that until it is merged', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      git(colleague, 'switch', '-qc', 'parent')
      commit(colleague, { 'b.txt': 'b\n' })
      git(colleague, 'push', '-q', 'origin', 'parent')
      git(shop, 'fetch', '-q')
      commit(colleague, { 'b.txt': 'b\nc\n' })
      git(colleague, 'push', '-q', 'origin', 'parent')
      yield* Effect.gen(function* () {
        const from = (branch: string, base: string) =>
          Repo.addWorktree(shop, branch, Effect.void, { _tag: 'Branch', name: base })
        const mergeBase = (branch: string) =>
          git(shop, 'config', '--default=', '--get', `branch.${branch}.gh-merge-base`)
        const nameOfBase = (path: string) =>
          Effect.map(readChanges(path, 'origin/parent', 'branch'), (it) => it._tag === 'Repository' && it.base?.from)

        const { notices, worktree } = yield* from('child', 'origin/parent')
        assert.deepStrictEqual([worktree.base, notices], ['origin/parent', []])
        assert.strictEqual(git(worktree.path, 'rev-parse', 'HEAD'), git(colleague, 'rev-parse', 'HEAD'))
        assert.strictEqual(mergeBase('child'), 'parent')
        // Not what only exists here: GitHub doesn't know it.
        git(shop, 'branch', 'local', 'main')
        const local = yield* from('child-2', 'local')
        assert.deepStrictEqual([local.worktree.base, mergeBase('child-2')], ['local', ''])
        // Commits that aren't pushed count.
        const parent = yield* add('parent')
        commit(parent, { 'mine.txt': '' })
        const ahead = yield* from('child-3', 'parent')
        assert.strictEqual(git(ahead.worktree.path, 'rev-parse', 'HEAD'), git(parent, 'rev-parse', 'HEAD'))
        assert.deepStrictEqual([ahead.worktree.base, mergeBase('child-3')], ['parent', 'parent'])
        commit(ahead.worktree.path, { 'own.txt': '' })
        assert.strictEqual(yield* Repo.baseOf(shop, 'child-3'), 'parent')
        // One that exists starts where it is.
        const existing = yield* from('local', 'origin/parent')
        assert.deepStrictEqual([existing.worktree.base, mergeBase('local')], ['origin/main', ''])
        assert.include((yield* Effect.flip(from('child-4', 'nowhere'))).message, 'no branch nowhere')

        commit(worktree.path, { 'd.txt': '' })
        assert.strictEqual(yield* nameOfBase(worktree.path), 'origin/parent')
        // Also for the next chat there, and when it is opened again after a clean-up.
        assert.strictEqual(yield* Repo.baseOf(shop, 'child'), 'origin/parent')
        yield* Repo.removeWorktree(shop, worktree.path, false)
        const again = yield* Repo.addWorktree(shop, 'child', Effect.void)
        assert.deepStrictEqual(again.worktree, worktree)
        for (const branch of ['child-2', 'main', null])
          assert.strictEqual(yield* Repo.baseOf(shop, branch), 'origin/main')
        git(colleague, 'switch', '-q', 'main')
        git(colleague, 'merge', '-q', '--squash', 'parent')
        git(colleague, 'commit', '-qm', 'Squashed')
        commit(colleague, { 'e.txt': '' })
        git(colleague, 'push', '-q', 'origin', 'main')
        git(shop, 'fetch', '-q')
        assert.strictEqual(yield* nameOfBase(worktree.path), 'origin/main')
        // A pull request into a branch that main has too is still one into that.
        git(shop, 'config', '--unset', 'branch.child.hearthside-parent')
        assert.strictEqual(yield* nameOfBase(worktree.path), 'origin/parent')
        git(shop, 'update-ref', '-d', 'refs/remotes/origin/parent')
        assert.strictEqual(yield* Repo.baseOf(shop, 'child'), 'origin/main')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('starts at a chosen branch, not at a tag of the same name', () =>
    Effect.gen(function* () {
      const { commit, git, shop, tools } = yield* setup
      git(shop, 'switch', '-qc', 'v2.3')
      git(shop, 'push', '-q', 'origin', 'v2.3')
      git(shop, 'tag', 'v2.3')
      commit(shop, { 'b.txt': 'not pushed\n' })
      yield* Effect.gen(function* () {
        const { worktree } = yield* Repo.addWorktree(shop, 'child', Effect.void, { _tag: 'Branch', name: 'v2.3' })
        assert.strictEqual(git(worktree.path, 'rev-parse', 'HEAD'), git(shop, 'rev-parse', 'HEAD'))
        assert.strictEqual(worktree.base, 'v2.3')
        assert.strictEqual(git(shop, 'config', '--get', 'branch.child.hearthside-parent'), 'v2.3')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('stays with a chosen branch that had nothing of its own yet, such as a new release', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      // This clone has yet to hear of the main that the release was cut from.
      commit(colleague, { 'b.txt': '' })
      git(colleague, 'push', '-q', 'origin', 'main', 'main:release')
      yield* Effect.gen(function* () {
        git(shop, 'fetch', '-q', 'origin', 'release:refs/remotes/origin/release')
        git(shop, 'update-ref', 'refs/remotes/origin/main', 'main')
        const { worktree } = yield* Repo.addWorktree(shop, 'fix', Effect.void, {
          _tag: 'Branch',
          name: 'origin/release',
        })
        commit(colleague, { 'c.txt': '' })
        git(colleague, 'push', '-q', 'origin', 'main')
        git(shop, 'fetch', '-q')
        commit(worktree.path, { 'fix.txt': '' })
        const changes = yield* readChanges(worktree.path, worktree.base, 'branch')
        assert.deepStrictEqual(changes._tag === 'Repository' && changes.base, {
          from: 'origin/release',
          ahead: 1,
          behind: 0,
        })
        assert.strictEqual(git(shop, 'config', '--get', 'branch.fix.gh-merge-base'), 'release')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('copies ignored files that are listed, and only those', () =>
    Effect.gen(function* () {
      const { add, dir, shop, tools, write } = yield* setup
      write(shop, {
        '.worktreeinclude': '# local settings\n.env*\n!.env.example\nsecret/*.json\nnotes.txt\na.txt\n',
        '.env': 'A=1',
        'apps/web/.env.local': 'B=2',
        '.env.example': '',
        'secret/key.json': '{}',
        'secret/other': '',
        'node_modules/x/.env': '',
        'notes.txt': 'not ignored',
      })
      yield* Effect.gen(function* () {
        const path = yield* add('x')
        write(path, { '.env': 'mine' })
        yield* copyIncluded(shop, path)
        assert.strictEqual(readFileSync(join(path, '.env'), 'utf8'), 'mine')
        assert.strictEqual(readFileSync(join(path, 'apps/web/.env.local'), 'utf8'), 'B=2')
        assert.isTrue(existsSync(join(path, 'secret/key.json')))
        for (const name of ['.env.example', 'secret/other', 'node_modules', 'notes.txt'])
          assert.isFalse(existsSync(join(path, name)), name)
        yield* copyIncluded(dir, path)
        // From a project below the top, all of the same repo.
        const other = yield* add('y')
        yield* copyIncluded(join(shop, 'apps/web'), other)
        for (const name of ['.env', 'apps/web/.env.local', 'secret/key.json'])
          assert.isTrue(existsSync(join(other, name)), name)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('brings a folder that is listed as a whole over in one step', () =>
    Effect.gen(function* () {
      const { add, git, shop, tools, write } = yield* setup
      write(shop, {
        '.gitignore': 'node_modules\nw\ncache/\n',
        '.worktreeinclude': 'node_modules/\ndata/\ncache/\n',
        'node_modules/zod/index.js': 'zod',
        'apps/web/node_modules/a/index.js': 'a',
        'data/w/kept': '',
        'data/new': 'not ignored',
        'cache/python/pyvenv.cfg': '',
        'cache/b': '',
      })
      symlinkSync('zod', join(shop, 'node_modules/link'))
      yield* Effect.gen(function* () {
        const exec = yield* Exec
        const cloned: Array<string> = []
        /** `osascript` as it is, or something else instead. */
        const copy = (path: string, instead?: (run: ReturnType<typeof exec.run>) => ReturnType<typeof exec.run>) =>
          copyIncluded(shop, path).pipe(
            Effect.provideService(Exec, {
              run: (command, args, options) => {
                const run = exec.run(command, args, options)
                if (command !== 'osascript') return run
                cloned.push(
                  ...args
                    .filter((arg) => arg.startsWith(shop) && !arg.includes('/.git/'))
                    .map((arg) => arg.slice(shop.length + 1)),
                )
                return instead ? instead(run) : run
              },
            }),
          )
        const arrived = (path: string) => {
          for (const name of [
            'node_modules/zod/index.js',
            'apps/web/node_modules/a/index.js',
            'data/w/kept',
            'cache/b',
          ])
            assert.isTrue(existsSync(join(path, name)), name)
          for (const name of ['data/new', 'cache/python']) assert.isFalse(existsSync(join(path, name)), name)
          assert.strictEqual(readlinkSync(join(path, 'node_modules/link')), 'zod')
        }
        const nothingLeft = (path: string) =>
          assert.isEmpty(
            readdirSync(git(path, 'rev-parse', '--absolute-git-dir')).filter((it) => /hearthside/.test(it)),
          )
        const path = yield* add('x')
        yield* copy(path)
        arrived(path)
        nothingLeft(path)
        assert.sameMembers(cloned.splice(0), ['node_modules/', 'apps/web/node_modules/'])

        // As on a disk that has no clones.
        const other = yield* add('y')
        yield* copy(other, () => Effect.succeed({ code: 0, stdout: '-1 -1', stderr: '' }))
        arrived(other)
        nothingLeft(other)
        const broken = yield* add('z')
        yield* copy(broken, () => Effect.fail(new Rejected({ message: 'osascript took too long' })))
        arrived(broken)

        // One that is there already keeps what it has.
        const own = yield* add('own')
        write(own, { 'node_modules/zod/index.js': 'mine' })
        cloned.length = 0
        yield* copy(own)
        arrived(own)
        assert.strictEqual(readFileSync(join(own, 'node_modules/zod/index.js'), 'utf8'), 'mine')
        assert.deepStrictEqual(cloned, ['apps/web/node_modules/'])

        // Stopped in the middle.
        const stopped = yield* add('stopped')
        const begun = yield* Deferred.make<void>()
        const copying = yield* Effect.forkChild(
          copy(stopped, (run) => Effect.andThen(Effect.andThen(run, Deferred.succeed(begun, undefined)), Effect.never)),
        )
        yield* Deferred.await(begun)
        yield* Fiber.interrupt(copying)
        for (const name of ['node_modules', 'apps/web/node_modules'])
          assert.isFalse(existsSync(join(stopped, name)), name)
        nothingLeft(stopped)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('leaves out a virtualenv, which would run the code of the old folder', () =>
    Effect.gen(function* () {
      const { add, shop, tools, write } = yield* setup
      write(shop, {
        '.gitignore': '.venv\n.env\nsecret/\n',
        '.worktreeinclude': '.venv\n.env\nsecret\n',
        '.env': '',
        '.venv/pyvenv.cfg': '',
        '.venv/bin/pytest': '',
        'secret/python/pyvenv.cfg': '',
        'secret/python/bin/pytest': '',
        'secret/.venv/key.json': '',
      })
      yield* Effect.gen(function* () {
        const path = yield* add('x')
        assert.sameMembers([...(yield* copyIncluded(shop, path))], ['.venv', 'secret/python'])
        for (const name of ['.env', 'secret/.venv/key.json']) assert.isTrue(existsSync(join(path, name)), name)
        for (const name of ['.venv', 'secret/python']) assert.isFalse(existsSync(join(path, name)), name)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells merged work from new and unfinished work', () =>
    Effect.gen(function* () {
      const { add, commit, fakeGh, git, shop, stateOf, tools } = yield* setup
      yield* Effect.gen(function* () {
        const [fresh, open, squashed, joined, github] = yield* Effect.forEach(
          ['fresh', 'open', 'squashed', 'joined', 'github'],
          add,
        )
        if (!fresh || !open || !squashed || !joined || !github) return
        commit(open, { 'open.txt': '1' })
        commit(squashed, { 's.txt': '1' })
        commit(squashed, { 's.txt': '2' })
        commit(joined, { 'j.txt': '1' })
        commit(github, { 'a.txt': 'theirs\n' })
        git(shop, 'merge', '-q', '--squash', 'squashed')
        git(shop, 'commit', '-qm', 'Squashed')
        git(shop, 'merge', '-q', '--no-ff', 'joined')
        commit(shop, { 'a.txt': 'edited since\n' })
        git(shop, 'push', '-q', 'origin', 'main')

        assert.isFalse((yield* stateOf(fresh)).merged)
        assert.isTrue((yield* stateOf(squashed)).merged)
        assert.isTrue((yield* stateOf(joined)).merged)
        const { ahead, behind, committedAt, loss, merged } = yield* stateOf(open)
        assert.deepStrictEqual(
          { ahead, behind, loss, merged },
          {
            ahead: 1,
            behind: 4,
            loss: { files: 0, commits: 0, repositories: 0 },
            merged: false,
          },
        )
        assert.closeTo(committedAt ?? 0, Date.now(), 60_000)

        assert.isFalse((yield* stateOf(github)).merged)
        fakeGh(`echo "$*" | grep -q -- '--head=github --base=main' && echo ${git(github, 'rev-parse', 'HEAD')}; exit 0`)
        assert.isTrue((yield* stateOf(github)).merged)
        commit(github, { 'a.txt': 'more\n' })
        assert.isFalse((yield* stateOf(github)).merged)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('does not count work as merged that the branch took back itself', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, stateOf, tools } = yield* setup
      yield* Effect.gen(function* () {
        const reverted = yield* add('reverted')
        commit(reverted, { 'r.txt': '1' })
        git(reverted, 'revert', '--no-edit', 'HEAD')
        assert.isFalse((yield* stateOf(reverted)).merged)
        assert.strictEqual((yield* inspectBranch(shop, 'reverted')).unmerged, 2)

        // This one has main's own copy of its work.
        const updated = yield* add('updated')
        commit(updated, { 'u.txt': '1' })
        git(shop, 'merge', '-q', '--squash', 'updated')
        git(shop, 'commit', '-qm', 'Squashed')
        git(shop, 'push', '-q', 'origin', 'main')
        git(updated, 'merge', '-q', '--no-edit', 'origin/main')
        assert.isTrue((yield* stateOf(updated)).merged)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('does not count work as merged that was undone, but does after a rebase', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, stateOf, tools } = yield* setup
      yield* Effect.gen(function* () {
        const merged = (path: string) => Effect.map(stateOf(path), (state) => state.merged)
        const push = () => git(shop, 'push', '-q', 'origin', 'main')
        for (const how of ['--soft', '--hard']) {
          const undone = yield* add(`undone${how}`)
          commit(undone, { 'undone.txt': '1' })
          git(undone, 'reset', '-q', how, 'HEAD~1')
          assert.isFalse(yield* merged(undone), how)
          commit(shop, { 'other.txt': how })
          push()
          git(undone, 'stash', '-qu')
          git(undone, 'rebase', '-q', 'origin/main')
          assert.isFalse(yield* merged(undone), `${how}, and rebased`)
        }

        const squashed = yield* add('squashed')
        commit(squashed, { 's.txt': '1' })
        git(shop, 'merge', '-q', '--squash', 'squashed')
        git(shop, 'commit', '-qm', 'Squashed')
        push()
        git(squashed, 'rebase', '-q', 'origin/main')
        assert.strictEqual((yield* stateOf(squashed)).ahead, 0)
        assert.isTrue(yield* merged(squashed))

        const rebased = yield* add('rebased')
        commit(rebased, { 'r.txt': '1' })
        commit(shop, { 'other.txt': 'more' })
        push()
        git(rebased, 'rebase', '-q', 'origin/main')
        git(shop, 'merge', '-q', '--ff-only', 'rebased')
        push()
        assert.isTrue(yield* merged(rebased))
        // Then the commit from before the rebase no longer tells.
        commit(shop, { 'r.txt': 'edited since' })
        push()
        assert.isTrue(yield* merged(rebased))

        const joined = yield* add('joined')
        commit(joined, { 'j.txt': '1' })
        const oldest = Commit.make(git(joined, 'rev-parse', 'HEAD'))
        commit(joined, { 'j.txt': '2' })
        const tip = Commit.make(git(joined, 'rev-parse', 'HEAD'))
        const squash = runBranchAction(joined, { _tag: 'Squash', oldest, tip, message: 'Joined' })
        yield* Stream.runDrain(squash)
        git(shop, 'merge', '-q', '--ff-only', 'joined')
        commit(shop, { 'j.txt': 'edited since' })
        push()
        assert.isTrue(yield* merged(joined))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells work that was merged into the branch it started from, or into main', () =>
    Effect.gen(function* () {
      const { commit, dir, fakeGh, git, shop, stateOf, tools } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      git(colleague, 'switch', '-qc', 'release/2.4')
      commit(colleague, { 'release.txt': '' })
      git(colleague, 'push', '-q', 'origin', 'release/2.4')
      yield* Effect.gen(function* () {
        git(shop, 'fetch', '-q')
        const [fresh, open, squashed, main, github] = yield* Effect.forEach(
          ['fresh', 'open', 'squashed', 'to-main', 'github'],
          (branch) =>
            Repo.addWorktree(shop, branch, Effect.void, { _tag: 'Branch', name: 'origin/release/2.4' }).pipe(
              Effect.map(({ worktree }) => worktree.path),
            ),
        )
        if (!fresh || !open || !squashed || !main || !github) return
        for (const folder of [open, squashed, main, github]) commit(folder, { [`${folder.at(-1)}.txt`]: '1' })
        git(squashed, 'push', '-q', 'origin', 'squashed')
        git(colleague, 'fetch', '-q')
        git(colleague, 'merge', '-q', '--squash', 'origin/squashed')
        git(colleague, 'commit', '-qm', 'Squashed')
        git(colleague, 'push', '-q', 'origin', 'release/2.4')
        const merged = (path: string) => Effect.map(stateOf(path), (state) => state.merged)
        assert.isFalse(yield* merged(squashed))
        git(shop, 'fetch', '-q')
        assert.isTrue(yield* merged(squashed))
        // Its commits that main lacks are those of the release.
        for (const path of [fresh, open, main, github]) assert.isFalse(yield* merged(path), path)
        assert.strictEqual((yield* stateOf(fresh)).ahead, 1)
        const commitOf = git(github, 'rev-parse', 'HEAD')
        fakeGh(`echo "$*" | grep -q -- '--head=github --base=release/2.4' && echo ${commitOf}; exit 0`)
        assert.isTrue(yield* merged(github))
        assert.isFalse(yield* merged(open))
        git(shop, 'merge', '-q', '--no-ff', 'to-main')
        git(shop, 'push', '-q', 'origin', 'main')
        assert.isTrue(yield* merged(main))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('counts the commits that no server has, unless they are merged or there is no server', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, stateOf, tools } = yield* setup
      yield* Effect.gen(function* () {
        const [never, pushed, squashed] = yield* Effect.forEach(['never', 'pushed', 'squashed'], add)
        if (!never || !pushed || !squashed) return
        for (const folder of [never, pushed, squashed]) commit(folder, { [`${folder.at(-1)}.txt`]: '1' })
        git(pushed, 'push', '-q', 'origin', 'pushed')
        git(shop, 'merge', '-q', '--squash', 'squashed')
        git(shop, 'commit', '-qm', 'Squashed')
        git(shop, 'push', '-q', 'origin', 'main')
        const unpushed = (path: string) => Effect.map(stateOf(path), (state) => state.unpushed)
        assert.strictEqual(yield* unpushed(never), 1)
        assert.strictEqual(yield* unpushed(pushed), 0)
        assert.strictEqual(yield* unpushed(squashed), 0)
        commit(pushed, { 'more.txt': '1' })
        assert.strictEqual(yield* unpushed(pushed), 1)
        git(shop, 'remote', 'remove', 'origin')
        assert.isNull(yield* unpushed(never))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('knows what would be lost, and refuses to lose it unasked', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, stateOf, tools, write } = yield* setup
      yield* Effect.gen(function* () {
        const [dirty, detached, gone] = yield* Effect.forEach(['dirty', 'detached', 'gone'], add)
        if (!dirty || !detached || !gone) return
        git(shop, 'config', 'status.showUntrackedFiles', 'no')
        write(dirty, { 'a.txt': 'changed', 'new.txt': '' })
        assert.deepStrictEqual((yield* stateOf(dirty)).loss, { files: 2, commits: 0, repositories: 0 })
        yield* Effect.flip(Repo.removeWorktree(shop, dirty, false))
        assert.isTrue(existsSync(dirty))
        yield* Repo.removeWorktree(shop, dirty, true)
        assert.isFalse(existsSync(dirty))
        assert.include(git(shop, 'branch', '--list', 'dirty'), 'dirty')

        git(detached, 'checkout', '-q', '--detach')
        commit(detached, { 'd.txt': '' })
        assert.deepStrictEqual((yield* stateOf(detached)).loss, { files: 0, commits: 1, repositories: 0 })

        rmSync(gone, { recursive: true })
        assert.deepStrictEqual((yield* stateOf(gone)).loss, { files: 0, commits: 0, repositories: 0 })
        yield* Repo.removeWorktree(shop, gone, false)
        assert.strictEqual((yield* Repo.listWorktrees(shop, [])).length, 2)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('counts what git put away for a rebase, and files that it was told not to look at', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, stateOf, tools, write } = yield* setup
      yield* Effect.gen(function* () {
        commit(shop, { 'b.txt': 'b\n', 'c d.txt': 'c\n', 'lib/l.txt': 'l\n' })
        git(shop, 'push', '-q')
        const filesOf = (path: string) => Effect.map(stateOf(path), ({ loss }) => loss.files)
        const path = yield* add('stopped')
        commit(path, { 'a.txt': 'mine\n' })
        commit(shop, { 'a.txt': 'theirs\n' })
        write(path, { 'b.txt': 'half a day\n', 'c d.txt': 'more\n' })
        assert.throws(() => git(path, 'rebase', '--autostash', 'main'))
        assert.strictEqual(yield* filesOf(path), 3)
        // One that was changed again counts once.
        write(path, { 'b.txt': 'other\n' })
        assert.strictEqual(yield* filesOf(path), 3)

        const hidden = yield* add('hidden')
        git(hidden, 'update-index', '--skip-worktree', 'b.txt')
        git(hidden, 'update-index', '--assume-unchanged', 'c d.txt')
        assert.strictEqual(yield* filesOf(hidden), 0)
        write(hidden, { 'b.txt': 'mine\n', 'c d.txt': 'mine\n' })
        assert.strictEqual(yield* filesOf(hidden), 2)
        // Written again as it was.
        write(hidden, { 'b.txt': 'b\n' })
        utimesSync(join(hidden, 'b.txt'), 1, 1)
        assert.strictEqual(yield* filesOf(hidden), 1)

        const sparse = yield* add('sparse')
        git(sparse, 'sparse-checkout', 'set', 'app')
        assert.isFalse(existsSync(join(sparse, 'lib')))
        assert.strictEqual(yield* filesOf(sparse), 0)
      }).pipe(Effect.provide(tools))
    }).pipe(Effect.scoped),
  )

  it.live('says which ones have to stay, and puts the last used first', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools } = yield* setup
      yield* Effect.gen(function* () {
        const [project, parent, locked, free] = yield* Effect.forEach(['project', 'parent', 'locked', 'free'], add)
        if (!project || !parent || !locked || !free) return
        git(shop, 'worktree', 'lock', locked)
        git(shop, 'worktree', 'add', '-q', '-b', 'nested', join(parent, 'nested'))
        commit(free, { x: '' })
        const all = yield* Repo.listWorktrees(shop, [project])
        assert.strictEqual(all[0]?.path, free)
        const fixed = Object.fromEntries(all.map((it) => [it.branch, it.fixed]))
        assert.deepStrictEqual(fixed, {
          main: 'main',
          project: 'project',
          parent: 'parent',
          locked: 'locked',
          free: null,
          nested: null,
        })
        assert.deepStrictEqual(yield* Repo.listWorktrees(dir, []), [])
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('go with the lock that Claude left on them, but not while it runs', () =>
    Effect.gen(function* () {
      const { add, git, shop, tools } = yield* setup
      yield* Effect.gen(function* () {
        const lock = (path: string, pid: number | undefined) =>
          git(
            shop,
            'worktree',
            'lock',
            '--reason',
            `claude session x (pid ${pid} start Fri Dec 25 14:16:22 2026)`,
            path,
          )
        const [left, used] = [yield* add('left'), yield* add('used')]
        lock(left, spawnSync('/usr/bin/true').pid)
        lock(used, process.pid)
        const fixed = (yield* Repo.listWorktrees(shop, [])).map((it) => [it.branch, it.fixed])
        assert.deepStrictEqual(Object.fromEntries(fixed), { main: 'main', left: null, used: null })
        yield* Repo.removeWorktree(shop, left, false)
        assert.isFalse(existsSync(left))
        const { message } = yield* Effect.flip(Repo.removeWorktree(shop, used, true))
        assert.strictEqual(message, 'Claude still runs there.')
        assert.isTrue(existsSync(used))
        assert.include(git(shop, 'worktree', 'list', '--porcelain'), `locked claude session x (pid ${process.pid} `)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('go when git was cut off while it made them, but only once the Mac has started since', () =>
    Effect.gen(function* () {
      const { add, git, shop, tools } = yield* setup
      yield* Effect.gen(function* () {
        const [left, making] = [yield* add('left'), yield* add('making')]
        for (const path of [left, making]) {
          git(shop, 'worktree', 'lock', '--reason', 'initializing', path)
          // As not all files are there yet.
          rmSync(join(path, 'a.txt'))
        }
        const longAgo = new Date(Date.now() - 365 * 86_400_000)
        utimesSync(join(git(left, 'rev-parse', '--absolute-git-dir'), 'locked'), longAgo, longAgo)
        const fixed = (yield* Repo.listWorktrees(shop, [])).map((it) => [it.branch, it.fixed])
        assert.deepStrictEqual(Object.fromEntries(fixed), { main: 'main', left: null, making: 'locked' })
        yield* Repo.removeWorktree(shop, left, true)
        assert.isFalse(existsSync(left))
        assert.include((yield* Effect.flip(Repo.removeWorktree(shop, making, true))).message, 'initializing')
        assert.isTrue(existsSync(making))
        // Nobody makes one whose folder is gone.
        rmSync(making, { recursive: true })
        const [, now] = yield* Repo.listWorktrees(shop, [])
        assert.deepStrictEqual([now?.fixed, now?.gone], [null, true])
        yield* Repo.removeWorktree(shop, making, false)
        assert.strictEqual(yield* Repo.branchFrom(shop, 'making'), 'making')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('copies from deep folders, skips checkouts inside, and makes no folder outside', () =>
    Effect.gen(function* () {
      const { add, dir, git, shop, tools, write } = yield* setup
      const outside = join(dir, 'outside')
      mkdirSync(outside)
      yield* Effect.gen(function* () {
        const path = yield* add('x')
        symlinkSync(outside, join(path, 'conf'))
        write(shop, {
          '.gitignore': 'node_modules\n.env*\nsecret/\nconf/\n',
          '.worktreeinclude': '**/secret/*.json\nconf/\n.env\n',
          'apps/web/secret/key.json': '{}',
          'conf/deep/x': '',
          'z/.env': '',
          'apps/web/index.ts': '',
        })
        git(shop, 'clone', '-q', '.', 'conf/clone')
        yield* copyIncluded(shop, path)
        assert.isTrue(existsSync(join(path, 'apps/web/secret/key.json')))
        assert.isTrue(existsSync(join(path, 'z/.env')))
        assert.deepStrictEqual(readdirSync(outside), [])
        rmSync(join(path, 'conf'))
        yield* copyIncluded(shop, path)
        assert.deepStrictEqual(readdirSync(join(path, 'conf')), ['deep'])
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('puts one of a submodule next to the outermost repo, and knows its main folder', () =>
    Effect.gen(function* () {
      const { dir, git, shop, tools } = yield* setup
      const local = ['-c', 'protocol.file.allow=always']
      git(shop, ...local, 'submodule', '--quiet', 'add', join(dir, 'remote.git'), 'packages/lib')
      const lib = join(shop, 'packages/lib')
      git(lib, ...local, 'submodule', '--quiet', 'add', join(dir, 'remote.git'), 'deep')
      yield* Effect.gen(function* () {
        const make = (cwd: string, branch: string) =>
          Repo.addWorktree(cwd, branch, Effect.void).pipe(Effect.map(({ worktree }) => worktree.path))
        const first = yield* make(lib, 'fix-1')
        assert.strictEqual(first, join(dir, 'lib-fix-1'))
        assert.strictEqual(yield* make(first, 'fix-2'), join(dir, 'lib-fix-2'))
        assert.strictEqual(yield* make(join(lib, 'deep'), 'fix-3'), join(dir, 'deep-fix-3'))
        const main = (yield* Repo.listWorktrees(first, [])).find(({ fixed }) => fixed === 'main')
        assert.strictEqual(main?.path, lib)
        for (const folder of [lib, first]) yield* Effect.promise(() => markAsFork(folder))
        assert.isFalse(yield* Effect.promise(() => isFromFork(lib)))
        assert.isTrue(yield* Effect.promise(() => isFromFork(first)))
        // Also in a folder of it, without the branch that tells.
        git(first, 'checkout', '-q', '--detach')
        mkdirSync(join(first, 'web'))
        assert.isTrue(yield* Repo.isStrange(join(first, 'web')))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('leaves nothing behind when git is ended halfway through a checkout', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools } = yield* setup
      commit(shop, { '.gitattributes': 'big.txt filter=big\n', 'big.txt': '1\n' })
      git(shop, 'push', '-q', 'origin', 'main')
      const kill = 'kill -9 $(ps -o pgid= -p $$)'
      yield* Effect.gen(function* () {
        // Git can't tidy up after itself then, or only its own folder, which it does first.
        for (const smudge of [kill, `rm -r '${shop}/.git/worktrees/shop-two'; ${kill}`]) {
          git(shop, 'config', 'filter.big.smudge', smudge)
          yield* Effect.flip(add('two'))
          assert.isFalse(existsSync(join(dir, 'shop-two')))
          assert.lengthOf(yield* Repo.listWorktrees(shop, []), 1)
          assert.strictEqual(git(shop, 'branch', '--list', 'two'), '')
        }
        git(shop, 'config', '--unset', 'filter.big.smudge')
        assert.strictEqual(yield* add('two'), join(dir, 'shop-two'))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('knows a fork’s code and the chosen base again after a checkout that failed or was stopped', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      git(colleague, 'switch', '-qc', 'release')
      commit(colleague, { '.gitattributes': 'big.txt filter=big\n', 'big.txt': '1\n' })
      git(colleague, 'push', '-q', 'origin', 'release', 'release:refs/pull/7/head')
      git(shop, 'fetch', '-q', 'origin', 'refs/pull/7/head')
      git(shop, 'branch', '-q', 'pr-7', 'FETCH_HEAD')
      git(shop, 'config', 'branch.pr-7.merge', 'refs/pull/7/head')
      git(shop, 'config', 'branch.pr-7.remote', 'origin')
      commit(colleague, { 'c.txt': '' })
      git(colleague, 'push', '-q', 'origin', 'release')
      const smudge = (command: string) => git(shop, 'config', 'filter.big.smudge', command)
      const note = (branch: string, name: string) =>
        git(shop, 'config', '--default=', '--get', `branch.${branch}.${name}`)
      yield* Effect.gen(function* () {
        const from = (branch: string, name: string) =>
          Repo.addWorktree(shop, branch, Effect.void, { _tag: 'Branch', name })
        const failed = (branch: string, name: string) => Effect.flip(from(branch, name))
        const stopped = (branch: string, name: string) =>
          Effect.gen(function* () {
            rmSync(join(dir, 'started'), { force: true })
            const running = yield* Effect.forkChild(from(branch, name))
            while (!existsSync(join(dir, 'started'))) yield* Effect.sleep(20)
            // Before a crash too it must be known whose code it is.
            assert.strictEqual(note(branch, 'hearthside-fork'), name === 'pr-7' ? 'true' : '')
            yield* Fiber.interrupt(running)
          })
        git(shop, 'config', 'filter.big.required', 'true')
        for (const [how, command, first] of [
          ['failed', 'false', failed],
          ['stopped', `touch '${join(dir, 'started')}'; sleep 60`, stopped],
        ] as const) {
          smudge(command)
          yield* first(`${how}-fork`, 'pr-7')
          yield* first(`${how}-fix`, 'origin/release')
          assert.strictEqual(git(shop, 'branch', '--list', `${how}*`), '')
          assert.notInclude(readFileSync(join(shop, '.git/config'), 'utf8'), how)
          smudge('cat')
          assert.isTrue((yield* from(`${how}-fork`, 'pr-7')).isFork)
          const { worktree } = yield* from(`${how}-fix`, 'origin/release')
          assert.strictEqual(worktree.base, 'origin/release')
          assert.strictEqual(note(`${how}-fix`, 'gh-merge-base'), 'release')
          assert.strictEqual(note(`${how}-fix`, 'hearthside-parent'), 'release')
        }
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('keeps a branch that isn’t its own, or that got a commit, when a checkout fails', () =>
    Effect.gen(function* () {
      const { add, commit, git, shop, tools } = yield* setup
      commit(shop, { '.gitattributes': 'big.txt filter=big\n', 'big.txt': '1\n' })
      git(shop, 'push', '-q', 'origin', 'main')
      git(shop, 'branch', '-q', 'mine')
      git(shop, 'config', 'filter.big.required', 'true')
      const moved = git(shop, 'commit-tree', '-p', 'main', '-m', 'Work', 'main^{tree}')
      git(shop, 'config', 'filter.big.smudge', `git update-ref refs/heads/moved ${moved}; false`)
      yield* Effect.gen(function* () {
        yield* Effect.flip(add('mine'))
        yield* Effect.flip(add('moved'))
        assert.strictEqual(git(shop, 'rev-parse', 'mine'), git(shop, 'rev-parse', 'main'))
        assert.strictEqual(git(shop, 'rev-parse', 'moved'), moved)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('makes one where another was deleted by hand', () =>
    Effect.gen(function* () {
      const { add, dir, tools } = yield* setup
      yield* Effect.gen(function* () {
        rmSync(yield* add('feature.ADPLAT-12.x'), { recursive: true })
        assert.strictEqual(yield* add('feature.ADPLAT-12.y'), join(dir, 'shop-adplat12-2'))
        const { message } = yield* Effect.flip(Repo.branchFrom(join(dir, 'shop'), 'feature.ADPLAT-12.x'))
        assert.include(message, 'folder is gone')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('keeps a worktree whose checkout hook failed, and says so', () =>
    Effect.gen(function* () {
      const { dir, shop, tools, write } = yield* setup
      write(shop, { '.git/hooks/post-checkout': '#!/bin/sh\necho no lfs >&2\nexit 2\n' })
      chmodSync(join(shop, '.git/hooks/post-checkout'), 0o755)
      yield* Effect.gen(function* () {
        const { notices, worktree } = yield* Repo.addWorktree(shop, 'x', Effect.void)
        assert.strictEqual(worktree.path, join(dir, 'shop-x'))
        assert.include(notices[0], 'no lfs')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('counts every new file in a new folder', () =>
    Effect.gen(function* () {
      const { add, stateOf, tools, write } = yield* setup
      yield* Effect.gen(function* () {
        const path = yield* add('x')
        write(path, { 'new/a': '', 'new/b': '', 'new/c': '' })
        assert.strictEqual((yield* stateOf(path)).loss.files, 3)
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('tells of repos inside, and removes clean submodules', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, stateOf, tools } = yield* setup
      yield* Effect.gen(function* () {
        const path = yield* add('x')
        git(path, 'init', '-q', 'my tool')
        commit(join(path, 'my tool'), { a: '' })
        assert.deepStrictEqual((yield* stateOf(path)).loss, { files: 0, commits: 0, repositories: 1 })
        // As an agent does it, without making it a submodule.
        git(path, 'add', '-A')
        git(path, 'commit', '-qm', 'With the tool')
        assert.deepStrictEqual((yield* stateOf(path)).loss, { files: 0, commits: 0, repositories: 1 })
        yield* Repo.removeWorktree(shop, path, true)

        git(dir, 'config', '--global', 'protocol.file.allow', 'always')
        git(shop, 'submodule', 'add', '-q', join(dir, 'remote.git'), 'lib')
        git(shop, 'commit', '-qm', 'Submodule')
        const other = join(dir, 'other')
        git(shop, 'worktree', 'add', '-q', '-b', 'other', other)
        git(other, 'submodule', '--quiet', 'update', '--init')
        const clean = { files: 0, commits: 0, repositories: 0 }
        assert.deepStrictEqual((yield* stateOf(other)).loss, clean)
        // On a branch there, so that the worktree itself doesn't look changed.
        const was = git(join(other, 'lib'), 'rev-parse', 'HEAD')
        git(join(other, 'lib'), 'checkout', '-qb', 'mine')
        commit(join(other, 'lib'), { b: '' })
        git(join(other, 'lib'), 'checkout', '-q', was)
        assert.deepStrictEqual((yield* stateOf(other)).loss, { ...clean, repositories: 1 })
        git(join(other, 'lib'), 'branch', '-qD', 'mine')
        yield* Repo.removeWorktree(shop, other, false)
        assert.isFalse(existsSync(other))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('reads what is checked out', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools } = yield* setup
      const path = yield* add('feature/x').pipe(Effect.provide(tools))
      const heads = () => Effect.forEach([path, shop, dir, join(dir, 'nope')], readHead).pipe(Effect.provide(tools))
      assert.deepStrictEqual(yield* heads(), [
        { _tag: 'Branch', name: 'feature/x' },
        { _tag: 'Branch', name: 'main' },
        { _tag: 'NoRepo' },
        { _tag: 'Gone' },
      ])
      git(path, 'checkout', '-q', '--detach')
      assert.deepStrictEqual((yield* heads())[0], { _tag: 'Detached', commit: git(shop, 'rev-parse', 'main') })

      // As newer versions of git make a repo.
      const newer = join(dir, 'newer')
      git(dir, 'init', '-q', '--ref-format=reftable', '-b', 'main', newer)
      const read = readHead(newer).pipe(Effect.provide(tools))
      assert.deepStrictEqual(yield* read, { _tag: 'Branch', name: 'main' })
      commit(newer, { a: '' })
      git(newer, 'checkout', '-qb', 'feature/x')
      assert.deepStrictEqual(yield* read, { _tag: 'Branch', name: 'feature/x' })
      git(newer, 'checkout', '-q', '--detach')
      assert.deepStrictEqual(yield* read, { _tag: 'Detached', commit: git(newer, 'rev-parse', 'main') })
    }),
  )

  it.live('knows the branch that a stopped rebase is about', () =>
    Effect.gen(function* () {
      const { add, commit, dir, git, shop, tools, write } = yield* setup
      const path = yield* add('ORCH-1-prices').pipe(Effect.provide(tools))
      for (const folder of [path, shop]) commit(folder, { 'a.txt': `${folder}\n` })
      const stopped = (folder: string, ...args: ReadonlyArray<string>) => assert.throws(() => git(folder, ...args))
      const read = (folder: string) => readHead(folder).pipe(Effect.provide(tools))
      const onMain = { _tag: 'Detached' as const, commit: git(shop, 'rev-parse', 'main'), rebasing: 'ORCH-1-prices' }
      const listed = Repo.listWorktrees(shop, []).pipe(
        Effect.provide(tools),
        Effect.map((all) => all.flatMap((it) => (it.path === path ? [it.branch, it.rebasing] : []))),
      )
      for (const how of ['--merge', '--apply']) {
        stopped(path, 'rebase', how, 'main')
        assert.deepStrictEqual(yield* read(path), onMain, how)
        assert.strictEqual(branchIn(yield* read(path)), 'ORCH-1-prices')
        assert.deepStrictEqual(yield* listed, [null, 'ORCH-1-prices'], how)
        const all = yield* Repo.listWorktrees(shop, []).pipe(Effect.provide(tools))
        const [found] = yield* Repo.findTickets(shop, all, new Set(), ['ORCH-1']).pipe(Effect.provide(tools))
        assert.strictEqual(found?.path, path)
        git(path, 'rebase', '--abort')
        assert.deepStrictEqual(yield* listed, ['ORCH-1-prices', null])
        assert.deepStrictEqual(yield* read(path), { _tag: 'Branch', name: 'ORCH-1-prices' })
      }
      // In the project's own folder too.
      git(path, 'checkout', '-q', '--detach')
      assert.deepStrictEqual(yield* listed, [null, null])
      git(shop, 'checkout', '-q', 'ORCH-1-prices')
      stopped(shop, 'rebase', 'main')
      assert.deepStrictEqual(yield* read(shop), onMain)
      write(shop, { 'a.txt': 'solved\n' })
      git(shop, 'add', '.')
      git(shop, '-c', 'core.editor=true', 'rebase', '--continue')
      assert.deepStrictEqual(yield* read(shop), { _tag: 'Branch', name: 'ORCH-1-prices' })
      // Neither is about a branch.
      stopped(path, 'rebase', 'main')
      assert.isNull(branchIn(yield* read(path)))
      git(path, 'rebase', '--abort')
      const patch = join(dir, 'a.patch')
      writeFileSync(patch, git(shop, 'format-patch', '-1', '--stdout', 'main'))
      stopped(path, 'am', patch)
      assert.isNull(branchIn(yield* read(path)))
    }),
  )

  it.live('leaves out the hooks of a fork when the user stages, commits, stashes and updates', () =>
    Effect.gen(function* () {
      const { add, dir, git, shop, tools, write } = yield* setup
      const hooks = ['pre-commit', 'post-index-change', 'post-merge']
      const ran = join(dir, 'ran')
      write(shop, Object.fromEntries(hooks.map((name) => [`.hooks/${name}`, `#!/bin/sh\necho ${name} >> '${ran}'\n`])))
      for (const name of hooks) chmodSync(join(shop, '.hooks', name), 0o755)
      git(shop, 'add', '.')
      git(shop, 'commit', '-qm', 'Hooks')
      yield* Effect.gen(function* () {
        const [theirs, mine] = [yield* add('theirs'), yield* add('mine')]
        yield* Effect.promise(() => markAsFork(theirs))
        for (const folder of [theirs, mine]) git(folder, 'reset', '-q', '--hard', 'main')
        git(shop, 'commit', '-q', '--allow-empty', '-m', 'More')
        git(shop, 'config', 'core.hooksPath', '.hooks')
        const work = Effect.fnUntraced(function* (folder: string) {
          const run = (action: Parameters<typeof runAction>[1]) =>
            Stream.runDrain(runAction(folder, action)).pipe(
              Effect.provideService(Desktop, {
                ...{ trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void },
              }),
            )
          write(folder, { 'a.txt': 'two\n' })
          yield* run({ _tag: 'Stage', paths: ['a.txt'] })
          yield* run({ _tag: 'Commit', message: 'Two', amend: null, all: null })
          write(folder, { 'a.txt': 'three\n' })
          yield* run({ _tag: 'Stash', name: '' })
          yield* run({ _tag: 'Update', base: 'main', how: 'merge' })
        })
        yield* work(theirs)
        assert.isFalse(existsSync(ran))
        yield* work(mine)
        assert.deepStrictEqual(new Set(readFileSync(ran, 'utf8').trim().split('\n')), new Set(hooks))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('runs no hooks of a fork whose branch is in the project folder, whatever it makes or deletes', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools, write } = yield* setup
      const ran = join(dir, 'ran')
      const log = () => (existsSync(ran) ? readFileSync(ran, 'utf8') : '')
      const hooks = ['post-checkout', 'post-merge', 'reference-transaction']
      write(shop, Object.fromEntries(hooks.map((name) => [`.hooks/${name}`, `#!/bin/sh\necho ${name} >> '${ran}'\n`])))
      for (const name of hooks) chmodSync(join(shop, '.hooks', name), 0o755)
      commit(shop, { 'b.txt': '' })
      git(shop, 'push', '-q', 'origin', 'main', 'main:basket', 'main:refs/pull/7/head')
      git(shop, 'checkout', '-qb', 'pr-8-fix')
      git(shop, 'config', 'branch.pr-8-fix.merge', 'refs/pull/8/head')
      git(shop, 'config', 'core.hooksPath', join(shop, '.hooks'))
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      yield* Effect.gen(function* () {
        const added = yield* Repo.addWorktree(shop, 'mine', Effect.void)
        const pull = yield* Repo.checkOutPullRequest(shop, source, Effect.void)
        const told = ['Made without git hooks, as a fork’s branch is checked out in the project folder.']
        assert.deepStrictEqual([added.isFork, added.notices, pull.notices], [false, told, told])
        assert.deepStrictEqual((yield* Repo.checkOutPullRequest(shop, source, Effect.void)).notices, [])
        yield* Repo.removeWorktree(shop, added.worktree.path, false)
        yield* Repo.deleteBranch(shop, 'mine')
        assert.strictEqual(log(), '')
        // A fork's own worktree has a notice that says more.
        const theirs = yield* Repo.addWorktree(shop, 'theirs', Effect.void, { _tag: 'Branch', name: 'pr-8-fix' })
        assert.deepStrictEqual([theirs.isFork, theirs.notices], [true, []])

        git(shop, 'checkout', '-q', 'main')
        rmSync(ran)
        assert.deepStrictEqual((yield* Repo.addWorktree(shop, 'mine', Effect.void)).notices, [])
        assert.include(log(), 'post-checkout')
        yield* Repo.removeWorktree(shop, added.worktree.path, false)
        rmSync(ran)
        yield* Repo.deleteBranch(shop, 'mine')
        assert.include(log(), 'reference-transaction')

        // It came while the new one was fetched.
        const comes = Effect.sync(() => {
          git(shop, 'checkout', '-q', 'pr-8-fix')
          rmSync(ran)
        })
        assert.deepStrictEqual((yield* Repo.addWorktree(shop, 'late', comes)).notices, told)
        assert.strictEqual(log(), '')
        // Also when that is only brought to the latest commit: in a new folder, and in the one there is.
        const { path } = pull.worktree
        yield* Repo.removeWorktree(shop, path, false)
        git(shop, 'checkout', '-q', 'main')
        git(shop, 'branch', '-qf', 'basket', 'main~1')
        assert.deepStrictEqual((yield* Repo.checkOutPullRequest(shop, source, comes)).notices, told)
        assert.deepStrictEqual([git(path, 'rev-parse', 'HEAD'), log()], [git(shop, 'rev-parse', 'main'), ''])
        git(shop, 'checkout', '-q', 'main')
        git(path, 'reset', '-q', '--hard', 'main~1')
        assert.deepStrictEqual((yield* Repo.checkOutPullRequest(shop, source, comes)).notices, [])
        assert.deepStrictEqual([git(path, 'rev-parse', 'HEAD'), log()], [git(shop, 'rev-parse', 'main'), ''])
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('runs no hook of a fork in the project folder when its changes are looked at, or a file gets capitals', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools, write } = yield* setup
      const ran = join(dir, 'ran')
      git(shop, 'switch', '-qc', 'pr-8-fix')
      git(shop, 'config', 'branch.pr-8-fix.merge', 'refs/pull/8/head')
      write(shop, { '.hooks/post-index-change': `#!/bin/sh\necho ran >> '${ran}'\n` })
      chmodSync(join(shop, '.hooks/post-index-change'), 0o755)
      commit(shop, { 'b.txt': '' })
      git(shop, 'config', 'core.hooksPath', '.hooks')
      const touch = (year: number) => utimesSync(join(shop, 'a.txt'), new Date(year, 0), new Date(year, 0))
      touch(2020)
      git(shop, 'update-index', '--refresh')
      assert.isTrue(existsSync(ran))
      rmSync(ran)
      yield* Effect.gen(function* () {
        for (const [index, scope] of (['uncommitted', 'branch'] as const).entries()) {
          touch(2021 + index)
          yield* readChanges(shop, null, scope)
          assert.isFalse(existsSync(ran), scope)
        }
        yield* recase(join(shop, 'b.txt'), join(shop, 'B.txt'))
        assert.include(git(shop, 'ls-files'), 'B.txt')
        assert.isFalse(existsSync(ran), 'recase')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('brings the latest commit of a pull request to its folder, unless that loses something', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools, write } = yield* setup
      const author = join(dir, 'author')
      git(dir, 'clone', '-q', 'remote.git', 'author')
      const push = (files: Readonly<Record<string, string>>, ...refs: ReadonlyArray<string>) => {
        commit(author, files)
        git(author, 'push', '-qf', 'origin', ...refs.map((ref) => `HEAD:${ref}`))
        return git(author, 'rev-parse', 'HEAD')
      }
      const own = ['refs/heads/basket', 'refs/pull/7/head']
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      yield* Effect.gen(function* () {
        push({ 'b.txt': '1\n' }, ...own)
        const { path } = (yield* Repo.checkOutPullRequest(shop, source, Effect.void)).worktree
        const head = () => git(path, 'rev-parse', 'HEAD')
        const catchUp = Repo.catchUp(path, 'basket', source)

        const second = push({ 'b.txt': '2\n' }, ...own)
        yield* catchUp
        assert.strictEqual(head(), second)
        assert.strictEqual(git(path, 'rev-parse', '@{upstream}'), second)

        git(author, 'reset', '-q', '--hard', 'HEAD~2')
        const rebased = push({ 'b.txt': 'rebased\n' }, ...own)
        write(path, { 'a.txt': 'mine\n' })
        assert.include((yield* Effect.flip(catchUp)).message, 'work of its own')
        assert.deepStrictEqual([head(), git(path, 'status', '--porcelain')], [second, 'M a.txt'])
        // Once that is put away, nothing here is the user's own.
        git(path, 'checkout', '-q', '--', 'a.txt')
        yield* catchUp
        assert.strictEqual(head(), rebased)

        commit(path, { 'a.txt': 'mine\n' })
        const mine = head()
        git(author, 'reset', '-q', '--hard', 'HEAD~1')
        const again = push({ 'b.txt': 'again\n' }, ...own)
        assert.include((yield* Effect.flip(catchUp)).message, 'work of its own')
        assert.strictEqual(head(), mine)

        git(path, 'checkout', '-qb', 'other', 'origin/main')
        const other = head()
        assert.include((yield* Effect.flip(catchUp)).message, 'no longer checked out')
        assert.strictEqual(head(), other)
        // Back on it, the folder is still known to be at what the author has replaced since.
        git(path, 'checkout', '-q', 'basket')
        git(path, 'reset', '-q', '--hard', rebased)
        yield* catchUp
        assert.strictEqual(head(), again)
        // Also when something fails on the way.
        git(author, 'reset', '-q', '--hard', 'HEAD~1')
        const last = push({ 'b.txt': 'last\n' }, ...own)
        git(path, 'config', 'status.showUntrackedFiles', 'broken')
        assert.notInclude((yield* Effect.flip(catchUp)).message, 'of its own')
        git(path, 'config', '--unset', 'status.showUntrackedFiles')
        yield* catchUp
        assert.strictEqual(head(), last)

        // A fork's hooks stay off, in the project folder too.
        const ran = join(dir, 'ran')
        const hooks = ['post-checkout', 'post-merge', 'reference-transaction']
        const written = hooks.map((name) => [`.husky/${name}`, `#!/bin/sh\ntouch '${ran}'\n`])
        write(author, Object.fromEntries(written))
        for (const name of hooks) chmodSync(join(author, '.husky', name), 0o755)
        push({}, 'refs/pull/8/head')
        const fork = { ...source, number: 8, isFork: true }
        git(shop, 'fetch', '-q', 'origin', 'refs/pull/8/head:pr-8-basket')
        git(shop, 'checkout', '-q', 'pr-8-basket')
        git(shop, 'config', 'core.hooksPath', '.husky')
        const theirs = push({ 'c.txt': '' }, 'refs/pull/8/head')
        yield* Repo.catchUp(shop, 'pr-8-basket', fork)
        assert.strictEqual(git(dir, '--git-dir=shop/.git', 'rev-parse', 'HEAD'), theirs)
        assert.isFalse(existsSync(ran))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('follows an author’s rebase from whatever the server’s branch once had', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const own = ['origin', 'HEAD:refs/heads/basket', 'HEAD:refs/pull/7/head']
      const author = join(dir, 'author')
      git(dir, 'clone', '-q', 'remote.git', 'author')
      const rebase = (text: string) => {
        git(author, 'checkout', '-q', '--detach', 'origin/main')
        commit(author, { 'b.txt': text })
        git(author, 'push', '-qf', ...own)
        return git(author, 'rev-parse', 'HEAD')
      }
      const head = () => git(shop, 'rev-parse', 'HEAD')
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      const catchUp = Repo.catchUp(shop, 'basket', source).pipe(Effect.provide(tools))

      // Made and pushed here.
      git(shop, 'checkout', '-qb', 'basket')
      commit(shop, { 'b.txt': '1\n' })
      git(shop, 'push', '-qu', ...own)
      const first = rebase('2\n')
      yield* catchUp
      assert.strictEqual(head(), first)
      // A fix on top of the author's, pushed too.
      commit(shop, { 'c.txt': 'fix\n' })
      git(shop, 'push', '-q', ...own)
      const second = rebase('3\n')
      yield* catchUp
      assert.strictEqual(head(), second)
      // Brought by git's own pull.
      commit(author, { 'c.txt': 'more\n' })
      git(author, 'push', '-q', ...own)
      git(shop, 'pull', '-q', '--ff-only')
      const third = rebase('4\n')
      yield* catchUp
      assert.strictEqual(head(), third)

      commit(shop, { 'c.txt': 'not pushed\n' })
      const mine = head()
      rebase('5\n')
      assert.include((yield* Effect.flip(catchUp)).message, 'work of its own')
      assert.strictEqual(head(), mine)
    }),
  )

  it.live('never goes back to what GitHub’s copy of a pull request still has after a push', () =>
    Effect.gen(function* () {
      const { commit, git, shop, tools } = yield* setup
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      git(shop, 'checkout', '-qb', 'basket')
      commit(shop, { 'b.txt': '1\n' })
      git(shop, 'push', '-qu', 'origin', 'HEAD:refs/heads/basket', 'HEAD:refs/pull/7/head')
      const staysPut = Effect.gen(function* () {
        const pushed = git(shop, 'rev-parse', 'HEAD')
        yield* Effect.ignore(Repo.catchUp(shop, 'basket', source))
        assert.strictEqual(git(shop, 'rev-parse', 'HEAD'), pushed)
        const { notices } = yield* Repo.checkOutPullRequest(shop, source, Effect.void)
        assert.strictEqual(git(shop, 'rev-parse', 'HEAD'), pushed)
        assert.lengthOf(notices, 1)
      }).pipe(Effect.provide(tools))

      commit(shop, { 'c.txt': 'more\n' })
      git(shop, 'push', '-q', 'origin', 'basket')
      yield* staysPut
      // Rewritten here, so that the old one isn't below it.
      git(shop, 'reset', '-q', '--hard', 'origin/main')
      commit(shop, { 'b.txt': 'rebased\n' })
      git(shop, 'push', '-qf', 'origin', 'basket')
      yield* staysPut
    }),
  )

  it.live('leaves a commit alone that an agent makes while the folder is looked at', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const own = ['origin', 'HEAD:refs/heads/basket', 'HEAD:refs/pull/7/head']
      git(shop, 'checkout', '-qb', 'basket')
      commit(shop, { 'b.txt': '1\n' })
      git(shop, 'push', '-qu', ...own)
      git(dir, 'clone', '-q', 'remote.git', 'author')
      commit(join(dir, 'author'), { 'b.txt': 'rebased\n' })
      git(join(dir, 'author'), 'push', '-qf', ...own)
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      const { run } = yield* Exec.pipe(Effect.provide(tools))
      let made = ''
      const meanwhile = Exec.of({
        run: (command, args, options) =>
          Effect.tap(run(command, args, options), () =>
            Effect.sync(() => {
              if (made !== '' || !args.includes('status')) return
              commit(shop, { 'agent.txt': '' })
              made = git(shop, 'rev-parse', 'HEAD')
            }),
          ),
      })
      const refused = yield* Repo.catchUp(shop, 'basket', source).pipe(
        Effect.provideService(Exec, meanwhile),
        Effect.flip,
      )
      assert.include(refused.message, 'work of its own')
      assert.notStrictEqual(made, '')
      assert.strictEqual(git(shop, 'rev-parse', 'HEAD'), made)
    }),
  )

  it.live('forgets a fork’s pull request with its last branch', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      commit(join(dir, 'colleague'), { 'b.txt': '' })
      git(join(dir, 'colleague'), 'push', '-q', 'origin', 'HEAD:refs/pull/8/head')
      const source = { number: 8, remote: 'origin', base: 'main', head: 'patch', isFork: true }
      const pulls = () => git(shop, 'for-each-ref', '--format=%(refname)', 'refs/pull')
      yield* Effect.gen(function* () {
        const checkOut = Effect.map(
          Repo.checkOutPullRequest(shop, source, Effect.void),
          ({ worktree }) => worktree.path,
        )
        const remove = Effect.flatMap(checkOut, (path) => Repo.removeWorktree(shop, path, false))
        yield* remove
        assert.strictEqual(pulls(), 'refs/pull/8/head')
        yield* Repo.deleteBranch(shop, 'pr-8-patch')
        assert.strictEqual(pulls(), '')

        // Another branch follows it, though it has none of its commits yet.
        yield* remove
        git(shop, 'branch', '-q', 'later', 'main')
        git(shop, 'config', 'branch.later.merge', 'refs/pull/8/head')
        yield* Repo.deleteBranch(shop, 'pr-8-patch')
        assert.strictEqual(pulls(), 'refs/pull/8/head')
        git(shop, 'branch', '-q', '-D', 'later')

        // It is checked out without a branch.
        yield* remove
        git(shop, 'worktree', 'add', '-q', '--detach', '../loose', 'refs/pull/8/head')
        yield* Repo.deleteBranch(shop, 'pr-8-patch')
        assert.strictEqual(pulls(), 'refs/pull/8/head')
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('leaves what the user fetched to the user', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      let count = 0
      const push = (...refs: ReadonlyArray<string>) => {
        commit(colleague, { 'b.txt': `${++count}\n` })
        git(colleague, 'push', '-qf', 'origin', ...refs.map((ref) => `HEAD:${ref}`))
        return git(colleague, 'rev-parse', 'HEAD')
      }
      push('refs/heads/hotfix')
      git(shop, 'fetch', '-q', 'origin', 'hotfix')
      const fetched = readFileSync(join(shop, '.git/FETCH_HEAD'), 'utf8')
      const own = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      const fork = { ...own, number: 8, head: 'patch', isFork: true }
      /** Whether the step got `ref`, without touching what a terminal's `git merge FETCH_HEAD` would take. */
      const check = Effect.fnUntraced(function* <E, R>(
        ref: string,
        pushed: ReadonlyArray<string>,
        step: Effect.Effect<unknown, E, R>,
      ) {
        const latest = push(...pushed)
        yield* step
        assert.strictEqual(git(shop, 'rev-parse', ref), latest)
        assert.strictEqual(readFileSync(join(shop, '.git/FETCH_HEAD'), 'utf8'), fetched)
      })
      const checkOut = (source: typeof own) => Repo.checkOutPullRequest(shop, source, Effect.void)
      const pulls = ['refs/pull/7/head', 'refs/heads/basket']
      yield* Effect.gen(function* () {
        yield* check('origin/main', ['refs/heads/main'], Repo.addWorktree(shop, 'new', Effect.void))
        yield* check('origin/theirs', ['refs/heads/theirs'], Repo.addWorktree(shop, 'theirs', Effect.void))
        yield* check('origin/basket', pulls, checkOut(own))
        yield* check('refs/pull/8/head', ['refs/pull/8/head'], checkOut(fork))
        yield* check('refs/pull/7/head', pulls, Repo.catchUp(join(dir, 'shop-basket'), 'basket', own))
        const update = Stream.runDrain(runAction(shop, { _tag: 'Update', base: 'origin/main', how: 'merge' }))
        const desktop = { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }
        yield* check('origin/main', ['refs/heads/main'], Effect.provideService(update, Desktop, desktop))
        const start = { _tag: 'Base', name: 'origin/main' } as const
        const make = runBranchAction(shop, { _tag: 'NewBranch', name: 'made', start, stash: false })
        yield* check('made', ['refs/heads/main'], Stream.runDrain(make))
      }).pipe(Effect.provide(tools))
    }),
  )

  it.live('checks out a pull request at its latest commit, once', () =>
    Effect.gen(function* () {
      const { commit, dir, git, shop, tools, write } = yield* setup
      const colleague = join(dir, 'colleague')
      git(dir, 'clone', '-q', 'remote.git', 'colleague')
      git(colleague, 'checkout', '-qb', 'basket')
      /** As GitHub does, which has a ref for each pull request too. */
      const push = (files: Readonly<Record<string, string>>, branch: string | null, number: number) => {
        commit(colleague, files)
        const refs = [`refs/pull/${number}/head`, ...(branch === null ? [] : [`refs/heads/${branch}`])]
        git(colleague, 'push', '-qf', 'origin', ...refs.map((ref) => `HEAD:${ref}`))
        return git(colleague, 'rev-parse', 'HEAD')
      }
      const source = { number: 7, remote: 'origin', base: 'main', head: 'basket', isFork: false }
      const checkOut = (changes: Partial<typeof source> = {}) =>
        Repo.checkOutPullRequest(shop, { ...source, ...changes }, Effect.void)
      yield* Effect.gen(function* () {
        push({ 'b.txt': '1\n' }, 'basket', 7)
        const first = yield* checkOut()
        const { path } = first.worktree
        assert.deepStrictEqual(first, {
          worktree: { path: join(dir, 'shop-basket'), base: 'origin/main' },
          code: 'refs/heads/basket',
          isNew: true,
          notices: [],
        })
        assert.strictEqual(git(path, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/basket')

        // Again, after more commits: the same folder, moved forward.
        const second = push({ 'b.txt': '2\n' }, 'basket', 7)
        assert.deepStrictEqual(yield* checkOut(), { ...first, isNew: false })
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), second)
        // Also after a rebase, when nobody committed here.
        git(colleague, 'reset', '-q', '--hard', 'HEAD~2')
        const rebased = push({ 'b.txt': 'rebased\n' }, 'basket', 7)
        assert.deepStrictEqual((yield* checkOut()).notices, [])
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), rebased)
        // But never over a file of the user's that git ignores.
        write(shop, { '.git/info/exclude': 'my.log\n' })
        write(path, { 'my.log': 'mine\n' })
        const logged = push({ 'my.log': 'theirs\n' }, 'basket', 7)
        assert.include((yield* checkOut()).notices[0], 'has my.log of its own')
        assert.strictEqual(readFileSync(join(path, 'my.log'), 'utf8'), 'mine\n')
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), rebased)
        rmSync(join(path, 'my.log'))
        assert.deepStrictEqual((yield* checkOut()).notices, [])
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), logged)
        // Nor over what somebody is doing there.
        write(path, { 'a.txt': 'mine\n' })
        push({ 'b.txt': '3\n' }, 'basket', 7)
        assert.include((yield* checkOut()).notices[0], 'work of its own')
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), logged)
        assert.strictEqual(git(path, 'status', '--porcelain'), 'M a.txt')
        git(path, 'commit', '-qam', 'Mine')
        const mine = git(path, 'rev-parse', 'HEAD')
        assert.include((yield* checkOut()).notices[0], 'work of its own')
        assert.strictEqual(git(path, 'rev-parse', 'HEAD'), mine)
        // Nor when all that is new is here.
        git(path, 'reset', '-q', '--hard', 'refs/pull/7/head')
        commit(path, { 'a.txt': 'more\n' })
        assert.include((yield* checkOut()).notices[0], 'work of its own')

        // From a fork, whose branch can have any name, and whose hooks are its own.
        git(shop, 'config', 'core.hooksPath', '.husky')
        const hook = join(colleague, '.husky/post-checkout')
        write(colleague, { '.husky/post-checkout': `#!/bin/sh\ntouch ${join(dir, 'ran')}\n` })
        chmodSync(hook, 0o755)
        const theirs = push({ 'c.txt': '' }, null, 8)
        const fork = yield* checkOut({ number: 8, head: 'main', isFork: true })
        assert.strictEqual(fork.worktree.path, join(dir, 'shop-pr-8-main'))
        assert.deepStrictEqual(fork.notices, [])
        assert.strictEqual(git(fork.worktree.path, 'rev-parse', 'HEAD'), theirs)
        const listed = {
          path: fork.worktree.path,
          branch: 'pr-8-main',
          commit: theirs,
          rebasing: null,
          usedAt: null,
          gone: false,
          fixed: null,
        }
        const inspected = yield* Repo.inspect(shop, listed, 'origin/main', () => Effect.succeed(false))
        assert.strictEqual(inspected.unpushed, 0)
        assert.strictEqual(git(shop, 'config', 'branch.pr-8-main.merge'), 'refs/pull/8/head')
        // Quitting halfway must not leave a branch that can be pushed.
        git(shop, 'config', '--remove-section', 'branch.pr-8-main')
        yield* checkOut({ number: 8, head: 'main', isFork: true })
        const desktop = { trash: () => Effect.void, reveal: () => Effect.void, open: () => Effect.void }
        const push8 = Stream.runDrain(runAction(fork.worktree.path, { _tag: 'Push', branch: 'pr-8-main' })).pipe(
          Effect.provideService(Desktop, desktop),
          Effect.flip,
        )
        assert.include((yield* push8).message, 'comes from a fork')
        assert.isTrue(existsSync(join(fork.worktree.path, '.husky/post-checkout')))
        assert.isFalse(existsSync(join(dir, 'ran')))
        const isMarked = (folder: string) => Effect.promise(() => isFromFork(folder))
        assert.deepStrictEqual(yield* Effect.all([fork.worktree.path, path, shop].map(isMarked)), [true, false, false])

        // Its code is still a stranger's in a second folder.
        const start = { _tag: 'Commit', commit: theirs, isFork: true } as const
        const { worktree } = yield* Repo.addWorktree(shop, 'copy', Effect.void, start)
        assert.isTrue(existsSync(join(worktree.path, '.husky/post-checkout')))
        assert.isFalse(existsSync(join(dir, 'ran')))
        assert.isTrue(yield* isMarked(worktree.path))
        // Nor is it the user's in a branch that starts at one of theirs, also when that was made here.
        for (const name of ['copy', 'pr-8-main']) {
          const { isFork, worktree } = yield* Repo.addWorktree(shop, `on-${name}`, Effect.void, {
            _tag: 'Branch',
            name,
          })
          assert.deepStrictEqual([isFork, yield* isMarked(worktree.path)], [true, true])
        }
        assert.isFalse(existsSync(join(dir, 'ran')))
        git(shop, 'worktree', 'remove', worktree.path)
        git(shop, 'worktree', 'add', '-q', '--detach', worktree.path)
        assert.isFalse(yield* isMarked(worktree.path))
        assert.isTrue(yield* Repo.hasForksCode(shop, 'copy'))

        // Merged, and its branch deleted.
        push({ 'd.txt': '' }, null, 9)
        const gone = yield* checkOut({ number: 9, head: 'long-gone' })
        assert.strictEqual(gone.worktree.path, join(dir, 'shop-pr-9-long-gone'))
        // Also when it was fetched before its last commits.
        push({ 'e.txt': '' }, 'fetched', 11)
        git(shop, 'fetch', '-q')
        const last = push({ 'e.txt': 'more\n' }, null, 11)
        git(colleague, 'push', '-q', 'origin', ':fetched')
        const fetched = yield* checkOut({ number: 11, head: 'fetched' })
        assert.strictEqual(git(fetched.worktree.path, 'rev-parse', 'HEAD'), last)
        assert.isDefined((yield* Effect.flip(checkOut({ number: 10, isFork: true }))).message)
      }).pipe(Effect.provide(tools))
    }),
  )
})
