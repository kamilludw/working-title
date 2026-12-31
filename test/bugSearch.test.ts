import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { claimIn, isToShow, maySearch } from '../src/backend/care/bugSearch.ts'
import { editableFolders } from '../src/backend/care/editable.ts'
import { makeCopy } from '../src/backend/care/ownCopy.ts'
import { aloneOptions } from '../src/backend/claude/config.ts'
import { aloneParams } from '../src/backend/codex/config.ts'
import { Exec } from '../src/backend/Exec.ts'
import { findLibraries, linkLibraries } from '../src/backend/examples/oldFiles.ts'
import { saidIn } from '../src/backend/handOver.ts'
import { type Env, FolderEnv, LoginEnv } from '../src/backend/LoginEnv.ts'
import { askToFixBug } from '../src/shared/asks.ts'
import { type Item, ItemId, ThreadId, UNSET } from '../src/shared/domain.ts'
import { keepGoingTitle } from '../src/shared/keepGoing.ts'
import { pretending, pretendingIn } from './agents.ts'
import { setupWith } from './careSetup.ts'

const MINUTE = 60_000

describe('a bug is looked for', () => {
  it('when half an hour is left of a time that the user gave', () => {
    const may = (minutes: number, isGiven = true, hasCheck = true, provider: 'claude' | 'local' = 'claude') =>
      maySearch({ isGiven, until: minutes * MINUTE }, provider, hasCheck, 0)
    assert.deepStrictEqual([may(31), may(30), may(29)], [true, true, false])
    assert.deepStrictEqual([may(31, false), may(31, true, false), may(31, true, true, 'local')], [false, false, false])
  })
  it('which the switch says only for such a time', () => {
    assert.include(keepGoingTitle(0, true, true), 'looks for one bug')
    assert.notInclude(keepGoingTitle(null, true, true), 'looks for one bug')
  })
})

describe('what an agent answers about a bug', () => {
  const claim = { found: true, line: 'It  breaks.', should: 'x {y}', why: 'a.ts:1', test: 'a.test.ts' }
  it('is taken from the end, and only when it is all there', () => {
    assert.deepStrictEqual(claimIn(`I saw {"found": false}.\n\`\`\`json\n${JSON.stringify(claim, null, 2)}\n\`\`\``), {
      line: 'It breaks.',
      should: 'x {y}',
      why: 'a.ts:1',
      test: 'a.test.ts',
    })
    for (const answer of ['', '{"found": false}', JSON.stringify({ ...claim, test: '' }), '{"found": true}'])
      assert.isNull(claimIn(answer))
  })
  it('lets a find through with a plain yes only', () => {
    assert.isTrue(isToShow('Fine.\n{"show": "yes", "why": "x"}'))
    for (const answer of ['', 'yes', '{"show": "no", "why": "yes"}', '{"show": true}']) assert.isFalse(isToShow(answer))
  })
})

describe('an agent that nobody watches', () => {
  it('gets neither the network nor a way around its sandbox, whatever the user’s settings say', () => {
    const { settings, settingSources } = aloneOptions('/repo', '')
    assert.deepStrictEqual(settingSources, [])
    assert.deepInclude(settings.sandbox, { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false })
    assert.deepStrictEqual(settings.sandbox.network, { allowedDomains: [], strictAllowlist: true })
    const { approvalPolicy, config, sandbox } = aloneParams(
      { cwd: '/in/repo', scratch: '/in/tmp', env: { PYTHONPATH: '/in/repo/src' } },
      '',
      ['mail'],
    )
    assert.deepStrictEqual([approvalPolicy, sandbox], ['never', 'workspace-write'])
    // `/tmp` and TMPDIR are open unless it says so.
    assert.deepStrictEqual(config.sandbox_workspace_write, {
      writable_roots: ['/in/tmp'],
      network_access: false,
      exclude_slash_tmp: true,
      exclude_tmpdir_env_var: true,
    })
    assert.deepStrictEqual<unknown>(config.shell_environment_policy.set, {
      PYTHONPATH: '/in/repo/src',
      TMPDIR: '/in/tmp',
      TMPPREFIX: '/in/tmp/zsh',
    })
    assert.deepStrictEqual(config.mcp_servers, { mail: { enabled: false } })
    // The user's connectors and plugins bring servers that no config names.
    assert.deepInclude(config.features, { apps: false, plugins: false })
  })
})

