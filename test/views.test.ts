import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Layer, Stream } from 'effect'
import { Desktop } from '../src/backend/Desktop.ts'
import { Exec } from '../src/backend/Exec.ts'
import { filesHandlers } from '../src/backend/files/files.ts'
import { Watcher } from '../src/backend/files/Watcher.ts'
import { readVersion } from '../src/backend/git/versions.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { Threads } from '../src/backend/Threads.ts'
import { Watch } from '../src/backend/Watch.ts'
import { headingsIn } from '../src/renderer/files/headings.ts'
import { arrange, isNumeric, nextOrder, readTable } from '../src/renderer/files/table.ts'
import { ProjectId } from '../src/shared/domain.ts'
import { Commit } from '../src/shared/rpc/git.ts'

describe('tables', () => {
  it('are read with quotes, empty cells and any line ends', () => {
    assert.deepStrictEqual(readTable('a.csv', 'name,note\r\n"Ann ""A"", B","two\nlines"\r\n,\r\n\r\nBob'), {
      header: ['name', 'note'],
      rows: [['Ann "A", B', 'two\nlines'], ['', ''], ['Bob']],
    })
    assert.deepStrictEqual(readTable('a.tsv', 'a\tb,c\n1\t2\t3\n'), {
      header: ['a', 'b,c', ''],
      rows: [['1', '2', '3']],
    })
    assert.deepStrictEqual(readTable('a.csv', 'a;b\n1,5;2').rows, [['1,5', '2']])
    // A quote that never ends takes the rest.
    assert.deepStrictEqual(readTable('a.csv', 'a,b\n"1,2\n3').rows, [['1,2\n3']])
    assert.deepStrictEqual(readTable('a.csv', ''), { header: [], rows: [] })
  })

  const table = readTable('a.csv', 'city,size\nOslo,"1,200"\nBern,90\nRome,\nAthens,-3.5\n')
  const cities = (...[query, order]: [string, Parameters<typeof arrange>[2]]) =>
    arrange(table, query, order).map(([city]) => city)
  it('are sorted by number or name, with what is empty last', () => {
    assert.deepStrictEqual(cities('', null), ['Oslo', 'Bern', 'Rome', 'Athens'])
    assert.deepStrictEqual(cities('', { column: 1, descending: false }), ['Athens', 'Bern', 'Oslo', 'Rome'])
    assert.deepStrictEqual(cities('', { column: 1, descending: true }), ['Oslo', 'Bern', 'Athens', 'Rome'])
    assert.deepStrictEqual(cities('', { column: 0, descending: false }), ['Athens', 'Bern', 'Oslo', 'Rome'])
    assert.deepStrictEqual(cities(' O', { column: 0, descending: true }), ['Rome', 'Oslo'])
    assert.isTrue(isNumeric(table, 1))
    assert.isFalse(isNumeric(table, 0))
  })
  it('go up, down and back to how they were', () => {
    const up = nextOrder(null, 1)
    const down = nextOrder(up, 1)
    assert.deepStrictEqual([up?.descending, down?.descending, nextOrder(down, 1)], [false, true, null])
    assert.deepStrictEqual(nextOrder(down, 0), { column: 0, descending: false })
  })
  it('of 100,000 lines are quick', () => {
    const text = `a,b,c\n${Array.from({ length: 100_000 }, (_, n) => `${n},"x, ${n}",z`).join('\n')}`
    const start = process.cpuUsage()
    assert.lengthOf(arrange(readTable('a.csv', text), '99', { column: 0, descending: true }), 3_691)
    // Generous, and of its own processor time: other programs run at the same time.
    assert.isBelow(process.cpuUsage(start).user / 1000, 1_500)
  })
})

