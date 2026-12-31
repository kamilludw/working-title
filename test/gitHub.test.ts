import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer, Result } from 'effect'
import { TestClock } from 'effect/testing'
import { Exec } from '../src/backend/Exec.ts'
import { describe as describeCommits, repoIn, titleFrom } from '../src/backend/github/branch.ts'
import { endOfFailure } from '../src/backend/github/failedLog.ts'
import { problemOf, tryGh } from '../src/backend/github/gh.ts'
import { makeGitHub } from '../src/backend/github/handlers.ts'
import { readPullRequestDiff } from '../src/backend/github/lineComments.ts'
import { type RawCheck, toChecks, usualIn } from '../src/backend/github/queries.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { type PullRequestAction, runsTooLong } from '../src/shared/pullRequest.ts'
import { Rejected } from '../src/shared/rejected.ts'
import { checkRun, checksOf, commitOf, FakeGh, rawPullRequest, reviewThread } from './fakeGh.ts'

let dir: string
let folder: string
let gh: FakeGh
const git = (...args: ReadonlyArray<string>) => execFileSync('git', args, { cwd: folder, encoding: 'utf8' }).trim()
const commit = (path: string, message: string) => {
  mkdirSync(dirname(join(folder, path)), { recursive: true })
  writeFileSync(join(folder, path), message)
  git('add', '.')
  git('commit', '-qm', message)
}
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'github-')))
  folder = join(dir, 'shop')
  mkdirSync(folder)
  gh = new FakeGh(join(dir, 'bin'))
  git('init', '-qb', 'main')
  git('config', 'user.name', 'T')
  git('config', 'user.email', 't@example.com')
  git('config', 'commit.gpgsign', 'false')
  commit('README.md', 'First')
  execFileSync('git', ['init', '-q', '--bare', join(dir, 'acme', 'shop.git')])
  // Ends like GitHub's addresses do, so it is the repo that the fake gh knows.
  git('remote', 'add', 'origin', join(dir, 'acme', 'shop.git'))
  git('push', '-q', 'origin', 'main')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const run = <A, E>(effect: Effect.Effect<A, E, Exec>) =>
  Effect.provide(
    effect,
    Exec.layer.pipe(
      Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ ...process.env, PATH: gh.path } as Env))),
    ),
  )

describe('gh', () => {
  it('tells apart why GitHub has no answer', () => {
    const reason = (stderr: string, code = 1) => problemOf({ code, stderr }).reason
    assert.strictEqual(reason('To get started with GitHub CLI, please run:  gh auth login', 4), 'signedOut')
    assert.strictEqual(reason('gh: Bad credentials (HTTP 401)'), 'signedOut')
    assert.strictEqual(
      reason(
        'none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`',
      ),
      'noRepo',
    )
    assert.strictEqual(
      reason('Post "https://api.github.com/graphql": dial tcp: lookup api.github.com: no such host'),
      'offline',
    )
    assert.strictEqual(reason('gh: API rate limit exceeded for user ID 1. (HTTP 403)'), 'limited')
    const sso = problemOf({
      code: 1,
      stderr:
        'gh: Resource protected by organization SAML enforcement. You must grant your OAuth token access to this organization.\nAuthorize in your web browser: https://github.com/orgs/acme/sso?authorization_request=A1',
    })
    assert.deepStrictEqual([sso.reason, sso.link], ['sso', 'https://github.com/orgs/acme/sso?authorization_request=A1'])
    assert.strictEqual(
      problemOf({
        code: 1,
        stderr: 'pull request create failed: GraphQL: No commits between main and x (createPullRequest)\n',
      }).message,
      'pull request create failed: No commits between main and x',
    )
  })

  it('ends the log of a job where it failed, not where it was cleaned up', () => {
    const at = '2026-12-23T15:29:15.0328933Z'
    const log = [
      ...Array.from({ length: 200 }, (_, line) => `test\tUNKNOWN STEP\t${at} line ${line}`),
      `test\tUNKNOWN STEP\t${at} \u001B[31mexpected 2\u001B[0m`,
      `test\tUNKNOWN STEP\t${at} ##[error]Process completed with exit code 1.`,
      `test\tUNKNOWN STEP\t${at} Cleaning up orphan processes`,
    ].join('\n')
    const lines = endOfFailure(log).split('\n')
    assert.strictEqual(lines.length, 100)
    assert.deepStrictEqual(lines.slice(-2), ['expected 2', '##[error]Process completed with exit code 1.'])
    assert.strictEqual(endOfFailure(`${at} only\n${at} this`), 'only\nthis')
    assert.isBelow(endOfFailure('x'.repeat(5000)).length, 500)
  })
})

describe('checks', () => {
  it('keeps the newest of each, and knows their state', () => {
    const checks = toChecks([
      checkRun('unit', 'FAILURE'),
      checkRun('unit', 'SUCCESS', { startedAt: '2026-12-23T16:00:00Z' }),
      checkRun('lint', 'SUCCESS'),
      checkRun('lint', null, { status: 'QUEUED', startedAt: null }),
      checkRun('docs', 'SKIPPED'),
      checkRun('build', 'CANCELLED'),
      { __typename: 'StatusContext', context: 'deploy', state: 'PENDING', targetUrl: 'javascript:1', createdAt: '' },
    ] as unknown as ReadonlyArray<RawCheck>)
    assert.deepStrictEqual(
      checks.map(({ name, state }) => [name, state]),
      [
        ['CI / build', 'failing'],
        ['CI / docs', 'skipped'],
        ['CI / lint', 'running'],
        ['CI / unit', 'passed'],
        ['deploy', 'running'],
      ],
    )
    assert.isNull(checks.at(-1)?.url)
  })

  it('says how long one usually takes, by those that passed in pull requests merged last', () => {
    const start = Date.parse('2026-12-23T15:00:00Z')
    const after = (minutes: number) => new Date(start + minutes * 60_000).toISOString()
    const merged = (...minutes: ReadonlyArray<number | null>) =>
      ({
        repository: {
          pullRequests: {
            nodes: minutes.map((took) => ({
              commits: checksOf([
                took === null
                  ? checkRun('e2e', 'FAILURE', { completedAt: after(1) })
                  : checkRun('e2e', 'SUCCESS', { completedAt: after(took) }),
                {
                  __typename: 'StatusContext',
                  context: 'deploy',
                  state: 'SUCCESS',
                  targetUrl: null,
                  createdAt: after(0),
                },
              ]),
            })),
          },
        },
      }) as unknown as Parameters<typeof usualIn>[0]
    const isTooLong = (ran: number, ...runs: ReadonlyArray<number | null>) => {
      const raw = [checkRun('e2e', null), { ...checkRun('e2e', null), name: 'new' }]
      const [e2e, other] = toChecks(raw as unknown as ReadonlyArray<RawCheck>, usualIn(merged(...runs)))
      assert(e2e && other)
      assert.isUndefined(other.usual)
      return runsTooLong(e2e, start + ran * 60_000)
    }
    assert.isTrue(isTooLong(21, 9, 30, 8, null, 9))
    assert.isFalse(isTooLong(17, 9, 30, 8, null, 9))
    // The middle of two.
    assert.isTrue(isTooLong(21, 8, 10, 1, 40))
    assert.isFalse(isTooLong(17, 8, 10, 1, 40))
    assert.isFalse(isTooLong(21, 9, 9, null), 'two known runs')
    assert.isFalse(isTooLong(5.5, 1, 1, 1), 'not five minutes more')
    assert.isTrue(isTooLong(6.5, 1, 1, 1))
  })
})