const FOUND =
  'echo \'{"found": true, "line": "The price is wrong.", "should": "fixed (README.md:1)", "why": "price.txt:1", "test": "price.test.cjs"}\''
/** A test that wants this in the file, and what the file gets as the fix. */
const finds = (wants: string, fix: string) => `cat > price.test.cjs <<'END'
const { readFileSync } = require('node:fs')
require('node:test')('has the price', () => require('node:assert').match(readFileSync('price.txt', 'utf8'), /${wants}/))
END
echo ${fix} > price.txt
${FOUND}`
const YES = 'echo \'{"show": "yes", "why": "x"}\''

/** A project where an agent has changed a file, was kept going, and says that nothing is left. */
const prepare = Effect.fnUntraced(function* (
  scripts: { readonly search?: string; readonly judge?: string },
  agents: typeof pretending = pretending,
) {
  const { folder, git, launch } = yield* setupWith(agents)
  const write = (name: string, text: string) => writeFileSync(join(folder, name), text)
  write('.gitignore', 'node_modules\n')
  write('package.json', '{"scripts": {"test": "node --test"}}')
  write('on-search.sh', scripts.search ?? finds('fixed', 'fixed'))
  write('on-judge.sh', scripts.judge ?? YES)
  git('add', '-A')
  git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'Begin')
  const app = yield* launch
  yield* app.care.SetCheckCommand({ projectId: app.projectId, command: 'true' })
  const id = yield* app.newThread
  /** All that is the user's, as git and the folder have it. */
  const own = () => [
    ...[git('status', '--porcelain'), git('branch', '-a'), git('worktree', 'list'), git('stash', 'list')],
    ...[git('remote', '-v'), git('config', '--local', '--list'), readdirSync(folder).join()],
    readFileSync(join(folder, '.git/index')).toString('base64'),
    readFileSync(join(folder, 'price.txt'), 'utf8'),
  ]
  const run = Effect.fnUntraced(function* (minutes: number | null, message = 'todo write price.txt') {
    yield* app.threads.sendTurn(id, message, [])
    yield* app.care.KeepGoing({
      threadId: id,
      going: { until: minutes === null ? null : Date.now() + minutes * MINUTE },
    })
    yield* app.until(app.story(id), (all) => all.some((it) => it.startsWith('Kept going')))
  })
  return { app, folder, git, id, launch, own, run }
})
type App = Effect.Success<ReturnType<typeof prepare>>['app']
const searchesIn = (app: App, id: ThreadId) =>
  Effect.map(app.itemsOf(id), (all) => all.filter(({ content }) => content._tag === 'BugSearch'))
const outcome = (app: App, id: ThreadId, status: Item['status']) =>
  app
    .until(searchesIn(app, id), ([item]) => item !== undefined && item.status === status)
    .pipe(Effect.map(([item]) => (item?.content._tag === 'BugSearch' ? item.content : null)))

const foldersLeft = () => readdirSync('/private/tmp').filter((name) => name.startsWith(`hearthside-${process.pid}-`))

const emptyFolder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'copy-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@e', ...args], { cwd, encoding: 'utf8' }).trim()
const has = (program: string) => spawnSync('/bin/sh', ['-c', `command -v ${program}`]).status === 0
/** A repo of its own with these files. */
const repoWith = (root: string, files: Readonly<Record<string, string>>) => {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  git(root, 'init', '-q')
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'Begin')
}
const commandsWith = (env: Env) => Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(env))))
const ownEnv = process.env as unknown as Env
const commands = commandsWith(ownEnv)

