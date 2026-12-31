import { execFile } from 'node:child_process'
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Layer } from 'effect'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { makePackages } from '../src/backend/worktrees/packages.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { npmCiIn } from '../src/shared/npmCi.ts'
import { npmRegistry } from './npmRegistry.ts'

it('knows a plain npm ci by its options, and what comes after it', () => {
  const known = [
    ['npm ci', '', null],
    ['  npm ci  ', '', null],
    ['npm ci && npm run build', '', 'npm run build'],
    ['npm ci --omit=dev --no-audit && a; b || c', '--omit=dev --no-audit', 'a; b || c'],
    ['npm ci --omit dev -s&& a', '--omit dev -s', 'a'],
  ] as const
  for (const [command, options, rest] of known) assert.deepStrictEqual(npmCiIn(command), { options, rest }, command)
  const others = [
    ...[
      'npm install',
      'npm cit',
      'npm ci || true',
      'npm ci; make',
      'npm ci & make',
      'npm ci > log',
      'npm ci &&',
      'npm ci x',
    ],
    ...[
      'cd web && npm ci',
      'CI=1 npm ci',
      'npm ci --prefix web',
      'npm ci -w a',
      'npm ci --workspace=a',
      'npm ci --omit',
    ],
    ...[
      'npm ci --dry-run',
      'npm ci --audit false',
      'npm ci --omit=$X',
      'npm ci "--omit=dev"',
      'npm ci -g',
      'pnpm install',
    ],
  ]
  for (const command of others) assert.isNull(npmCiIn(command), command)
})

const ID = ProjectId.make('p')
const setup = Effect.gen(function* () {
  const dir = yield* Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'packages-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const { env, fetched, publish } = yield* npmRegistry(dir)
  publish(
    { name: 'left', version: '0.9.0' },
    { name: 'left', version: '1.0.0' },
    { name: 'right', version: '1.0.0', about: { bin: { right: 'index.js' }, dependencies: { left: '^1.0.0' } } },
    {
      name: 'made',
      version: '1.0.0',
      // As Prisma does: it depends on the project.
      about: {
        scripts: { postinstall: 'mkdir -p ../.made && cp ../../schema ../.made/client && cp ../../schema own' },
      },
    },
  )
  const shop = join(dir, 'shop')
  const write = (folder: string, files: Readonly<Record<string, string>>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(folder, path, '..'), { recursive: true })
      writeFileSync(join(folder, path), text)
    }
  }
  // The registry is in this very process, so nothing may wait for npm in a way that stops it.
  const running =
    (tool: string) =>
    (cwd: string, ...args: ReadonlyArray<string>) =>
      Effect.promise(() => promisify(execFile)(tool, args, { cwd, env }))
  const [git, npm] = [running('git'), running('npm')]
  const about = {
    name: 'shop',
    version: '1.0.0',
    workspaces: ['apps/*'],
    dependencies: { left: '^1.0.0', right: '^1.0.0', made: '^1.0.0' },
    scripts: {
      prepare: 'echo prepared >> ran',
      build: 'echo built >> ran; mkdir -p node_modules/.cache; test ! -e broken',
    },
  }
  write(shop, {
    'package.json': JSON.stringify(about),
    'apps/web/package.json': JSON.stringify({ name: 'web', version: '1.0.0', dependencies: { left: '0.9.0' } }),
    schema: 'one',
  })
  yield* npm(shop, 'install', '--package-lock-only')
  /** Every command line that ran in a worktree. */
  const ran: Array<string> = []
  const folders = { count: 0 }
  const tools = Exec.layer.pipe(Layer.provideMerge(Layer.succeed(LoginEnv, Effect.succeed(env as Env))))
  const packages = makePackages(join(dir, 'kept'))
  const add = () => {
    const path = join(dir, `shop-${++folders.count}`)
    // Without what npm ran to make the lock file.
    rmSync(join(shop, 'ran'), { force: true })
    cpSync(shop, path, { recursive: true })
    return path
  }
  /** Sets up a worktree, a new one unless said otherwise, and answers with what npm fetched for it. */
  const make = (command = 'npm ci && npm run build', path = add()) =>
    Effect.gen(function* () {
      fetched.length = 0
      ran.length = 0
      const { run } = yield* Exec
      const { code, stderr } = yield* packages.setUp(command, path, ID, (line) =>
        Effect.suspend(() => {
          if (!line.startsWith('node ')) ran.push(line)
          return run('/bin/zsh', ['-c', line], { cwd: path, env, timeout: 100_000 })
        }),
      )
      return { path, code, stderr, fetched: [...fetched].sort(), ran: [...ran] }
    }).pipe(Effect.provide(tools))
  const lines = (path: string, file: string) => readFileSync(join(path, file), 'utf8')
  return { about, add, dir, git, lines, make, npm, packages, publish, ran, shop, write }
})
const CHECK = 'npm ci  --dry-run --ignore-scripts --no-audit'
const INSTALL = 'npm install  --no-save --package-lock'
const PLAIN = 'npm ci  --ignore-scripts --no-audit'
const NEW = 'npm install  --no-save --package-lock --ignore-scripts --no-audit'