describe('a pull request by its address', () => {
  const url = 'https://github.com/acme/shop/pull/12'
  const address = { url, repo: 'Acme/shop', number: 12 }
  const [shop, part, other, gone] = ['shop', 'part', 'other', 'gone'].map((id) => ProjectId.make(id))
  const projects = () => {
    assert(shop && part && other && gone)
    mkdirSync(join(folder, 'part'))
    mkdirSync(join(dir, 'other'))
    execFileSync('git', ['init', '-q'], { cwd: join(dir, 'other') })
    return [
      { id: other, path: join(dir, 'other') },
      { id: gone, path: join(dir, 'gone') },
      { id: shop, path: folder },
      { id: part, path: join(folder, 'part') },
    ]
  }
  it.live('has the projects of its repo, and its branch unless that is in a fork', () =>
    run(
      Effect.gen(function* () {
        const all = projects()
        gh.set({ pullRequests: [rawPullRequest({ headRefName: 'basket' })] })
        const { find } = makeGitHub()
        assert.deepStrictEqual(yield* find(all, address), { projectIds: [shop, part], branch: 'basket' } as never)
        gh.set({ pullRequests: [rawPullRequest({ headRepository: { nameWithOwner: 'eve/shop' } })] })
        assert.strictEqual((yield* find(all, address))?.branch, null)
        const asked = gh.calls().length
        assert.isNull(yield* find(all, { ...address, url: 'https://github.com/acme/till/pull/12', repo: 'acme/till' }))
        assert.strictEqual(gh.calls().length, asked)
        // The same number in the repo that a fork is of.
        const upstream = { url: 'https://github.com/up/shop/pull/12', repo: 'up/shop', number: 12 }
        git('remote', 'add', 'upstream', 'https://github.com/up/shop.git')
        assert.isNull(yield* find(all, upstream))
        const missing = yield* Effect.flip(find(all, { ...address, url: `${url}3`, number: 123 }))
        assert.strictEqual(missing.message, 'There is no pull request #123.')
      }),
    ),
  )
})

describe('a new pull request', () => {
  it('is named after its only commit, or its branch', () => {
    const one = { subject: 'Fix login', body: 'It broke.' }
    assert.deepStrictEqual(describeCommits('x', [one], null), { title: 'Fix login', body: 'It broke.' })
    assert.deepStrictEqual(describeCommits('fix-it', [one, { subject: 'Test it', body: '' }], null), {
      title: 'Fix it',
      body: '- Fix login\n- Test it',
    })
    assert.strictEqual(describeCommits('x', [one], '## Why').body, '## Why')
    assert.strictEqual(titleFrom('kamil/adplat-1234-fix-login'), 'ADPLAT-1234: fix login')
    assert.strictEqual(titleFrom('feature.ADPLAT-1234.fix-login'), 'ADPLAT-1234: fix login')
    assert.strictEqual(titleFrom('ADPLAT-1234'), 'ADPLAT-1234')
    assert.strictEqual(titleFrom('try/fix-login-2'), 'Fix login 2')
  })

  it('knows the repo in any address', () => {
    for (const url of [
      'git@github.com:Acme/shop.git',
      'https://u:p@ghe.acme.io/acme/shop',
      'ssh://git@h:22/acme/shop/',
    ])
      assert.strictEqual(repoIn(url), 'acme/shop')
    assert.isNull(repoIn('shop'))
  })

  it.live('is proposed from the branch, and pushed when it is made', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        assert.deepStrictEqual(yield* gitHub.read(folder, null), { _tag: 'NoBranch', branch: 'main' })
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        writeFileSync(join(folder, 'more.ts'), '')
        git('config', 'status.showUntrackedFiles', 'no')
        gh.set({ template: '## Why' })
        const proposed = yield* gitHub.read(folder, null)
        assert.deepStrictEqual(proposed, {
          _tag: 'None',
          proposal: {
            branch: 'basket',
            title: 'Add a basket',
            body: '## Why',
            base: 'main',
            bases: ['main'],
            hasCommits: true,
            uncommitted: 1,
            pushed: false,
            lostTests: { deleted: [], skipped: [] },
          },
        })
        // Where the branch started, until that is gone.
        git('config', 'branch.basket.gh-merge-base', 'parent')
        const baseOf = Effect.map(gitHub.read(folder, null), (it) => it._tag === 'None' && it.proposal.base)
        gh.set({ branches: ['parent'] })
        assert.strictEqual(yield* baseOf, 'parent')
        gh.set({ branches: [] })
        assert.strictEqual(yield* baseOf, 'main')
        const wanted = { branch: 'basket', base: 'main', title: '--web', body: 'Why not?', draft: true }
        yield* gitHub.create(folder, wanted)
        assert.strictEqual(git('rev-parse', 'origin/basket'), git('rev-parse', 'HEAD'))
        const made = yield* gitHub.read(folder, null)
        assert(made._tag === 'Found')
        const { base, body, isHere, state, title } = made.pullRequest
        assert.deepStrictEqual(
          { base, body, isHere, state, title },
          { base: 'main', body: 'Why not?', isHere: true, state: 'draft', title: '--web' },
        )
      }),
    ),
  )

  it.live('says which tests the branch deletes or skips, not those that only moved', () =>
    run(
      Effect.gen(function* () {
        const write = (path: string, ...lines: ReadonlyArray<string>) => {
          mkdirSync(dirname(join(folder, path)), { recursive: true })
          writeFileSync(join(folder, path), lines.map((line) => `${line}\n`).join(''))
        }
        const tests = (name: string) => Array.from({ length: 9 }, (_, at) => `it('${name} ${at}', () => {})`)
        const save = () => {
          git('add', '-A')
          git('commit', '-qm', 'Save')
        }
        write('shop/login.test.ts', ...tests('login'))
        write('shop/old.test.ts', ...tests('old'))
        write('shop/a.ts', 'export {}')
        write('shop/export.test.ts', ...tests('export'), "it.skip('slow', () => {})")
        write('shop/test_cart.py', 'def test_a(): pass')
        write('shop/notes.md', 'Notes')
        save()
        git('push', '-q', 'origin', 'main')
        git('checkout', '-qb', 'basket')
        const lost = Effect.map(makeGitHub().read(folder, null), (it) => it._tag === 'None' && it.proposal.lostTests)
        rmSync(join(folder, 'shop/login.test.ts'))
        rmSync(join(folder, 'shop/a.ts'))
        git('mv', 'shop/old.test.ts', 'shop/new name.test.ts')
        const [first = '', ...rest] = tests('export')
        write(
          'shop/export.test.ts',
          "describe('all', () => {",
          "  it.skip('slow', () => {})",
          first,
          "  it.skip('x')",
          ...rest,
        )
        write('shop/test_cart.py', '@pytest.mark.skip', 'def test_a(): pass', "@pytest.mark.skipif(CI, reason='')")
        write('shop/notes.md', 'Never it.skip( a test')
        save()
        // What main got since is not the branch's.
        git('checkout', '-q', 'main')
        write('shop/late.test.ts', ...tests('late'))
        save()
        git('push', '-q', 'origin', 'main')
        git('checkout', '-q', 'basket')
        assert.deepStrictEqual(yield* lost, {
          deleted: ['shop/login.test.ts'],
          skipped: [
            { path: 'shop/export.test.ts', line: 4 },
            { path: 'shop/test_cart.py', line: 1 },
          ],
        })
        const inShop = yield* makeGitHub().read(join(folder, 'shop'), null)
        assert(inShop._tag === 'None')
        assert.deepStrictEqual(inShop.proposal.lostTests.deleted, ['login.test.ts'])
        assert.strictEqual(inShop.proposal.lostTests.skipped[0]?.path, 'export.test.ts')
      }),
    ),
  )

  it.live('has the files of its comments as seen from the project, which may be a part of the repo', () =>
    run(
      Effect.gen(function* () {
        git('checkout', '-qb', 'basket')
        commit('apps/shop/a.ts', 'Add a basket')
        const threads = ['apps/shop/a.ts', 'README.md'].map((path) => reviewThread({ id: path, path }))
        gh.set({ pullRequests: [rawPullRequest({ headRefName: 'basket', reviewThreads: { nodes: threads } })] })
        const paths = Effect.fnUntraced(function* (cwd: string) {
          const answer = yield* makeGitHub().read(cwd, null)
          return answer._tag === 'Found' ? answer.pullRequest.threads.map(({ path }) => path) : []
        })
        assert.deepStrictEqual(yield* paths(join(folder, 'apps', 'shop')), ['a.ts', '../../README.md'])
        assert.deepStrictEqual(yield* paths(folder), ['apps/shop/a.ts', 'README.md'])
        const resolved = { nodes: threads.map((thread) => ({ ...thread, isResolved: true })) }
        gh.set({ pullRequests: [rawPullRequest({ headRefName: 'basket', reviewThreads: resolved })] })
        const answer = yield* makeGitHub().read(join(folder, 'apps', 'shop'), null)
        assert(answer._tag === 'Found')
        assert.deepStrictEqual(
          answer.pullRequest.resolved.map(({ path }) => path),
          ['a.ts', '../../README.md'],
        )
      }),
    ),
  )

  it.live('is refused from another branch than the user saw, and never forced', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        const wanted = { branch: 'basket', base: 'main', title: 'Basket', body: '', draft: false }
        const other = yield* Effect.flip(gitHub.create(folder, { ...wanted, branch: 'other' }))
        assert.include(other.message, 'no longer checked out')
        git('push', '-q', 'origin', 'basket')
        git('commit', '--amend', '-qm', 'Changed')
        assert.include((yield* Effect.flip(gitHub.create(folder, wanted))).message, 'Not pushed.')
        // Of a long story it has the end, from the start of a line.
        const hook = join(folder, '.git', 'hooks', 'pre-push')
        writeFileSync(hook, '#!/bin/sh\nseq -f "line %g of the checks" 1 100 >&2\nexit 1\n')
        chmodSync(hook, 0o755)
        const { message } = yield* Effect.flip(gitHub.create(folder, wanted))
        assert.match(message, /^Not pushed\. line \d+ of the checks\n/)
        assert.include(message, 'line 100 of the checks')
        assert.isBelow(message.length, 700)
        assert.deepStrictEqual(gh.changes(), [])
      }),
    ),
  )
})