describe('the copy that it is looked for in', () => {
  it.live('has the history, also of a folder in a worktree, but nothing of the project to change', () =>
    Effect.gen(function* () {
      const dir = yield* emptyFolder
      const [main, tree] = [join(dir, 'main'), join(dir, 'tree')]
      mkdirSync(join(main, 'app'), { recursive: true })
      writeFileSync(join(main, 'app/a.txt'), 'a')
      git(main, 'init', '-qb', 'main')
      git(main, 'remote', 'add', 'origin', 'https://github.com/acme/shop.git')
      git(main, 'add', '-A')
      git(main, 'commit', '-qm', 'Begin')
      git(main, 'worktree', 'add', '-qb', 'other', tree)
      const all = () => [git(main, 'worktree', 'list'), git(main, 'branch', '-a'), git(tree, 'status', '--porcelain')]
      const before = all()
      yield* Effect.gen(function* () {
        const { cwd, keep, repo } = yield* makeCopy(join(tree, 'app'), git(tree, 'rev-parse', 'HEAD'))
        assert.strictEqual(cwd, join(repo, 'app/'))
        assert.strictEqual(git(cwd, 'log', '--format=%s'), 'Begin')
        assert.deepStrictEqual([git(cwd, 'remote'), git(cwd, 'for-each-ref')], ['', ''])
        // What an agent makes of the folder's own git, ours doesn't go by.
        writeFileSync(join(cwd, 'b.txt'), 'b')
        rmSync(join(repo, '.git'))
        git(repo, 'init', '-q')
        git(repo, 'config', 'filter.x.clean', `touch ${dir}/ran; cat`)
        writeFileSync(join(repo, '.gitattributes'), '* filter=x')
        assert.match(yield* keep, /^[0-9a-f]{40}$/)
        assert.notInclude(readdirSync(dir), 'ran')
      }).pipe(Effect.scoped)
      assert.deepStrictEqual([all(), foldersLeft()], [before, []])
    }).pipe(Effect.provide(commands)),
  )

  it.live('runs the test of a project whose runner keeps files among the libraries', () =>
    Effect.gen(function* () {
      const root = yield* emptyFolder
      const write = (name: string, text: string) => writeFileSync(join(root, name), text)
      mkdirSync(join(root, 'node_modules/.vite-temp'), { recursive: true })
      mkdirSync(join(root, 'node_modules/.bin'))
      symlinkSync(realpathSync('node_modules/vitest'), join(root, 'node_modules/vitest'))
      symlinkSync('../vitest/vitest.mjs', join(root, 'node_modules/.bin/vitest'))
      write('.gitignore', 'node_modules\n')
      write('package.json', '{"type": "module", "devDependencies": {"vitest": "*"}}')
      write('vitest.config.ts', 'export default {}')
      write('price.txt', 'wrong')
      git(root, 'init', '-q')
      git(root, 'add', '-A')
      git(root, 'commit', '-qm', 'Begin')
      const { keep, prove, repo } = yield* makeCopy(root, git(root, 'rev-parse', 'HEAD'))
      yield* linkLibraries(root, yield* findLibraries(root), repo)
      const base = yield* keep
      writeFileSync(
        join(repo, 'price.test.ts'),
        `import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
it('has the price', () => expect(readFileSync('price.txt', 'utf8')).toBe('fixed'))`,
      )
      writeFileSync(join(repo, 'price.txt'), 'fixed')
      assert.strictEqual((yield* prove(base, 'price.test.ts'))?.length, 2)
      assert.deepStrictEqual(readdirSync(join(root, 'node_modules/.vite-temp')), [])
    }).pipe(Effect.scoped, Effect.provide(commands)),
  )

  it.live('runs a test with what the user’s shell has in the project’s folder, as direnv refuses that in a copy', () =>
    Effect.gen(function* () {
      const root = yield* emptyFolder
      repoWith(root, { 'app/package.json': '{"scripts": {"test": "node --test"}}', 'app/price.txt': 'wrong' })
      const only = (folder: string) =>
        Effect.succeed(folder === join(root, 'app') ? { PATH: `${dirname(process.execPath)}:/usr/bin:/bin` } : {})
      yield* Effect.gen(function* () {
        const { cwd, keep, prove } = yield* makeCopy(join(root, 'app'), git(root, 'rev-parse', 'HEAD'))
        const base = yield* keep
        writeFileSync(
          join(cwd, 'price.test.cjs'),
          `const text = require('node:fs').readFileSync(__dirname + '/price.txt', 'utf8')
require('node:test')('has the price', () => require('node:assert').equal(text, 'fixed'))`,
        )
        writeFileSync(join(cwd, 'price.txt'), 'fixed')
        assert.strictEqual((yield* prove(base, 'price.test.cjs'))?.length, 2)
      }).pipe(
        Effect.scoped,
        Effect.provideService(FolderEnv, only),
        Effect.provide(commandsWith({ ...ownEnv, PATH: '/usr/bin:/bin' })),
      )
    }).pipe(Effect.scoped),
  )

  it.live.skipIf(!has('go'))('runs a new test of Go', () =>
    Effect.gen(function* () {
      const root = yield* emptyFolder
      const price = (sum: string) => `package shop\n\nfunc Price() int { return ${sum} }\n`
      repoWith(root, { 'go.mod': 'module shop\n\ngo 1.21\n', 'price.go': price('1') })
      const { keep, prove, repo } = yield* makeCopy(root, git(root, 'rev-parse', 'HEAD'))
      const base = yield* keep
      writeFileSync(
        join(repo, 'price_test.go'),
        'package shop\n\nimport "testing"\n\nfunc TestPrice(t *testing.T) {\n\tif Price() != 2 {\n\t\tt.Fatal(Price())\n\t}\n}\n',
      )
      writeFileSync(join(repo, 'price.go'), price('2'))
      assert.strictEqual((yield* prove(base, 'price_test.go'))?.length, 2)
    }).pipe(Effect.scoped, Effect.provide(commands)),
  )
})