it('finds the headings of a Markdown file, not what only looks like one', async () => {
  const text = '---\ntitle: x\n---\n# One `two` #\n\n```sh\n# no\n```\n\nThree\n-----\n\n### [Four](a.md)\n'
  assert.deepStrictEqual(await headingsIn(text), [
    { level: 1, line: 4, text: 'One `two`' },
    { level: 2, line: 10, text: 'Three' },
    { level: 3, line: 13, text: '[Four](a.md)' },
  ])
})

const folder = Effect.acquireRelease(
  Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'views-')))),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
)
const Tools = Exec.layer.pipe(Layer.provideMerge(Layer.sync(LoginEnv, () => Effect.succeed(process.env as Env))))

it.live('reads a file as the base branch or a commit has it', () =>
  Effect.gen(function* () {
    const root = yield* folder
    const git = (...args: ReadonlyArray<string>) =>
      execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: 'pipe' }).trim()
    const commit = (path: string, text: string) => {
      writeFileSync(join(root, path), text)
      git('add', '-A')
      git('-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'x')
      return Commit.make(git('rev-parse', 'HEAD'))
    }
    git('init', '-qb', 'main')
    mkdirSync(join(root, 'app'))
    const first = commit('app/old.ts', 'one\n')
    git('checkout', '-qb', 'feature')
    git('mv', 'app/old.ts', 'app/new.ts')
    commit('app/a.ts', 'mine\n')
    git('checkout', '-q', 'main')
    commit('app/a.ts', 'theirs\n')
    git('checkout', '-q', 'feature')

    const app = join(root, 'app')
    // As the branch is now, not as it was when this one started.
    const onBase = (path: string, base: string | null = null) => readVersion(app, { _tag: 'OnBase', path }, base)
    assert.deepStrictEqual(yield* onBase('a.ts'), { name: 'main', text: 'theirs\n' })
    assert.deepStrictEqual(yield* onBase('a.ts', 'feature'), { name: 'feature', text: 'mine\n' })
    assert.deepStrictEqual(yield* onBase('new.ts'), { name: 'main', text: null })
    assert.isTrue(Exit.isFailure(yield* Effect.exit(onBase('../../x'))))
    assert.deepStrictEqual(yield* readVersion(app, { _tag: 'InCommit', commit: first, path: 'app/old.ts' }, null), {
      name: first.slice(0, 7),
      text: 'one\n',
    })
  }).pipe(Effect.scoped, Effect.provide(Tools)),
)

it.live('opens only documents and pages in other apps, wherever a link leads', () =>
  Effect.gen(function* () {
    const root = yield* folder
    const opened: Array<string> = []
    for (const name of ['a.pdf', 'a.html', 'run.command']) writeFileSync(join(root, name), '')
    for (const name of ['link.pdf', 'link.html']) symlinkSync('run.command', join(root, name))
    const place = { projectId: ProjectId.make('p'), threadId: null }
    yield* Effect.gen(function* () {
      const { OpenOutside } = yield* filesHandlers
      const open = (path: string) => Effect.exit(OpenOutside({ place, path }) as Effect.Effect<void, unknown>)
      for (const path of ['a.pdf', 'a.html']) assert.isTrue(Exit.isSuccess(yield* open(path)), path)
      for (const path of ['run.command', 'link.pdf', 'link.html', '../a.pdf', 'gone.pdf'])
        assert.isTrue(Exit.isFailure(yield* open(path)), path)
    }).pipe(
      Effect.provide(Watch.layer),
      Effect.provideService(Watcher, { changes: () => Effect.succeed(Stream.empty) } as unknown as Watcher['Service']),
      Effect.provideService(Threads, { folderOf: () => Effect.succeed(root) } as unknown as Threads['Service']),
      Effect.provideService(Desktop, {
        trash: () => Effect.void,
        reveal: () => Effect.void,
        open: (path) => Effect.sync(() => void opened.push(path)),
      }),
    )
    assert.deepStrictEqual(opened, [join(root, 'a.pdf'), join(root, 'a.html')])
  }).pipe(Effect.scoped, Effect.provide(Tools)),
)