describe('the pull request of a branch', () => {
  it.live('is the open one from this repo, not a namesake from a fork', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        const fork = rawPullRequest({ number: 20, headRepository: { nameWithOwner: 'mallory/shop' } })
        gh.set({ pullRequests: [fork] })
        assert.strictEqual((yield* gitHub.read(folder, null))._tag, 'None')
        gh.set({ pullRequests: [fork, rawPullRequest({ number: 14, state: 'CLOSED' }), rawPullRequest()] })
        const found = yield* gitHub.read(folder, null)
        assert(found._tag === 'Found')
        assert.strictEqual(found.pullRequest.number, 12)
        assert.strictEqual(found.branch, 'basket')
        const asked = yield* gitHub.read(folder, 20)
        assert(asked._tag === 'Found')
        assert.isFalse(asked.pullRequest.isHere)
        assert.strictEqual(asked.branch, 'basket')
        // As `gh pr checkout` leaves one of a fork.
        git('checkout', '-qb', 'pr-20-basket')
        git('config', 'branch.pr-20-basket.remote', 'origin')
        git('config', 'branch.pr-20-basket.merge', 'refs/pull/20/head')
        const checkedOut = yield* gitHub.read(folder, null)
        assert(checkedOut._tag === 'Found')
        assert.isTrue(checkedOut.pullRequest.isHere)
        assert.strictEqual(checkedOut.branch, 'pr-20-basket')
        git('checkout', '-q', '--detach')
        const loose = yield* gitHub.read(folder, 12)
        assert.isNull(loose._tag === 'Found' ? loose.branch : 'none')
      }),
    ),
  )

  it.live('tells whether the folder has its latest commit, but not of a branch that was rewritten here', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        const latest = Effect.fnUntraced(function* (headRefOid: string, changes = {}, cwd = folder) {
          gh.set({ pullRequests: [rawPullRequest({ headRefOid, ...changes })] })
          const found = yield* gitHub.read(cwd, 12)
          return found._tag === 'Found' ? found.pullRequest.hasLatest : 'none'
        })
        const pushed = git('rev-parse', 'HEAD')
        assert.isTrue(yield* latest(pushed))
        commit('basket.ts', 'Not pushed yet')
        assert.isTrue(yield* latest(pushed, { isDraft: true }))
        git('reset', '-q', '--soft', 'main')
        git('commit', '-qm', 'Both in one')
        assert.isTrue(yield* latest(pushed))
        // The author's, before and after it was fetched.
        assert.isFalse(yield* latest('b'.repeat(40)))
        const theirs = git('commit-tree', '-p', pushed, '-m', 'Theirs', 'HEAD^{tree}')
        assert.isFalse(yield* latest(theirs, { isDraft: true }))
        assert.isNull(yield* latest(theirs, { state: 'MERGED' }))
        const shallow = join(dir, 'shallow')
        git('clone', '-q', '--depth=1', '--branch=basket', `file://${folder}`, shallow)
        execFileSync('git', ['remote', 'set-url', 'origin', join(dir, 'acme', 'shop.git')], { cwd: shallow })
        execFileSync('git', ['fetch', '-q', '--depth=1', `file://${folder}`, 'main'], { cwd: shallow })
        assert.isNull(yield* latest(git('rev-parse', 'main'), {}, shallow))
        git('reflog', 'expire', '--expire=all', 'refs/heads/basket')
        assert.isNull(yield* latest(theirs))
        git('checkout', '-q', 'main')
        assert.isNull(yield* latest(theirs))
      }),
    ),
  )

  it.live('is found while its branch is rebased, but nothing is made or looked after then', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        git('checkout', '-q', 'main')
        commit('basket.ts', 'Another basket')
        git('checkout', '-q', 'basket')
        assert.throws(() => git('rebase', 'main'))
        assert.deepStrictEqual(yield* gitHub.read(folder, null), { _tag: 'Rebasing', branch: 'basket' })
        const wanted = { branch: 'basket', base: 'main', title: 'Basket', body: '', draft: false }
        assert.include((yield* Effect.flip(gitHub.create(folder, wanted))).message, 'Nothing was created')
        gh.set({ pullRequests: [rawPullRequest()] })
        // By its number is how those that are looked after are read.
        for (const number of [null, rawPullRequest().number]) {
          const found = yield* gitHub.read(folder, number)
          assert(found._tag === 'Found')
          assert.isFalse(found.pullRequest.isHere)
          assert.strictEqual(found.branch, 'basket')
        }
        git('rebase', '--abort')
        const found = yield* gitHub.read(folder, null)
        assert.isTrue(found._tag === 'Found' && found.pullRequest.isHere)
      }),
    ),
  )

  it.live('makes place for a new one when the branch went on after it was merged', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        gh.set({ pullRequests: [rawPullRequest({ state: 'MERGED', headRefOid: git('rev-parse', 'HEAD') })] })
        assert.strictEqual((yield* gitHub.read(folder, null))._tag, 'Found')
        commit('basket.ts', 'Fix the basket')
        assert.strictEqual((yield* gitHub.read(folder, null))._tag, 'None')
      }),
    ),
  )

  it.live('makes place for a new one when the branch was rebased after it was merged', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        gh.set({ pullRequests: [rawPullRequest({ state: 'MERGED', headRefOid: git('rev-parse', 'HEAD') })] })
        // Nothing new yet, so the old one still says more than an empty form.
        git('reset', '-q', '--hard', 'main')
        assert.strictEqual((yield* gitHub.read(folder, null))._tag, 'Found')
        commit('basket.ts', 'Fix the basket')
        assert.strictEqual((yield* gitHub.read(folder, null))._tag, 'None')
      }),
    ),
  )

  it.live('makes place for a new one when the branch went on after its last commit was made on GitHub', () =>
    run(
      Effect.gen(function* () {
        const projectId = ProjectId.make('p')
        // A new one each time, as it remembers what it asked.
        const found = Effect.gen(function* () {
          const gitHub = makeGitHub()
          const answer = yield* gitHub.read(folder, null)
          const { found } = yield* gitHub.ofBranches([{ projectId, cwd: folder, branch: 'basket' }])
          assert.strictEqual(found.length === 1, answer._tag === 'Found')
          return found.length === 1
        })
        const commitHere = (oid = git('rev-parse', 'HEAD')) =>
          commitOf(oid, git('log', '-1', '--format=%B'), git('log', '-1', '--format=%aI'))
        const merged = (history?: ReadonlyArray<unknown>) =>
          gh.set({ pullRequests: [rawPullRequest({ state: 'MERGED', headRefOid: 'b'.repeat(40), history })] })
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        const update = commitOf('b'.repeat(40), 'Merge main into basket', '2026-12-23T15:00:00Z')
        const updated = [commitHere(), update]
        const rebased = [commitHere('b'.repeat(40))]
        // A stranger's old one with the same name.
        merged([update])
        assert.isFalse(yield* found)
        for (const history of [updated, rebased]) {
          merged(history)
          assert.isTrue(yield* found)
        }
        commit('basket.ts', 'Fix the basket')
        for (const history of [updated, rebased]) {
          merged(history)
          assert.isFalse(yield* found)
        }
        // GitHub can't tell.
        merged()
        assert.isTrue(yield* found)

        merged(updated)
        const gitHub = makeGitHub()
        yield* gitHub.read(folder, null)
        yield* gitHub.read(folder, null)
        const asked = gh
          .calls()
          .slice(-3)
          .filter(({ input }) => input.includes('authoredDate'))
        assert.lengthOf(asked, 1)
      }),
    ),
  )

  it.live('is reviewed without asking again for the repo that the list knows', () =>
    run(
      Effect.gen(function* () {
        gh.set({ pullRequests: [rawPullRequest()], inbox: { toReview: [], mine: [], assigned: [] } })
        yield* makeGitHub().inbox(folder)
        yield* makeGitHub().source(folder, 12)
        assert.lengthOf(
          gh.calls().filter(({ args }) => args[0] === 'repo'),
          1,
        )
      }),
    ),
  )

  it.effect('is found again within an hour after its repo got another name', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        gh.set({ pullRequests: [rawPullRequest()] })
        const tag = Effect.map(gitHub.read(folder, null), ({ _tag }) => _tag)
        const asked = () => gh.calls().filter(({ args }) => args[0] === 'repo').length
        assert.strictEqual(yield* tag, 'Found')
        gh.set({
          url: 'https://github.com/acme/store',
          pullRequests: [rawPullRequest({ headRepository: { nameWithOwner: 'acme/store' } })],
        })
        yield* TestClock.adjust('59 minutes')
        yield* tag
        assert.strictEqual(asked(), 1)
        yield* TestClock.adjust('2 minutes')
        // The name that is known does until GitHub gives another.
        gh.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
        assert.strictEqual((yield* Effect.flip(tag)).message, 'GitHub can’t be reached.')
        assert.deepStrictEqual(
          gh
            .calls()
            .slice(-2)
            .map(({ args }) => args[0]),
          ['repo', 'api'],
        )
        gh.set({ fail: null })
        assert.strictEqual(yield* tag, 'Found')
        yield* tag
        assert.strictEqual(asked(), 3)
      }),
    ),
  )

  it.effect('tells the overview of conflicts, once GitHub knows', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        const projectId = ProjectId.make('p')
        git('checkout', '-qb', 'basket')
        commit('basket.ts', 'Add a basket')
        const conflicts = Effect.fnUntraced(function* (changes: Record<string, unknown>) {
          gh.set({ pullRequests: [rawPullRequest({ headRefOid: git('rev-parse', 'HEAD'), ...changes })] })
          const { found } = yield* gitHub.ofBranches([{ projectId, cwd: folder, branch: 'basket' }])
          return found.map(({ conflicts }) => conflicts)
        })
        assert.deepStrictEqual(yield* conflicts({}), ['no'])
        assert.deepStrictEqual(yield* conflicts({ mergeable: 'CONFLICTING', isDraft: true }), ['yes'])
        assert.deepStrictEqual(yield* conflicts({ mergeable: 'UNKNOWN' }), ['checking'])
        // GitHub never works it out for these.
        assert.deepStrictEqual(yield* conflicts({ mergeable: 'UNKNOWN', state: 'MERGED' }), ['no'])
        assert.match(gh.calls().at(-1)?.input ?? '', /fragment Brief.* mergeable/)
      }),
    ),
  )

  it.live('is found when a tag has the name of the branch', () =>
    run(
      Effect.gen(function* () {
        git('checkout', '-qb', 'basket')
        git('tag', 'basket')
        gh.set({ pullRequests: [rawPullRequest()] })
        assert.strictEqual((yield* makeGitHub().read(folder, null))._tag, 'Found')
      }),
    ),
  )

  it.live('has all checks, open threads and people', () =>
    run(
      Effect.gen(function* () {
        git('checkout', '-qb', 'basket')
        const comment = { author: { login: 'ben' }, createdAt: '2026-12-23T14:00:00Z' }
        gh.set({
          moreChecks: checksOf([checkRun('lint', null)]),
          pullRequests: [
            rawPullRequest({
              commits: checksOf([checkRun('unit', 'FAILURE')], 'next'),
              reviewThreads: {
                nodes: [
                  reviewThread(),
                  reviewThread({ id: 'PRRT_2', isResolved: true }),
                  // The start of now belongs to the line of now, never to the one of then.
                  reviewThread({ id: 'lines', startLine: 2, originalStartLine: 1, startDiffSide: 'RIGHT' }),
                  reviewThread({ id: 'old', line: null, originalStartLine: 1, startDiffSide: 'RIGHT' }),
                  reviewThread({ id: 'both sides', startLine: 2, startDiffSide: 'LEFT' }),
                ],
              },
              reviewRequests: { nodes: [{ requestedReviewer: { name: 'Platform' } }, { requestedReviewer: null }] },
              latestOpinionatedReviews: {
                nodes: [{ author: { __typename: 'User', login: 'ben' }, state: 'CHANGES_REQUESTED' }],
              },
              reviews: {
                nodes: [
                  { id: 'R', author: null, body: 'Nearly.', state: 'COMMENTED', submittedAt: '2026-12-23T13:00:00Z' },
                ],
              },
              comments: {
                totalCount: 60,
                nodes: [
                  { ...comment, id: 'C1', body: 'Nice.', isMinimized: false },
                  { ...comment, id: 'C2', body: 'Spam', isMinimized: true },
                ],
              },
              mergeStateStatus: 'BLOCKED',
              viewerCanEnableAutoMerge: true,
            }),
          ],
        })
        const found = yield* makeGitHub().read(folder, null)
        assert(found._tag === 'Found')
        const it = found.pullRequest
        assert.deepStrictEqual(
          it.checks.map(({ name, state }) => [name, state]),
          [
            ['CI / lint', 'running'],
            ['CI / unit', 'failing'],
          ],
        )
        assert.deepStrictEqual(
          it.threads.map(({ id, line, startLine }) => [id, startLine, line]),
          [
            ['PRRT_1', null, 3],
            ['lines', 2, 3],
            ['old', 1, 3],
            ['both sides', null, 3],
          ],
        )
        assert.deepStrictEqual(
          it.resolved.map(({ id }) => id),
          ['PRRT_2'],
        )
        assert.deepStrictEqual(
          it.threads.slice(0, 1).map(({ code, id, line, path }) => [id, path, line, code]),
          [['PRRT_1', 'src/basket.ts', 3, ' const items = []\n-return items\n+return items.slice(0, -1)']],
        )
        assert.deepStrictEqual(it.reviewers, [
          { name: 'ghost', state: 'commented', canAskAgain: false },
          { name: 'ben', state: 'changesRequested', canAskAgain: true },
          { name: 'Platform', state: 'requested', canAskAgain: false },
        ])
        assert.deepStrictEqual(
          it.comments.map(({ author, body, verdict }) => [author, body, verdict]),
          [
            ['ghost', 'Nearly.', 'commented'],
            ['ben', 'Nice.', null],
          ],
        )
        assert.deepStrictEqual(
          [it.olderComments, it.mergeability, it.autoMerge, it.methods],
          [58, 'blocked', 'possible', ['squash', 'merge']],
        )
      }),
    ),
  )

  it.live('has every open thread of a busy one, and its newest comments', () =>
    run(
      Effect.gen(function* () {
        const [opening] = reviewThread().comments.nodes
        const said = Array.from({ length: 61 }, (_, at) => ({ ...opening, id: `C${at + 1}` }))
        const settled = Array.from({ length: 120 }, (_, at) => reviewThread({ id: `T${at}`, isResolved: true }))
        const review = (id: string, body: string) => ({
          ...{ id, body, author: { login: 'ben' }, state: 'COMMENTED', submittedAt: '2026-12-23T13:00:00Z' },
        })
        const busy = (changes = {}) =>
          rawPullRequest({
            reviewThreads: { nodes: [reviewThread({ comments: { nodes: said } }), ...settled] },
            reviews: { nodes: [review('first', 'Look.'), ...settled.map(({ id }) => review(id, ''))] },
            ...changes,
          })
        const read = Effect.gen(function* () {
          const found = yield* makeGitHub().read(folder, 12)
          assert(found._tag === 'Found')
          return found.pullRequest
        })
        gh.set({ pullRequests: [busy()] })
        const { comments, isComplete, threads } = yield* read
        assert.isTrue(isComplete)
        assert.deepStrictEqual(
          comments.map(({ id }) => id),
          ['first'],
        )
        assert.deepStrictEqual(
          threads.map(({ id }) => id),
          ['PRRT_1'],
        )
        const [thread] = threads
        assert.deepStrictEqual(
          thread?.comments.slice(0, 2).map(({ id }) => id),
          ['C1', 'C32'],
        )
        assert.deepStrictEqual([thread?.comments.at(-1)?.id, thread?.leftOut], ['C61', 30])
        assert.include(thread?.code, 'const items')

        // Nobody waits for what is over.
        const before = gh.calls().length
        gh.set({ pullRequests: [busy({ state: 'MERGED' })] })
        assert.isFalse((yield* read).isComplete)
        assert.lengthOf(gh.calls().slice(before), 1)
        // Nor for ever, and what GitHub left out may be open.
        gh.set({ pullRequests: [busy({ reviewThreads: { nodes: Array(11).fill(settled).flat() } })] })
        assert.isFalse((yield* read).isComplete)
        gh.set({ pullRequests: [rawPullRequest({ reviewThreads: { nodes: [null] } })] })
        assert.isFalse((yield* read).isComplete)
      }),
    ),
  )

  it.live('changes with gh, and only when the user saw its newest commit', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        gh.set({
          pullRequests: [
            rawPullRequest({
              reviewThreads: { nodes: [reviewThread()] },
              commits: checksOf([checkRun('unit', 'FAILURE')]),
            }),
          ],
        })
        yield* gitHub.change(folder, 12, { _tag: 'SetDraft', draft: true })
        yield* gitHub.change(folder, 12, { _tag: 'RunAgain', runs: [5, 5, 6] })
        yield* gitHub.change(folder, 12, {
          _tag: 'Reply',
          reviewThread: 'PRRT_1',
          lastComment: 'PRRC_1',
          body: '@done "it"',
        })
        yield* gitHub.change(folder, 12, { _tag: 'Merge', method: 'squash', base: 'main', headSha: 'abc', auto: true })
        yield* gitHub.change(folder, 12, { _tag: 'CancelAutoMerge' })
        const repo = '--repo=github.com/acme/shop'
        assert.deepStrictEqual(
          gh.changes().flatMap(({ args }) => (args[0] === 'api' ? [] : [args])),
          [
            ['pr', 'ready', '12', repo, '--undo'],
            ['run', 'rerun', '5', '--failed', repo],
            ['run', 'rerun', '6', '--failed', repo],
            ['pr', 'merge', '12', repo, '--squash', '--match-head-commit=abc', '--auto'],
            ['pr', 'merge', '12', repo, '--disable-auto'],
          ],
        )
        const now = yield* gitHub.read(folder, 12)
        assert(now._tag === 'Found')
        assert.strictEqual(now.pullRequest.threads[0]?.comments[1]?.body, '@done "it"')
        yield* gitHub.change(folder, 12, { _tag: 'Resolve', reviewThread: 'PRRT_1', lastComment: 'PRRC_1' })
        const then = yield* gitHub.read(folder, 12)
        assert(then._tag === 'Found')
        assert.deepStrictEqual(then.pullRequest.threads, [])
      }),
    ),
  )

  it.live('merges only into the branch that the user said yes to', () =>
    run(
      Effect.gen(function* () {
        const merge = (auto: boolean) =>
          makeGitHub().change(folder, 12, { _tag: 'Merge', method: 'squash', base: 'parent', headSha: 'abc', auto })
        gh.set({ pullRequests: [rawPullRequest()] })
        for (const auto of [false, true]) {
          const { message } = yield* Effect.flip(merge(auto))
          assert.strictEqual(message, 'It goes into main now. Nothing was merged.')
        }
        gh.set({ fail: { code: 1, stderr: 'error connecting to api.github.com' } })
        yield* Effect.flip(merge(false))
        assert.deepStrictEqual(gh.changes(), [])
        gh.set({ fail: null, pullRequests: [rawPullRequest({ baseRefName: 'parent' })] })
        yield* merge(false)
        assert.lengthOf(gh.changes(), 1)
      }),
    ),
  )

  it.live('runs again what can, and says why the rest can’t', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        const again = Effect.fnUntraced(function* (noRerun: Readonly<Record<string, string>>) {
          gh.set({ pullRequests: [rawPullRequest()], noRerun })
          const before = gh.changes().length
          const result = yield* Effect.result(gitHub.change(folder, 12, { _tag: 'RunAgain', runs: [5, 6] }))
          const asked = gh
            .changes()
            .slice(before)
            .map(({ args }) => args[2])
          return [asked, Result.isFailure(result) ? result.failure.message : null]
        })
        const running = 'A workflow is still running, so its failed jobs can’t run again yet.'
        const isRunning = 'This workflow is already running'
        assert.deepStrictEqual(yield* again({}), [['5', '6'], null])
        assert.deepStrictEqual(yield* again({ 5: isRunning }), [['5', '6'], running])
        assert.deepStrictEqual(yield* again({ 5: isRunning, 6: isRunning }), [['5', '6'], running])
        const old = 'run 6 cannot be rerun; it is over a month old'
        assert.deepStrictEqual(yield* again({ 5: isRunning, 6: 'it is over a month old' }), [['5', '6'], old])
        gh.set({ fail: { code: 4, stderr: 'gh auth login' } })
        assert.deepStrictEqual((yield* again({}))[0], ['5'])
      }),
    ),
  )

  it.live('looks whether a reply arrived when gh fails, so that it isn’t sent twice', () =>
    run(
      Effect.gen(function* () {
        const exec = yield* Exec
        const tooLong = Effect.fail(new Rejected({ message: 'gh took too long, and was stopped.' }))
        const reply = (lastComment: string, does: (input: string) => 'nothing' | 'all' | 'half') =>
          makeGitHub()
            .change(folder, 12, { _tag: 'Reply', reviewThread: 'PRRT_1', lastComment, body: 'Done.\n' })
            .pipe(
              Effect.provideService(Exec, {
                run: (command, args, options) => {
                  const now = command === 'gh' ? does(options.input ?? '') : 'all'
                  if (now === 'nothing') return tooLong
                  const all = exec.run(command, args, options)
                  return now === 'all' ? all : Effect.andThen(all, tooLong)
                },
              }),
            )
        gh.set({ pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread()] } })] })
        const isReply = (input: string) => input.includes('mutation')
        yield* reply('PRRC_1', (input) => (isReply(input) ? 'half' : 'all'))
        // The same words from before don't count.
        const lost = yield* Effect.flip(reply('reply-1', (input) => (isReply(input) ? 'nothing' : 'all')))
        assert.strictEqual(lost.message, 'GitHub took too long to answer.')
        const unknown = yield* Effect.flip(reply('reply-1', (input) => (input === '' ? 'all' : 'nothing')))
        assert.strictEqual(unknown.message, 'GitHub took too long to answer. It may have been sent.')
        assert.lengthOf(gh.changes(), 1)
      }),
    ),
  )

  it.live('resolves a thread only with the comments that the user saw', () =>
    run(
      Effect.gen(function* () {
        const [first] = reviewThread().comments.nodes
        const comments = (count: number) => ({
          nodes: Array.from({ length: count }, (_, at) => ({ ...first, id: `C${at + 1}` })),
        })
        const has = (count: number) =>
          gh.set({
            pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread({ comments: comments(count) })] } })],
          })
        const resolve = Effect.fnUntraced(function* (seen: number) {
          has(seen)
          const gitHub = makeGitHub()
          const found = yield* gitHub.read(folder, 12)
          assert(found._tag === 'Found')
          const lastComment = found.pullRequest.threads[0]?.comments.at(-1)?.id ?? null
          return gitHub.change(folder, 12, { _tag: 'Resolve', reviewThread: 'PRRT_1', lastComment })
        })
        const late = yield* resolve(1)
        has(2)
        assert.include((yield* Effect.flip(late)).message, 'Nothing was resolved.')
        assert.deepStrictEqual(gh.changes(), [])
        yield* yield* resolve(2)
        yield* yield* resolve(61)
        assert.lengthOf(gh.changes(), 2)
      }),
    ),
  )

  it.live('asks a reviewer to look again, but only somebody else who has not approved', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        const by = (login: string, state: string, changes = {}) => ({
          ...{ id: login, author: { __typename: 'User', login }, body: '', state, submittedAt: '2026-12-23T13:00:00Z' },
          ...changes,
        })
        gh.set({
          pullRequests: [
            rawPullRequest({
              reviews: {
                nodes: [
                  by('cat', 'COMMENTED'),
                  by('lint', 'COMMENTED', { author: { __typename: 'Bot', login: 'lint' } }),
                  by('me', 'COMMENTED', { viewerDidAuthor: true }),
                ],
              },
              latestOpinionatedReviews: { nodes: [by('ben', 'CHANGES_REQUESTED'), by('dan', 'APPROVED')] },
            }),
          ],
        })
        const reviewers = Effect.gen(function* () {
          const found = yield* gitHub.read(folder, 12)
          return found._tag === 'Found' ? found.pullRequest.reviewers : []
        })
        const askable = Effect.map(reviewers, (all) => all.flatMap((one) => (one.canAskAgain ? [one.name] : [])))
        assert.deepStrictEqual(yield* askable, ['cat', 'ben'])
        yield* gitHub.change(folder, 12, { _tag: 'AskAgain', reviewer: 'ben' })
        assert.deepStrictEqual(gh.changes(), [
          {
            args: [
              ...['api', '--hostname=github.com', '--method=POST'],
              ...['repos/acme/shop/pulls/12/requested_reviewers', '--input', '-'],
            ],
            input: '{"reviewers":["ben"]}',
          },
        ])
        assert.deepStrictEqual(yield* askable, ['cat'])
        assert.strictEqual((yield* reviewers).find(({ name }) => name === 'ben')?.state, 'requested')
      }),
    ),
  )

  it.live('reviews the commit that the user saw, and nothing newer', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        const headSha = 'a'.repeat(40)
        gh.set({ pullRequests: [rawPullRequest()] })
        const review = (changes: Partial<Extract<PullRequestAction, { _tag: 'Review' }>>) =>
          gitHub.change(folder, 12, { _tag: 'Review', verdict: 'approve', body: '', headSha, comments: [], ...changes })
        assert.include((yield* Effect.flip(review({ headSha: 'b'.repeat(40) }))).message, 'newer commits')
        for (const verdict of ['requestChanges', 'comment'] as const)
          assert.include((yield* Effect.flip(review({ verdict, body: ' \n' }))).message, 'Say what')
        assert.deepStrictEqual(gh.changes(), [])
        yield* review({})
        yield* review({ verdict: 'requestChanges', body: 'Loses "one".' })
        yield* review({ verdict: 'comment', body: 'Nice.' })
        assert.deepStrictEqual(
          gh.changes().map(({ input }) => JSON.parse(input).variables),
          [
            { id: 'PR_1', commit: headSha, event: 'APPROVE', body: '', threads: [] },
            { id: 'PR_1', commit: headSha, event: 'REQUEST_CHANGES', body: 'Loses "one".', threads: [] },
            { id: 'PR_1', commit: headSha, event: 'COMMENT', body: 'Nice.', threads: [] },
          ],
        )
      }),
    ),
  )

  it.live('looks whether a review arrived when gh fails, so that it isn’t sent twice', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        const review = { _tag: 'Review', verdict: 'comment', headSha: 'a'.repeat(40), comments: [] } as const
        gh.set({ pullRequests: [rawPullRequest()], late: 'gh: HTTP 502' })
        yield* gitHub.change(folder, 12, { ...review, body: 'Nice.' })
        assert.lengthOf(gh.changes(), 1)
        // The same words again, of which GitHub got nothing: those of before don't count.
        gh.set({ ignores: true })
        assert.strictEqual(
          (yield* Effect.flip(gitHub.change(folder, 12, { ...review, body: 'Nice.' }))).message,
          'HTTP 502',
        )
      }),
    ),
  )

  describe('comments on lines', () => {
    const headSha = 'a'.repeat(40)
    const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `line ${from + at}`)
    /** What the pull request does to `né w.ts`: lines 20 and 21 become three others. */
    const setUp = () => {
      commit('né w.ts', `${lines(1, 40).join('\n')}\n`)
      git('switch', '-qc', 'basket')
      commit('né w.ts', `${[...lines(1, 19), 'one', '-- two', 'three', ...lines(22, 40)].join('\n')}\n`)
      gh.set({ pullRequests: [rawPullRequest()], diff: `${git('diff', 'main...basket')}\n` })
      const [before, after] = [git('rev-parse', 'main:né w.ts'), git('rev-parse', 'basket:né w.ts')]
      const added = { path: 'né w.ts', line: 21, quote: '-- two\nthree', removed: false, file: after, text: 'Why?' }
      const removed = { path: 'né w.ts', line: 20, quote: 'line 20', removed: true, file: before, text: 'Keep it.' }
      return { added, removed }
    }
    type Review = Extract<PullRequestAction, { _tag: 'Review' }>
    type Comments = Review['comments']
    const review = (comments: Comments, changes: { readonly headSha?: string } = {}) =>
      makeGitHub().change(folder, 12, { _tag: 'Review', verdict: 'comment', body: '', headSha, comments, ...changes })

    it.live('go with a review, all in one request', () =>
      run(
        Effect.gen(function* () {
          const { added, removed } = setUp()
          yield* review([added, removed, { ...added, line: 25, quote: 'line 24' }])
          const place = { path: 'né w.ts', side: 'RIGHT' }
          assert.deepStrictEqual(
            gh.changes().map(({ input }) => JSON.parse(input).variables),
            [
              {
                ...{ id: 'PR_1', commit: headSha, event: 'COMMENT', body: '' },
                threads: [
                  { ...place, line: 22, startLine: 21, startSide: 'RIGHT', body: 'Why?' },
                  { path: 'né w.ts', side: 'LEFT', line: 20, body: 'Keep it.' },
                  { ...place, line: 25, body: 'Why?' },
                ],
              },
            ],
          )
        }),
      ),
    )

    it.live('are not mistaken for a reply that came while GitHub’s answer was lost', () =>
      run(
        Effect.gen(function* () {
          const { added } = setUp()
          gh.set({ pullRequests: [rawPullRequest({ reviewThreads: { nodes: [reviewThread()] } })] })
          const exec = yield* Exec
          const reply = { _tag: 'Reply', reviewThread: 'PRRT_1', lastComment: null, body: 'Done.' } as const
          const arrives = (isThere: boolean, wanted: Pick<Review, 'verdict' | 'body' | 'comments'>) =>
            makeGitHub()
              .change(folder, 12, { _tag: 'Review', headSha, ...wanted })
              .pipe(
                Effect.provideService(Exec, {
                  run: (command, args, options) => {
                    const all = exec.run(command, args, options)
                    if (!options.input?.includes('addPullRequestReview(')) return all
                    return (isThere ? Effect.asVoid(all) : Effect.void).pipe(
                      Effect.andThen(makeGitHub().change(folder, 12, reply).pipe(Effect.orDie)),
                      Effect.provideService(Exec, exec),
                      Effect.andThen(Effect.fail(new Rejected({ message: 'gh took too long, and was stopped.' }))),
                    )
                  },
                }),
                Effect.match({ onSuccess: () => true, onFailure: () => false }),
              )
          for (const isThere of [false, true]) {
            assert.strictEqual(yield* arrives(isThere, { verdict: 'approve', body: '', comments: [] }), isThere)
            assert.strictEqual(yield* arrives(isThere, { verdict: 'comment', body: 'Nice.', comments: [] }), isThere)
            assert.strictEqual(yield* arrives(isThere, { verdict: 'comment', body: '', comments: [added] }), isThere)
          }
        }),
      ),
    )

    it.live('are not sent when only one of them could be at another line than you saw', () =>
      run(
        Effect.gen(function* () {
          const { added, removed } = setUp()
          const refused = Effect.fnUntraced(function* (comment: Comments[number]) {
            const { message } = yield* Effect.flip(review([added, comment]))
            assert.include(message, `${comment.path}:${comment.line} isn’t in the pull request’s diff as you saw it`)
          })
          // Of the file as it was when the comment was made, even if the line there says the same.
          yield* refused({ ...added, file: removed.file })
          yield* refused({ ...removed, file: added.file })
          yield* refused({ ...added, file: null })
          yield* refused({ ...added, line: 20 })
          yield* refused({ ...added, removed: true, file: removed.file })
          // Too far from what changed.
          yield* refused({ ...added, line: 1, quote: 'line 1' })
          yield* refused({ ...added, line: 25, quote: 'line 24\nline 25\nline 26' })
          yield* refused({ ...added, path: 'README.md' })
          assert.include((yield* Effect.flip(review([added], { headSha: 'b'.repeat(40) }))).message, 'newer commits')
          assert.deepStrictEqual(gh.changes(), [])
        }),
      ),
    )

    it('are looked for in files that are new, gone, renamed or have odd names', () => {
      const ids = 'index 1111111..2222222 100644'
      const files = readPullRequestDiff(
        [
          ...['diff --git a/new.ts b/new.ts', 'new file mode 100644', ids, '--- /dev/null', '+++ b/new.ts'],
          ...['@@ -0,0 +1 @@', '+one', '\\ No newline at end of file'],
          ...['diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', ids, '--- a/gone.ts', '+++ /dev/null'],
          ...['@@ -1,2 +0,0 @@', '--- a/x', '-two\r'],
          ...['diff --git a/a b/a', 'old mode 100644', 'new mode 100755'],
          ...['diff --git a/old.ts b/b c.ts', 'similarity index 90%', 'rename from old.ts', 'rename to b c.ts', ids],
          ...['--- a/old.ts', '+++ b/b c.ts\t', '@@ -1 +1 @@ const x', '-one', '+two'],
          ...['diff --git "a/n\\303\\251\\"" "b/n\\303\\251\\""', ids, '--- "a/n\\303\\251\\""'],
          ...['+++ "b/n\\303\\251\\""', '@@ -5,2 +5 @@', ' five', '-six', ''],
        ].join('\n'),
      )
      const both = (path: string) => files.get(path)?.map(({ LEFT, RIGHT }) => [LEFT.lines, RIGHT.lines])
      assert.deepStrictEqual([...files.keys()], ['new.ts', 'gone.ts', 'b c.ts', 'né"'])
      assert.deepStrictEqual(both('new.ts'), [[[], ['one']]])
      assert.deepStrictEqual(both('gone.ts'), [[['-- a/x', 'two'], []]])
      assert.deepStrictEqual(both('b c.ts'), [[['one'], ['two']]])
      assert.deepStrictEqual(both('né"'), [[['five', 'six'], ['five']]])
      const [hunk] = files.get('né"') ?? []
      assert.deepStrictEqual([hunk?.LEFT.first, hunk?.LEFT.file, hunk?.RIGHT.file], [5, '1111111', '2222222'])
    })
  })

  it.live('says where to get a pull request, also from a fork', () =>
    run(
      Effect.gen(function* () {
        gh.set({
          pullRequests: [
            rawPullRequest(),
            rawPullRequest({ number: 13, headRepository: { nameWithOwner: 'cat/shop' }, author: null }),
            rawPullRequest({ number: 14, headRepository: null }),
          ],
        })
        const source = (number: number) => makeGitHub().source(folder, number)
        assert.deepStrictEqual(yield* source(12), {
          ...{ number: 12, title: 'Add a basket', url: 'https://github.com/acme/shop/pull/12', author: 'ana' },
          ...{
            base: 'main',
            head: 'basket',
            isFork: false,
            size: { files: 1, lines: 4 },
            here: null,
            remote: 'origin',
          },
        })
        git('checkout', '-qb', 'basket')
        assert.deepStrictEqual([(yield* source(12)).here, (yield* source(13)).here], ['basket', null])
        git('checkout', '-q', '--detach')
        assert.isNull((yield* source(12)).here)
        const [fork, deleted] = [yield* source(13), yield* source(14)]
        assert.deepStrictEqual([fork.isFork, fork.author, deleted.isFork], [true, 'ghost', true])
        assert.include((yield* Effect.flip(source(99))).message, 'no pull request #99')
      }),
    ),
  )

  it.live('has the log of a failed job while the others still run', () =>
    run(
      Effect.gen(function* () {
        const gitHub = makeGitHub()
        gh.set({ failedLog: 'unit\tTest\t2026-12-23T15:29:15.03Z ##[error]Broken', jobLog: 'x' })
        assert.strictEqual(yield* gitHub.failedLog(folder, 1), '##[error]Broken')
        gh.set({ failedLog: null, jobLog: '2026-12-23T15:29:15.03Z ##[error]Also broken' })
        assert.strictEqual(yield* gitHub.failedLog(folder, 1), '##[error]Also broken')
      }),
    ),
  )
})