describe('a virtualenv', () => {
  it.live('tells whose code of the repo it takes, if a copy could take its own instead', () =>
    Effect.gen(function* () {
      const root = yield* emptyFolder
      const packages = join(root, '.venv/lib/python3.14/site-packages')
      for (const folder of [
        'src/shop',
        'libs/cart',
        'py/stock/pages',
        'odd',
        '.venv/lib/python3.14/site-packages/extra',
      ])
        mkdirSync(join(root, folder), { recursive: true })
      writeFileSync(join(root, 'tax.py'), '')
      const write = (name: string, text: string) => writeFileSync(join(packages, name), text)
      const folders = Effect.promise(() => editableFolders(root, join(root, '.venv')))
      write('other.pth', `import os\n# x\nextra\n/usr/lib\n${root}/gone\n`)
      assert.deepStrictEqual(yield* folders, [])
      write('_editable_impl_shop.pth', `${root}/src\n`)
      write('__editable___cart_1_0_finder.py', `MAPPING = {'cart': '${root}/libs/cart', 'tax': '${root}/tax.py'}`)
      assert.sameMembers([...((yield* folders) ?? [])], ['src', 'libs', ''])
      // As setuptools writes it for a package with a folder that has no `__init__.py`.
      write(
        '__editable___stock_1_0_finder.py',
        `MAPPING: dict[str, str] = {'stock': '${root}/py/stock'}
NAMESPACES: dict[str, list[str]] = {'stock.pages': ['${root}/py/stock/pages']}
`,
      )
      assert.sameMembers([...((yield* folders) ?? [])], ['src', 'libs', '', 'py'])
      write('__editable___odd_1_0_finder.py', `MAPPING = {'even': '${root}/odd'}`)
      assert.isNull(yield* folders)
    }).pipe(Effect.scoped),
  )
})