describe('the npm packages of a new worktree', () => {
  it.live('are those of the last one, as they were published, and nothing is fetched', () =>
    Effect.gen(function* () {
      const { add, dir, lines, make, shop, write } = yield* setup
      const first = yield* make()
      assert.deepStrictEqual(first.fetched, ['left-0.9.0', 'left-1.0.0', 'made-1.0.0', 'right-1.0.0'])
      assert.deepStrictEqual(first.ran, [PLAIN, INSTALL, 'npm run build'])
      // By the agent.
      appendFileSync(join(first.path, 'node_modules/left/index.js'), 'edited')
      write(shop, { schema: 'two' })
      const next = add()
      const lock = lines(next, 'package-lock.json')
      const second = yield* make(undefined, next)
      assert.strictEqual(second.code, 0, second.stderr)
      assert.deepStrictEqual(second.ran, [CHECK, INSTALL, 'npm run build'])
      assert.deepStrictEqual(second.fetched, [])
      assert.strictEqual(lines(next, 'ran'), 'prepared\nbuilt\n')
      assert.strictEqual(lines(next, 'node_modules/left/index.js'), '1.0.0')
      assert.strictEqual(lines(next, 'apps/web/node_modules/left/index.js'), '0.9.0')
      assert.strictEqual(lines(next, 'node_modules/web/package.json'), lines(next, 'apps/web/package.json'))
      assert.strictEqual(realpathSync(join(next, 'node_modules/web')), join(next, 'apps/web'))
      assert.isTrue(existsSync(join(next, 'node_modules/.bin/right')))
      // What an install script made of the other project.
      assert.strictEqual(lines(next, 'node_modules/.made/client'), 'two')
      assert.strictEqual(lines(next, 'node_modules/made/own'), 'two')
      assert.strictEqual(lines(next, 'package-lock.json'), lock)
      assert.strictEqual(lines(next, 'package.json'), lines(shop, 'package.json'))
      // Exactly what npm makes by itself.
      const plain = join(dir, 'plain')
      cpSync(first.path, plain, { recursive: true, filter: (from) => !from.endsWith('node_modules') })
      write(plain, { schema: 'two' })
      const byNpm = yield* make('npm ci --no-fund; npm run build', plain)
      assert.deepStrictEqual(byNpm.ran, ['npm ci --no-fund; npm run build'])
      const all = (path: string) => readdirSync(join(path, 'node_modules'), { recursive: true }).map(String).sort()
      assert.deepStrictEqual(all(next), all(plain))
      assert.deepStrictEqual(all(first.path), all(plain))
    }).pipe(Effect.scoped),
  )

  it.live('are only fetched where the lock file differs, and those are kept from then on', () =>
    Effect.gen(function* () {
      const { lines, make, npm, publish, shop } = yield* setup
      yield* make()
      publish({ name: 'left', version: '1.1.0' })
      yield* npm(shop, 'update', 'left', '--package-lock-only')
      const second = yield* make()
      assert.deepStrictEqual(second.fetched, ['left-1.1.0'])
      assert.deepStrictEqual(second.ran, [CHECK, NEW, INSTALL, 'npm run build'])
      assert.strictEqual(lines(second.path, 'node_modules/left/index.js'), '1.1.0')
      const third = yield* make()
      assert.deepStrictEqual([third.ran, third.fetched], [[CHECK, INSTALL, 'npm run build'], []])
      assert.strictEqual(lines(third.path, 'node_modules/left/index.js'), '1.1.0')
    }).pipe(Effect.scoped),
  )

  it.live('come by the command as it was written when anything is in doubt', () =>
    Effect.gen(function* () {
      const { about, dir, make, shop, write } = yield* setup
      const [plain, anew] = [['npm ci && npm run build'], [PLAIN, INSTALL, 'npm run build']]
      yield* make()
      // Another way to install them.
      assert.deepStrictEqual((yield* make('npm ci --omit=dev')).ran[0], PLAIN.replace('  ', ' --omit=dev '))
      assert.deepStrictEqual((yield* make()).ran, anew)
      assert.deepStrictEqual((yield* make()).ran, [CHECK, INSTALL, 'npm run build'])

      // Something is there already.
      const given = join(dir, 'given')
      cpSync(shop, given, { recursive: true })
      write(given, { 'apps/web/node_modules/mine/package.json': '{}' })
      assert.deepStrictEqual((yield* make(undefined, given)).ran, plain)

      // The lock file doesn't fit, which npm ci refuses.
      const unfit = join(dir, 'unfit')
      cpSync(shop, unfit, { recursive: true })
      const text = JSON.stringify({ ...about, dependencies: { ...about.dependencies, left: '0.9.0' } })
      write(unfit, { 'package.json': text })
      const refused = yield* make(undefined, unfit)
      assert.deepStrictEqual(refused.ran, [CHECK, ...plain])
      assert.include(refused.stderr, 'in sync')
      assert.notStrictEqual(refused.code, 0)

      // The kept ones are broken.
      const kept = join(dir, 'kept', ID, 'kept')
      rmSync(join(kept, '1'), { recursive: true })
      const other = yield* make()
      assert.deepStrictEqual([other.code, other.ran], [0, [CHECK, ...anew]])
      assert.deepStrictEqual((yield* make()).ran, [CHECK, INSTALL, 'npm run build'])
    }).pipe(Effect.scoped),
  )

  it.live('are installed again only when npm itself failed', () =>
    Effect.gen(function* () {
      const { dir, make, shop, write } = yield* setup
      yield* make()
      write(shop, { broken: '' })
      const failed = yield* make()
      assert.deepStrictEqual(failed.ran, [CHECK, INSTALL, 'npm run build'])
      assert.notStrictEqual(failed.code, 0)
      rmSync(join(shop, 'broken'))
      // Only once, and only where the packages were cloned.
      write(shop, { 'tell.sh': '[ "$npm_command" = ci ]\n' })
      const about = JSON.parse(readFileSync(join(shop, 'package.json'), 'utf8'))
      write(shop, {
        'package.json': JSON.stringify({ ...about, scripts: { ...about.scripts, prepare: 'sh tell.sh' } }),
      })
      const again = yield* make()
      assert.deepStrictEqual([again.code, again.ran], [0, [CHECK, INSTALL, 'npm ci && npm run build']])
      assert.isFalse(existsSync(join(dir, 'kept', ID)))
    }).pipe(Effect.scoped),
  )

  it.live('are kept as they were before the project changed them', () =>
    Effect.gen(function* () {
      const { dir, lines, make, shop, write } = yield* setup
      // The last one keeps the older date of what it copies.
      const command = [
        'npm ci && echo patched >> node_modules/left/index.js && rm node_modules/right/package.json',
        'touch -t 202001010101 own && cp -p own apps/web/node_modules/left/index.js',
      ].join(' && ')
      write(shop, { own: 'mine' })
      // They are kept by then: a Stop after the last command would lose a setup that is done.
      const early = yield* make(`${command} && test -e '${join(dir, 'kept', ID, 'kept/about.json')}'`)
      assert.strictEqual(early.code, 0, early.stderr)
      const second = yield* make(command)
      assert.deepStrictEqual(second.ran.slice(0, 2), [CHECK, INSTALL])
      assert.strictEqual(second.code, 0, second.stderr)
      assert.strictEqual(lines(second.path, 'node_modules/left/index.js'), '1.0.0patched\n')
      assert.strictEqual((yield* make('npm ci && true')).ran[2], 'true')
      const plain = yield* make('npm ci && true')
      assert.strictEqual(lines(plain.path, 'node_modules/left/index.js'), '1.0.0')
      assert.strictEqual(lines(plain.path, 'apps/web/node_modules/left/index.js'), '0.9.0')
      // Still in npm's own cache.
      assert.deepStrictEqual(second.fetched, [])
    }).pipe(Effect.scoped),
  )

  it.live('are kept as they were published when a script of a workspace or of another package changes them', () =>
    Effect.gen(function* () {
      const { about, dir, git, lines, make, npm, publish, shop, write } = yield* setup
      const script = 'echo changed >> ../left/index.js'
      publish({ name: 'meddler', version: '1.0.0', about: { scripts: { postinstall: script } } })
      // npm builds it itself, as it is no package yet.
      const own = join(dir, 'own')
      const build = 'echo one > built.js'
      write(own, { 'package.json': JSON.stringify({ name: 'own', version: '1.0.0', scripts: { prepare: build } }) })
      yield* git(own, 'init', '-q')
      yield* git(own, 'add', '.')
      yield* git(own, '-c', 'user.name=a', '-c', 'user.email=a@b.c', 'commit', '-qm', 'a')
      const web = { name: 'web', version: '1.0.0', dependencies: { left: '0.9.0' } }
      const scripts = {
        prepare: 'echo prepared > made',
        postinstall: 'echo patched >> ../../node_modules/right/index.js',
      }
      write(shop, {
        'package.json': JSON.stringify({
          ...about,
          dependencies: { ...about.dependencies, meddler: '1.0.0', own: `git+file://${own}` },
        }),
        'apps/web/package.json': JSON.stringify({ ...web, scripts }),
      })
      yield* npm(shop, 'install', '--package-lock-only', '--ignore-scripts')
      for (const _ of ['first', 'second']) {
        const { code, path, stderr } = yield* make()
        assert.strictEqual(code, 0, stderr)
        assert.strictEqual(lines(path, 'node_modules/left/index.js'), '1.0.0changed\n')
        assert.strictEqual(lines(path, 'node_modules/right/index.js'), '1.0.0patched\n')
        assert.strictEqual(lines(path, 'apps/web/made'), 'prepared\n')
        assert.strictEqual(lines(path, 'node_modules/own/built.js'), 'one\n')
      }
      write(shop, { 'package.json': JSON.stringify(about), 'apps/web/package.json': JSON.stringify(web) })
      yield* npm(shop, 'install', '--package-lock-only', '--ignore-scripts')
      const { path } = yield* make()
      assert.strictEqual(lines(path, 'node_modules/left/index.js'), '1.0.0')
      assert.strictEqual(lines(path, 'node_modules/right/index.js'), '1.0.0')
    }).pipe(Effect.scoped),
  )

  it.live('come with the same rules for install scripts and new releases as npm ci has', () =>
    Effect.gen(function* () {
      const { make, shop, write } = yield* setup
      yield* make()
      write(shop, { '.npmrc': 'min-release-age=7\n' })
      const young = yield* make()
      assert.deepStrictEqual([young.code, young.ran], [0, [CHECK, INSTALL, 'npm run build']])
      write(shop, { '.npmrc': 'ignore-scripts=true\n' })
      const silent = yield* make('npm ci && true')
      assert.deepStrictEqual([silent.code, silent.ran], [0, [CHECK, INSTALL, 'true']])
      assert.isFalse(existsSync(join(silent.path, 'ran')))
      assert.isFalse(existsSync(join(silent.path, 'node_modules/.made')))
      assert.isFalse(existsSync(join(silent.path, 'node_modules/made/own')))
      write(shop, { '.npmrc': 'strict-allow-scripts=true\n' })
      const strict = yield* make()
      const ownWords = yield* make('npm ci ; exit $?')
      assert.strictEqual(strict.code, ownWords.code)
      assert.strictEqual(strict.stderr.includes('strict'), ownWords.stderr.includes('strict'))
    }).pipe(Effect.scoped),
  )

  it.live('are installed as ever where they can’t be kept', () =>
    Effect.gen(function* () {
      const { dir, make, write } = yield* setup
      write(dir, { kept: 'a file' })
      for (const _ of ['first', 'second']) {
        const { code, ran } = yield* make()
        assert.deepStrictEqual([code, ran], [0, ['npm ci && npm run build']])
      }
    }).pipe(Effect.scoped),
  )

  it.live('serve two worktrees at once, and nothing half is left by a stop, a quit or a deleted project', () =>
    Effect.gen(function* () {
      const { add, dir, lines, make, packages, ran } = yield* setup
      const kept = join(dir, 'kept')
      for (const _ of ['before anything is kept', 'after']) {
        const both = yield* Effect.all([make(undefined, add()), make(undefined, add())], { concurrency: 2 })
        for (const { code, path } of both) {
          assert.strictEqual(code, 0)
          assert.strictEqual(lines(path, 'node_modules/left/index.js'), '1.0.0')
        }
      }
      // Stopped while npm works.
      const stopped = yield* Effect.forkChild(make(undefined, add()))
      yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => ran.includes(INSTALL) }))
      yield* Fiber.interrupt(stopped)
      assert.deepStrictEqual(ran.slice(-2), [CHECK, INSTALL])
      assert.deepStrictEqual((yield* make()).fetched, [])

      mkdirSync(join(kept, ID, 'next/0'), { recursive: true })
      yield* packages.keepOnly([ID])
      assert.deepStrictEqual(readdirSync(join(kept, ID)), ['kept'])
      yield* packages.keepOnly([])
      assert.deepStrictEqual(readdirSync(kept), [])
    }).pipe(Effect.scoped),
  )
})
