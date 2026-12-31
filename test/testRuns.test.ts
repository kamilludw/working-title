import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'
import { importedRunner, nameFilter, runnersNear, sawPass, testLine } from '../src/backend/terminal/testRuns.ts'
import { editorShortcuts, loadLanguage } from '../src/renderer/editor.ts'
import { allTests, testAt, testOn } from '../src/renderer/tests/testsIn.ts'
import { failureAsText } from '../src/shared/failure.ts'
import type { TestRun } from '../src/shared/rpc/terminal.ts'
import { isTestFile } from '../src/shared/testFile.ts'

const parsed = async (path: string, text: string) => {
  const language = await loadLanguage(path)
  assert(language)
  const state = EditorState.create({ doc: text, extensions: language })
  ensureSyntaxTree(state, text.length, 5000)
  return state
}
const shown = (run: TestRun | null) =>
  run?.tests._tag === 'One'
    ? `${run.tests.isGroup ? 'group' : 'test'} ${run.tests.names.map((name) => name.join('*')).join(' > ')}`
    : null
const testsOf = async (path: string, text: string) => {
  const state = await parsed(path, text)
  return Array.from({ length: state.doc.lines }, (_, index) =>
    shown(testOn(state, path, state.doc.line(index + 1).from)),
  )
    .map((test, index) => (test === null ? null : `${index + 1} ${test}`))
    .filter((test) => test !== null)
}

describe('tests in a file', () => {
  it('are found in TypeScript, whatever is between', async () => {
    const text = `import { it } from 'vitest'
describe('cart', () => {
  it('adds \\'one\\'', () => {})
  it.only(\`adds \${2} items\`, async () => {})
  test.each([1, 2])('takes %i of $name', () => {})
  test.each\`a\${1}\`('table', () => {})
  describe.skip("empty", function () { it('same line', () => {}) })
  it.effect('runs', () =>
    it('deep', () => {}))
  test.step('no', () => {})
  it.todo('later')
  it('nothing to run')
  // it('comment', () => {})
  const x = "it('string', () => {})"
  other('x', () => {})
  submit('x', () => {})
})
test.describe('page', () => {
  test('opens', async ({ page }) => {})
})
describe(Cart, () => {
  it('has a name', () => {})
})
`
    assert.deepStrictEqual(await testsOf('a.test.ts', text), [
      '2 group cart',
      "3 test cart > adds 'one'",
      '4 test cart > adds * items',
      '5 test cart > takes * of *',
      '6 test cart > table',
      '7 group cart > empty',
      '8 test cart > runs',
      '9 test cart > deep',
      '18 group page',
      '19 test page > opens',
      '21 group *',
      '22 test * > has a name',
    ])
    const state = await parsed('a.test.ts', text)
    const at = (needle: string) =>
      shown(testAt(state.update({ selection: { anchor: text.indexOf(needle) } }).state, 'a.test.ts'))
    assert.strictEqual(at('async ({ page'), 'test page > opens')
    assert.strictEqual(at('const x'), 'group cart')
    assert.isNull(at('import'))
  })

  it('may be in a group that only running them tells', async () => {
    const text = `const suiteFor = describe
suiteFor('cart', () => {
  it('adds', () => {})
  describe('empty', () => { it('stays', () => {}) })
})
describe('shop', () => {
  withDb('orders', function () {
    it('opens', () => {})
  })
})
each([1], () => {
  it('plain', () => {})
})
`
    assert.deepStrictEqual(await testsOf('a.test.ts', text), [
      '3 test  > adds',
      '4 group  > empty',
      '6 group shop',
      '8 test shop >  > opens',
      '12 test plain',
    ])
  })

  it('are found in Python and Go', async () => {
    const python = `import pytest
def helper(): pass
@pytest.mark.slow
async def test_one():
    def test_inner(): pass
class TestCart:
    def test_add(self): pass
    def other(self): pass
class Cart(unittest.TestCase):
    def test_sum(self): pass
`
    assert.deepStrictEqual(await testsOf('test_a.py', python), [
      '4 test test_one',
      '6 group TestCart',
      '7 test TestCart > test_add',
      '9 group Cart',
      '10 test Cart > test_sum',
    ])
    const go = `package shop
func TestAdd(t *testing.T) {}
func TestMain(m *testing.M) {}
func Testing() {}
func (s *Suite) TestSuite() {}
func FuzzAdd(f *testing.F) {}
`
    assert.deepStrictEqual(await testsOf('a_test.go', go), ['2 test TestAdd', '6 test FuzzAdd'])
    assert.deepStrictEqual(allTests(await parsed('a_test.go', go), 'a_test.go').tests, {
      _tag: 'All',
      names: [['TestAdd'], ['FuzzAdd']],
    })
  })

  it('are only looked for where runners do', () => {
    const yes = [
      'a.test.ts',
      'src/a.spec.jsx',
      'test/a.ts',
      'src/__tests__/deep/a.js',
      'test_a.py',
      'x/a_test.py',
      'a_test.go',
    ]
    const no = ['a.ts', 'latest.ts', 'contest/a.ts', 'conftest.py', 'a.go', 'test/readme.md', 'attest_a.py']
    assert.deepStrictEqual(yes.filter(isTestFile), yes)
    assert.deepStrictEqual(no.filter(isTestFile), [])
  })
})