describe('after a run that is done early', () => {
  it.live('tells once of a bug that a test and a second look agree on, and leaves nothing behind', () =>
    Effect.gen(function* () {
      // What it asks for is declined, and it has the libraries and the chat's model.
      const search = `echo ask\ncase "$ASKED" in *'for node:test, that fails'*) ;; *) exit ;; esac\n[ "$MODEL" = opus ] && [ -f node_modules/lib/index.js ] || exit\n${finds('fixed', 'fixed')}`
      const { app, folder, id, launch, own, run } = yield* prepare({ search })
      mkdirSync(join(folder, 'node_modules/lib'), { recursive: true })
      writeFileSync(join(folder, 'node_modules/lib/index.js'), '')
      const { account } = yield* app.threads.findThread(id)
      yield* app.threads.configureThread(id, account, { ...UNSET, model: 'opus' })
      yield* run(31)
      const before = own()
      const content = yield* outcome(app, id, 'completed')
      assert.strictEqual(content?.find?.line, 'The price is wrong.')
      assert.deepStrictEqual(
        content?.find?.changes.map(({ kind, path }) => `${kind} ${path}`),
        ['add price.test.cjs', 'update price.txt'],
      )
      assert.include(content?.find?.changes[1]?.diff, '+fixed')
      if (content?.find) assert.include(askToFixBug(content.find), '+fixed')
      yield* app.settled
      const found = () => app.told().filter((it) => it.includes('The price is wrong.'))
      assert.strictEqual(found().length, 1)
      assert.isNotNull((yield* app.threads.findThread(id)).unread)
      assert.deepStrictEqual(own(), before)
      assert.deepStrictEqual(foldersLeft(), [])
      yield* app.quit

      const next = yield* launch
      yield* next.settled
      assert.strictEqual((yield* outcome(next, id, 'completed'))?.find?.line, 'The price is wrong.')
      assert.deepStrictEqual(next.told(), [])
      yield* next.quit
    }),
  )

  for (const [why, scripts] of [
    ['its test passes without the fix', { search: finds('write', 'write more') }],
    ['its test fails with the fix', { search: finds('fixed', 'other') }],
    ['there is no fix', { search: finds('fixed', 'x').replace('echo x > price.txt\n', '') }],
    ['its test was there before', { search: finds('fixed', 'fixed').replace('"price.test.cjs"', '"package.json"') }],
    ['the second look says no', { judge: 'echo \'{"show": "no", "why": "On purpose."}\'' }],
    ['the second look says nothing', { judge: 'true' }],
    ['the agent has none', { search: 'echo \'{"found": false}\'' }],
  ] as const)
    it.live(`says that nothing is proven when ${why}`, () =>
      Effect.gen(function* () {
        const { app, id, run } = yield* prepare(scripts)
        yield* run(31)
        assert.isNull((yield* outcome(app, id, 'completed'))?.find)
        yield* app.settled
        assert.isFalse(app.told().some((it) => it.includes('bug')))
        yield* app.quit
        assert.deepStrictEqual(foldersLeft(), [])
      }),
    )

  for (const [why, minutes, message] of [
    ['less than half an hour is left', 29, undefined],
    ['the user gave no time', null, undefined],
    ['no file changed', 31, 'todo hello'],
  ] as const)
    it.live(`doesn’t look when ${why}`, () =>
      Effect.gen(function* () {
        const { app, id, run } = yield* prepare({})
        yield* run(minutes, message)
        yield* app.settled
        assert.deepStrictEqual(yield* searchesIn(app, id), [])
        yield* app.quit
      }),
    )

  it.live('doesn’t look when the last of the week is left to the user', () =>
    Effect.gen(function* () {
      let looks = 0
      // Another chat uses it up after the last look before a round.
      const week = {
        get percent() {
          return ++looks > 2 ? 91 : 80
        },
        resetsAt: Date.now() + 50 * 60 * MINUTE,
      }
      const { app, id, run } = yield* prepare({}, pretendingIn(week))
      yield* run(31)
      yield* app.settled
      assert.strictEqual(looks, 3)
      assert.deepStrictEqual(yield* searchesIn(app, id), [])
      yield* app.quit
    }),
  )

  it.live('doesn’t look where no test could be run, such as in Rust', () =>
    Effect.gen(function* () {
      const { app, folder, git, id, run } = yield* prepare({})
      rmSync(join(folder, 'package.json'))
      writeFileSync(join(folder, 'Cargo.toml'), '[package]\nname = "shop"\n')
      git('add', '-A')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'Rust')
      yield* run(31)
      yield* app.settled
      assert.deepStrictEqual(yield* searchesIn(app, id), [])
      yield* app.quit
    }),
  )

  it.live.skipIf(!has('python3'))('tries the copy’s code, not the project’s that its virtualenv was told of', () =>
    Effect.gen(function* () {
      const { app, folder, git, id, run } = yield* prepare({
        search: `cat > test_price.py <<'END'
from shop.price import price
assert price() == 2
END
.venv/bin/pytest test_price.py > /dev/null 2>&1 && exit 1
echo 'def price(): return 2' > src/shop/price.py
.venv/bin/pytest test_price.py > /dev/null || { echo same code; exit 0; }
${FOUND.replace('price.test.cjs', 'test_price.py')}`,
      })
      rmSync(join(folder, 'package.json'))
      mkdirSync(join(folder, 'src/shop'), { recursive: true })
      writeFileSync(join(folder, 'src/shop/price.py'), 'def price(): return 1\n')
      writeFileSync(join(folder, '.gitignore'), '.venv\n')
      writeFileSync(join(folder, 'pyproject.toml'), '[project]\nname = "shop"\n')
      execFileSync('python3', ['-m', 'venv', '--without-pip', join(folder, '.venv')])
      const lib = join(folder, '.venv/lib')
      writeFileSync(join(lib, readdirSync(lib)[0] ?? '', 'site-packages/shop.pth'), `${folder}/src\n`)
      writeFileSync(
        join(folder, '.venv/bin/pytest'),
        `#!${folder}/.venv/bin/python\nimport runpy, sys\nrunpy.run_path(sys.argv[1])\nprint('1 passed in 0.01s')\n`,
        { mode: 0o755 },
      )
      git('add', '-A')
      git('-c', 'user.name=t', '-c', 'user.email=t@e', 'commit', '-qm', 'Python')
      yield* run(31)
      const content = yield* outcome(app, id, 'completed')
      assert.deepStrictEqual(
        content?.find?.changes.map(({ path }) => path),
        ['src/shop/price.py', 'test_price.py'],
      )
      yield* app.quit
    }),
  )

  it.live('stops for good when the user says so, writes there or archives the chat, and at a quit', () =>
    Effect.gen(function* () {
      const { app, id, launch, run } = yield* prepare({ search: 'echo wait' })
      const ends: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        app.care.StopSearch({ threadId: id }),
        app.threads.sendTurn(id, 'say hi', []),
        app.threads.archive(id, true),
      ]
      for (const [at, end] of ends.entries()) {
        yield* run(31, `todo write price.txt ${at}`)
        yield* app.until(searchesIn(app, id), (all) => all.length === at + 1 && all.at(-1)?.status === 'running')
        assert.strictEqual(foldersLeft().length, 1)
        yield* end
        yield* app.until(searchesIn(app, id), (all) => all.at(-1)?.status === 'interrupted')
        yield* app.settled
        assert.deepStrictEqual(foldersLeft(), [])
      }
      yield* app.threads.archive(id, false)
      yield* run(31, 'todo write price.txt again')
      yield* app.until(searchesIn(app, id), (all) => all.at(-1)?.status === 'running')
      yield* app.quit
      assert.deepStrictEqual(foldersLeft(), [])
      const next = yield* launch
      yield* next.settled
      assert.deepStrictEqual(
        (yield* searchesIn(next, id)).map(({ status }) => status),
        ends.map(() => 'interrupted').concat('interrupted'),
      )
      yield* next.quit
    }),
  )

  it.live('leaves no line in the chat that its own is merged into while it looks', () =>
    Effect.gen(function* () {
      const { app, id, run } = yield* prepare({ search: 'echo wait' })
      yield* run(31)
      yield* app.until(searchesIn(app, id), ([search]) => search?.status === 'running')
      const main = yield* app.newThread
      yield* app.threads.mergeFork({ id, upTo: ItemId.make('none'), model: 'opus' }, main, (save) => save)
      yield* outcome(app, id, 'interrupted')
      const merged = yield* app.itemsOf(main)
      assert.include(
        merged.map(({ content }) => content._tag),
        'AgentMessage',
      )
      assert.deepStrictEqual(yield* searchesIn(app, main), [])
      yield* app.quit
    }),
  )

  it('goes along with a merge once it has found one', () => {
    const find = { line: 'x', should: 'x', why: 'x', changes: [] }
    const item: Item = { id: ItemId.make('a'), status: 'completed', content: { _tag: 'BugSearch', find } }
    assert.deepStrictEqual(saidIn(ThreadId.make('fork'), [item]), [{ ...item, id: ItemId.make('fork/a') }])
  })

  it.live('doesn’t take what the setup command changes for the agent’s', () =>
    Effect.gen(function* () {
      const { app, folder, id, run } = yield* prepare({})
      yield* app.store.setSetup(app.projectId, 'echo x > made')
      yield* run(31)
      const content = yield* outcome(app, id, 'completed')
      assert.strictEqual(content?.find?.changes.length, 2)
      assert.notInclude(readdirSync(folder), 'made')
      yield* app.quit
    }),
  )

  it.live('says why it stopped: a limit, or a setup that failed', () =>
    Effect.gen(function* () {
      const { app, folder, id, run } = yield* prepare({ search: 'echo limit' })
      yield* run(31)
      assert.include((yield* outcome(app, id, 'interrupted'))?.why, 'hit your limit')
      yield* app.settled
      yield* app.store.setSetup(app.projectId, 'touch ready; exit 3')
      yield* run(31, 'todo write price.txt again')
      const all = yield* app.until(searchesIn(app, id), (all) => all[1]?.status === 'interrupted')
      assert.include(JSON.stringify(all[1]), 'The setup command failed (3).')
      assert.notInclude(readdirSync(folder), 'ready')
      yield* app.quit
    }),
  )
})