describe('without GitHub', () => {
  it.live('says what is wrong', () =>
    run(
      Effect.gen(function* () {
        const reason = (cwd: string) =>
          makeGitHub()
            .read(cwd, null)
            .pipe(
              Effect.flip,
              Effect.map((error) => (error._tag === 'GitHubError' ? error.reason : error.message)),
            )
        gh.set({ fail: { code: 4, stderr: 'To get started with GitHub CLI, please run:  gh auth login' } })
        assert.strictEqual(yield* reason(folder), 'signedOut')
        assert.strictEqual(yield* reason(dir), 'noRepo')
        git('remote', 'remove', 'origin')
        assert.strictEqual(yield* reason(folder), 'noRepo')
      }),
    ),
  )

  it.live('knows that a gh that gets no answer can’t reach GitHub', () =>
    Effect.gen(function* () {
      const reasonOf = (script: string, timeout = 30_000) => {
        writeFileSync(join(gh.dir, 'gh'), `#!/bin/sh\n${script}\n`)
        return Effect.map(Effect.flip(tryGh([], { cwd: folder, timeout })), ({ reason }) => reason)
      }
      assert.strictEqual(yield* reasonOf('sleep 30', 1_000), 'offline')
      assert.strictEqual(yield* reasonOf('kill -9 $$'), 'other')
    }).pipe(run),
  )

  it.live('says when gh is missing', () =>
    Effect.gen(function* () {
      const bin = join(dir, 'only-git')
      mkdirSync(bin)
      execFileSync('ln', ['-s', execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(bin, 'git')])
      const error = yield* makeGitHub()
        .read(folder, null)
        .pipe(
          Effect.flip,
          Effect.provide(
            Exec.layer.pipe(Layer.provide(Layer.sync(LoginEnv, () => Effect.succeed({ PATH: bin } as Env)))),
          ),
        )
      assert.strictEqual(error._tag === 'GitHubError' && error.reason, 'noGh')
    }),
  )
})

describe('the inbox', () => {
  it.live('lists each pull request once, and says when GitHub has more', () =>
    run(
      Effect.gen(function* () {
        const summary = (number: number, state: string | null) => ({
          number,
          title: `Number ${number}`,
          isDraft: false,
          author: { login: 'ana' },
          commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] },
        })
        const lists = {
          toReview: [summary(1, 'FAILURE')],
          mine: [summary(2, 'PENDING'), summary(3, null)],
          assigned: [summary(1, 'FAILURE'), summary(4, 'SUCCESS')],
        }
        gh.set({ inbox: lists })
        const inbox = yield* makeGitHub().inbox(folder)
        const short = (list: typeof inbox.mine) => list.map(({ checks, number }) => [number, checks])
        assert.deepStrictEqual(short(inbox.toReview), [[1, 'failing']])
        assert.deepStrictEqual(short(inbox.mine), [
          [2, 'running'],
          [3, null],
        ])
        assert.deepStrictEqual(short(inbox.assigned), [[4, 'passed']])
        assert.isFalse(inbox.isCut)
        gh.set({ inbox: lists, moreInInbox: { mine: 1 } })
        assert.isTrue((yield* makeGitHub().inbox(folder)).isCut)
      }),
    ),
  )
})