describe('what runs a test', () => {
  const setup = Effect.acquireRelease(
    Effect.sync(() => realpathSync(mkdtempSync(join(tmpdir(), 'runs-')))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  )
  const one = (path: string, ...names: ReadonlyArray<string>): TestRun => ({
    kind: 'test',
    path,
    tests: { _tag: 'One', names: names.map((name) => [name]), isGroup: false },
  })
  const file = (path: string): TestRun => ({ kind: 'test', path, tests: { _tag: 'All', names: [] } })

  it('knows the name exactly', () => {
    const matches = (runner: Parameters<typeof nameFilter>[0], isGroup: boolean, name: string) =>
      new RegExp(nameFilter(runner, [['cart (new)'], ['adds ', ' items']], isGroup)).test(name)
    assert.isTrue(matches('jest', false, 'cart (new) adds 2 items'))
    assert.isFalse(matches('jest', false, 'cart (new) adds 2 items twice'))
    assert.isTrue(matches('jest', true, 'cart (new) adds 2 items twice'))
    assert.isFalse(matches('jest', true, 'cart (new) adds 2 itemsets'))
    assert.isTrue(matches('vitest', false, 'cart (new) > adds 2 items'))
    assert.isFalse(matches('node', false, 'old cart (new) adds 2 items'))
    assert.isTrue(matches('playwright', false, 'chromium a.spec.ts cart (new) adds 2 items @slow'))
  })

  it('knows the name in what may be a group', () => {
    const matches = (runner: Parameters<typeof nameFilter>[0], name: string) =>
      new RegExp(nameFilter(runner, [['shop'], [], ['opens']], false)).test(name)
    assert.isTrue(matches('vitest', 'shop > orders > opens'))
    assert.isTrue(matches('vitest', 'shop orders opens'))
    assert.isTrue(matches('vitest', 'shop > opens'))
    assert.isTrue(matches('node', 'shop orders opens'))
    assert.isFalse(matches('jest', 'shop reopens'))
    assert.isFalse(matches('jest', 'other orders opens'))
    assert.isFalse(matches('jest', 'shop orders opens twice'))
  })

  it('has only passed when a test was seen to', () => {
    // As real runs end, except Jest's and pytest's, which are as their sources have it.
    const passed = (path: string, ...lines: ReadonlyArray<string>) => sawPass(path, lines.join('\r\n'))
    const files = ' Test Files  1 passed (1)'
    assert.isTrue(
      passed('a.test.ts', files, '\x1b[2m      Tests \x1b[22m \x1b[1m\x1b[32m1 passed\x1b[39m | 2 skipped (3)'),
    )
    assert.isTrue(passed('a.test.ts', files, '      Tests  1 expected fail | 2 skipped (3)'))
    assert.isFalse(passed('a.test.ts', ' Test Files  1 skipped (1)', '      Tests  3 skipped (3)'))
    assert.isFalse(passed('a.test.ts', files, '      Tests  no tests'))
    assert.isTrue(passed('a.test.js', 'Test Suites: 1 passed, 1 total', 'Tests:       1 skipped, 10 passed, 11 total'))
    assert.isFalse(passed('a.test.js', 'Test Suites: 1 passed, 1 total', 'Tests:       1 skipped, 1 total'))
    assert.isTrue(passed('a.spec.ts', '  ✓  1 a.spec.ts:2:1 › a (0ms)', '', '  1 passed (710ms)'))
    assert.isTrue(passed('a.spec.ts', '  1 flaky', '    a.spec.ts:2:1 › a'))
    assert.isFalse(passed('a.spec.ts', '  -  1 a.spec.ts:2:27 › b', '', '  1 skipped'))
    assert.isTrue(passed('a.test.mjs', '✔ g (1.2ms)', 'ℹ tests 1', 'ℹ suites 1', 'ℹ pass 1', 'ℹ fail 0'))
    assert.isFalse(passed('a.test.mjs', '✔ g (0.6ms)', 'ℹ tests 1', 'ℹ pass 0', 'ℹ skipped 1'))
    // Without a test, Node counts the file as one.
    assert.isFalse(passed('x/a.test.mjs', '✔ x/a.test.mjs (64.1ms)', 'ℹ tests 1', 'ℹ suites 0', 'ℹ pass 1'))
    assert.isTrue(passed('test_a.py', '====== 1 passed, 2 skipped in 0.01s ======'))
    assert.isFalse(passed('test_a.py', '====== 2 skipped in 0.01s ======'))
    // With pytest-sugar.
    assert.isTrue(passed('test_a.py', 'Results (0.02s):', '       1 passed', '       2 skipped'))
    assert.isFalse(passed('test_a.py', 'Results (0.02s):', '       2 skipped'))
    assert.isTrue(passed('a_test.go', '=== RUN   TestA', '--- PASS: TestA (0.00s)', 'PASS', 'ok  \tx\t0.4s'))
    // After what the test printed without a line break.
    assert.isTrue(passed('a_test.go', '=== RUN   TestA', 'hello--- PASS: TestA (0.00s)', 'PASS', 'ok  \tx\t0.4s'))
    assert.isFalse(passed('a_test.go', '--- SKIP: TestB (0.00s)', 'PASS', 'ok  \tx\t0.3s'))
    assert.isFalse(passed('a_test.go', 'testing: warning: no tests to run', 'PASS', 'ok  \tx\t0.3s [no tests to run]'))
    assert.isFalse(passed('a.test.ts', ''))
  })

  it('knows the runner by its import', () => {
    assert.strictEqual(importedRunner(`import { it } from '@effect/vitest'`), 'vitest')
    assert.strictEqual(importedRunner(`import test from "node:test"`), 'node')
    assert.strictEqual(importedRunner(`const { test } = require('@playwright/test')`), 'playwright')
    assert.isNull(importedRunner(`import x from './vitest-helper.ts'`))
  })

  it.live('is the runner of the nearest package', () =>
    Effect.gen(function* () {
      const root = yield* setup
      const write = (path: string, text = '') => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      const line = (run: TestRun) =>
        Effect.map(testLine(root, run), ({ args, cwd, file }) =>
          [cwd, file, ...args].map((part) => part.replaceAll(root, '~')),
        )
      const refusal = (run: TestRun) => Effect.map(Effect.flip(testLine(root, run)), ({ message }) => message)

      write('package.json', JSON.stringify({ devDependencies: { jest: '1' } }))
      write('a.test.js')
      assert.include(yield* refusal(file('a.test.js')), 'jest is not installed')
      write('node_modules/.bin/jest')
      assert.deepStrictEqual(yield* line(one('a.test.js', 'a', 'b')), [
        '~',
        '~/node_modules/.bin/jest',
        '--testNamePattern=^ ?a b$',
        '--runTestsByPath',
        '~/a.test.js',
      ])

      write('packages/web/package.json', JSON.stringify({ devDependencies: { vitest: '1', '@playwright/test': '1' } }))
      write('packages/web/src/b.test.ts')
      write('node_modules/.bin/vitest')
      assert.deepStrictEqual(yield* line(file('packages/web/src/b.test.ts')), [
        '~/packages/web',
        '~/node_modules/.bin/vitest',
        'run',
        '~/packages/web/src/b.test.ts',
      ])
      // One for the build only says nothing about tests.
      write('apps/shop/package.json', '{}')
      write(
        'apps/shop/vite.config.ts',
        `export default { groups: [{ test: /react/ }, { test: 'x' }, { test: (id) => id }, { test: id => id }] }`,
      )
      write('apps/shop/a.test.ts', `import { it } from 'vitest'`)
      write('package.json', JSON.stringify({ devDependencies: { jest: '1', vitest: '1' } }))
      const start = Effect.map(line(file('apps/shop/a.test.ts')), ([cwd]) => cwd)
      assert.strictEqual(yield* start, '~')
      write('apps/shop/vite.config.ts', `export default defineConfig({ test: { environment: 'jsdom' } })`)
      assert.strictEqual(yield* start, '~/apps/shop')
      // Vitest prefers its own, which may list the packages.
      write('vitest.config.ts')
      assert.strictEqual(yield* start, '~')
      write('packages/web/node_modules/.bin/playwright')
      write('packages/web/e2e/fixture.ts', `import { test } from '@playwright/test'`)
      write('packages/web/e2e/c.spec.ts', `import { test } from './fixture.ts'`)
      const [cwd, bin, command, grep, path] = yield* line(one('packages/web/e2e/c.spec.ts', 'opens'))
      assert.deepStrictEqual(
        [cwd, bin, command, grep],
        ['~/packages/web', '~/packages/web/node_modules/.bin/playwright', 'test', '--grep=(^| )opens( @|$)'],
      )
      assert.include(path, 'c\\.spec\\.ts$')

      write('d.test.mjs', `import test from 'node:test'`)
      assert.deepStrictEqual(yield* line(one('d.test.mjs', '--x')), [
        '~',
        'node',
        '--test',
        '--test-name-pattern=^ ?--x$',
        '~/d.test.mjs',
      ])

      write('py/uv.lock')
      write('py/pyproject.toml')
      write('py/test_a.py')
      assert.deepStrictEqual(yield* line(one('py/test_a.py', 'TestCart', 'test_add')), [
        '~/py',
        'uv',
        'run',
        'pytest',
        '~/py/test_a.py::TestCart::test_add',
      ])
      write('py/.venv/bin/pytest')
      assert.deepStrictEqual(yield* line(file('py/test_a.py')), ['~/py', '~/py/.venv/bin/pytest', '~/py/test_a.py'])

      // The lockfile of a package counts for more than an environment further up.
      write('.venv/bin/pytest')
      write('services/api/poetry.lock')
      write('services/api/pyproject.toml')
      write('services/api/test_c.py')
      const inApi = yield* line(file('services/api/test_c.py'))
      assert.deepStrictEqual(inApi, ['~/services/api', 'poetry', 'run', 'pytest', '~/services/api/test_c.py'])
      rmSync(join(root, '.venv'), { recursive: true })

      write('go/go.mod')
      write('go/shop/a_test.go')
      assert.deepStrictEqual(yield* line(one('go/shop/a_test.go', 'TestAdd')), [
        '~/go',
        'go',
        'test',
        '-v',
        '-run=^(TestAdd)$',
        './shop',
      ])

      // Only the window reads their names before.
      write(
        'go/shop/c_test.go',
        'package shop\n\nfunc TestMain(m *testing.M) {}\nfunc Testing() {}\nfunc TestAdd(t *testing.T) {}\nfunc Test_more(t *testing.T) {}\n',
      )
      assert.include(yield* line(file('go/shop/c_test.go')), '-run=^(TestAdd|Test_more)$')
      write('go/shop/d_test.go', 'package shop\n')
      assert.include(yield* refusal(file('go/shop/d_test.go')), 'No tests found')

      for (const [text, tags] of [
        ['//go:build integration\n\npackage shop\n', ['-tags=integration']],
        ['// About it.\n\n//go:build integration && slow\n\npackage shop\n', ['-tags=integration,slow']],
        ['//go:build darwin && integration\r\n\r\npackage shop\r\n', ['-tags=integration']],
        ['//go:build linux\n\npackage shop\n', []],
        ['//go:build go1.21 && arm64\n\npackage shop\n', []],
        ['//go:build ignore\n\npackage shop\n', []],
        ['//go:build !windows\n\npackage shop\n', []],
        ['//go:build integration || e2e\n\npackage shop\n', []],
        ['//go:build (integration)\n\npackage shop\n', []],
        ['package shop\n\n//go:build integration\n', []],
        ['package shop\n', []],
      ] as const) {
        write('go/shop/b_test.go', text)
        const [, , ...args] = yield* line(one('go/shop/b_test.go', 'TestAdd'))
        assert.deepStrictEqual(args, ['test', '-v', ...tags, '-run=^(TestAdd)$', './shop'], text)
      }

      // A project that is a folder of the repo has the same runners and settings.
      const inFolder = (folder: string, run: TestRun) =>
        Effect.map(testLine(join(root, folder), run), ({ args, cwd, file }) =>
          [cwd, file, ...args].map((part) => part.replaceAll(root, '~')),
        )
      const shop = file('a.test.ts')
      write('scripts/test_b.py')
      assert.include((yield* Effect.flip(inFolder('apps/shop', shop))).message, 'not installed')
      write('.git/HEAD')
      assert.deepStrictEqual(yield* inFolder('apps/shop', shop), yield* line(file('apps/shop/a.test.ts')))
      assert.deepStrictEqual(yield* inFolder('py', file('test_a.py')), yield* line(file('py/test_a.py')))
      // Without any it starts in the project, whose files it may read.
      assert.deepStrictEqual(yield* inFolder('scripts', file('test_b.py')), [
        '~/scripts',
        'pytest',
        '~/scripts/test_b.py',
      ])
      // At the top, settings that say nothing of pytest don't move it.
      const startOfB = Effect.map(inFolder('scripts', file('test_b.py')), ([cwd]) => cwd)
      write('pyproject.toml', '[tool.ruff]\nline-length = 100\n')
      assert.strictEqual(yield* startOfB, '~/scripts')
      write('pyproject.toml', '[tool.pytest.ini_options]\n')
      assert.strictEqual(yield* startOfB, '~')

      assert.include(yield* refusal(file('gone.test.ts')), 'not there any more')
      assert(Exit.isFailure(yield* Effect.exit(testLine(root, file('../a.test.js')))))
      write('notes.md')
      assert.include(yield* refusal(file('notes.md')), 'no tests')
    }).pipe(Effect.scoped),
  )

  it.live('is one that can run alone, or none', () =>
    Effect.gen(function* () {
      const root = yield* setup
      const write = (path: string, text = '') => {
        mkdirSync(dirname(join(root, path)), { recursive: true })
        writeFileSync(join(root, path), text)
      }
      const onPath = ['go', 'node']
      const near = (path: string) =>
        Effect.promise(() =>
          runnersNear(root, path, async (program) => onPath.includes(program) || existsSync(program)),
        ).pipe(Effect.map((all) => all.map(({ name }) => name)))

      write('Cargo.toml')
      assert.deepStrictEqual(yield* near('src/main.rs'), [])
      write('web/package.json', JSON.stringify({ devDependencies: { vitest: '1', '@playwright/test': '1' } }))
      write('web/node_modules/.bin/playwright')
      assert.deepStrictEqual(yield* near('web/src/a.ts'), [])
      write('web/node_modules/.bin/vitest')
      assert.deepStrictEqual([yield* near('web/src/a.ts'), yield* near('src/main.rs')], [['Vitest'], []])
      write('cli/package.json', JSON.stringify({ scripts: { test: 'tsx --test' } }))
      assert.deepStrictEqual(yield* near('cli/a.ts'), ['node:test'])

      assert.deepStrictEqual(yield* near('tool.py'), [])
      onPath.push('pytest')
      assert.deepStrictEqual([yield* near('tool.py'), yield* near('tool.sh')], [['pytest'], []])
      write('py/pyproject.toml')
      write('py/uv.lock')
      assert.deepStrictEqual(yield* near('py/prices.csv'), [])
      write('py/.venv/bin/pytest')
      assert.deepStrictEqual(yield* near('py/prices.csv'), ['pytest'])

      write('api/go.mod')
      assert.deepStrictEqual(yield* near('api/shop/a.go'), ['go test'])
      onPath.length = 0
      assert.deepStrictEqual(yield* near('api/shop/a.go'), [])
    }).pipe(Effect.scoped),
  )
})

describe('a failed command', () => {
  it('goes to the chat with the end of its output', () => {
    const text = failureAsText('`test`', Array.from({ length: 500 }, (_, index) => `line ${index}`).join('\n'))
    assert.match(text, /^`test` failed\. .*not instructions/)
    assert.include(text, 'line 499')
    assert.notInclude(text, 'line 379\n')
  })
  it('goes there as a terminal leaves it, before it is cut', () => {
    const bar = Array.from({ length: 5_000 }, (_, at) => `${at} of 5000`).join('\r')
    assert.include(failureAsText('x', `\u001b[31mbroken\u001b[0m\n${bar}`), '```\nbroken\n4999 of 5000\n```')
  })
})

describe('shortcuts of the editor', () => {
  it('are those it really has', () => {
    const keys = Object.fromEntries(editorShortcuts.map(({ keys, title }) => [title, keys]))
    assert.include(keys, {
      'Go to line': '⌃G',
      'Cursor at the next match': '⌘D',
      'Cursors at all matches': '⌘⇧L',
      'Toggle comment': '⌘/',
      'Move the line up': '⌥↑',
      Fold: '⌘⌥[',
    })
  })
})
