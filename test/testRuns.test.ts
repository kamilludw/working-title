import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { ensureSyntaxTree } from '@codemirror/language'
import { EditorState } from '@codemirror/state'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit } from 'effect'
import { importedRunner, nameFilter, testLine } from '../src/backend/terminal/testRuns.ts'
import { editorShortcuts, loadLanguage } from '../src/renderer/editor.ts'
import { failureAsText } from '../src/renderer/terminal/text.ts'
import { allTests, isTestFile, testAt, testOn } from '../src/renderer/tests/testsIn.ts'
import type { TestRun } from '../src/shared/rpc/terminal.ts'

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

      assert.include(yield* refusal(file('gone.test.ts')), 'not there any more')
      assert(Exit.isFailure(yield* Effect.exit(testLine(root, file('../a.test.js')))))
      write('notes.md')
      assert.include(yield* refusal(file('notes.md')), 'no tests')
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
