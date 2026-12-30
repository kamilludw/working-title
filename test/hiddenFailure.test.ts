import { describe, expect, it } from 'vitest'
import { makeConversation } from '../src/backend/claude/translate.ts'
import { translateNotification } from '../src/backend/codex/translate.ts'
import { hiddenFailure } from '../src/backend/hiddenFailure.ts'
import { toRows } from '../src/renderer/rows.ts'
import type { Item } from '../src/shared/domain.ts'

/** The ends of what each prints, red and green. */
const RUNS: Readonly<Record<string, readonly [command: string, red: string, green: string]>> = {
  Vitest: [
    'pnpm vitest run',
    ' Test Files  1 failed | 2 passed (3)\n      Tests  2 failed | 12 passed (14)\n   Start at  09:56:10\n   Duration  1.49s',
    ' Test Files  3 passed (3)\n      Tests  14 passed (14)\n   Start at  09:56:10\n   Duration  1.49s',
  ],
  'Vitest, a file that doesn’t load': [
    'npx vitest run',
    ' Test Files  1 failed | 2 passed (3)\n      Tests  12 passed (12)',
    ' Test Files  3 passed (3)\n      Tests  12 passed (12)\nType Errors  no errors',
  ],
  'Vitest, an error outside a test': [
    'npx vitest run',
    ' Test Files  2 passed (2)\n      Tests  12 passed (12)\n     Errors  1 error',
    ' Test Files  2 passed (2)\n      Tests  12 passed (12)',
  ],
  Jest: [
    'npm test',
    'Test Suites: 1 failed, 1 passed, 2 total\nTests:       1 failed, 5 passed, 6 total\nSnapshots:   0 total',
    'Test Suites: 2 passed, 2 total\nTests:       6 passed, 6 total\nSnapshots:   0 total',
  ],
  Playwright: [
    'npx playwright test',
    '  1 failed\n    [chromium] › a.spec.ts:3:1 › adds ─────\n  10 passed (3.2s)',
    'Running 11 tests using 2 workers\n  1 flaky\n    [chromium] › a.spec.ts:3:1 › adds ─────\n  10 passed (3.2s)',
  ],
  Mocha: ['npx mocha', '  5 passing (10ms)\n  1 failing\n\n  1) adds:', '  6 passing (10ms)\n  1 pending'],
  'node --test': [
    'node --test',
    'ℹ tests 2\nℹ suites 0\nℹ pass 1\nℹ fail 1\nℹ cancelled 0\nℹ skipped 0\n\n✖ failing tests:\n\ntest at a.test.mjs:1:31',
    'ℹ tests 2\nℹ suites 0\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0',
  ],
  'node --test as TAP': ['node --test', '# tests 2\n# pass 1\n# fail 1', '# tests 2\n# pass 2\n# fail 0'],
  pytest: [
    'uv run pytest',
    'FAILED test_a.py::test_x - assert 1 == 2\n========= 1 failed, 2 passed in 0.12s =========',
    '========= 3 passed, 1 warning in 0.12s =========',
  ],
  'pytest -q': ['pytest -q', '1 error in 0.10s', '3 passed in 65.02s (0:01:05)'],
  Go: [
    'go test ./...',
    '--- FAIL: TestX (0.00s)\nFAIL\nFAIL\tshop/cart\t0.012s\nok  \tshop/price\t0.010s\nFAIL',
    'ok  \tshop/cart\t0.012s\nok  \tshop/price\t(cached)',
  ],
  'Go, a build': ['go test ./...', 'FAIL\tshop/cart [build failed]\nFAIL', '?   \tshop/cart\t[no test files]'],
  Cargo: [
    'cargo test --no-fail-fast',
    'test result: FAILED. 1 passed; 1 failed; 0 ignored\nerror: test failed, to rerun pass `--lib`\ntest result: ok. 0 passed; 0 failed\nerror: 1 target failed:\n    `--lib`',
    'test result: ok. 2 passed; 0 failed; 0 ignored\ntest result: ok. 0 passed; 0 failed',
  ],
  Turborepo: [
    'turbo run test',
    ' Tasks:    1 successful, 2 total\nCached:    0 cached, 2 total\n  Time:    1.2s\nFailed:    web#test',
    ' Tasks:    2 successful, 2 total\nCached:    0 cached, 2 total\n  Time:    1.2s',
  ],
}
const CHECKS: Readonly<Record<string, readonly [command: string, red: string, green: string]>> = {
  tsc: ['pnpm tsc --noEmit', "src/a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.", ''],
  'tsc in colour': [
    'npx tsc',
    "\u001b[96msrc/a.ts\u001b[0m:\u001b[93m1\u001b[0m:\u001b[93m7\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2322: \u001b[0mType 'string'",
    '',
  ],
  ESLint: ['npx eslint .', '✖ 3 problems (2 errors, 1 warning)', '✖ 1 problem (0 errors, 1 warning)'],
  'the start of ESLint': [
    'npx eslint .',
    '/shop/a.js\n  1:7  error  ‘x’ is never used  no-unused-vars',
    '/shop/a.js\n  1:7  warning  ‘x’ is never used  no-unused-vars',
  ],
  Biome: ['biome check src', 'Checked 641 files in 794ms.\nFound 2 errors.\nFound 17 warnings.', 'Found 17 warnings.'],
  Ruff: ['ruff check --fix', 'Found 3 errors (1 fixed, 2 remaining).', 'Found 3 errors (3 fixed, 0 remaining).'],
  'cargo build': ['cargo build', 'error[E0308]: mismatched types', '    Finished `dev` profile in 0.03s'],
  'the end of cargo build': ['cargo build', 'error: could not compile `shop` (lib) due to 1 previous error', ''],
  Turborepo: ['turbo run build test', 'Failed:    web#build', ' Tasks:    2 successful, 2 total'],
}

describe('a failure that a pipe hides', () => {
  it.each(Object.entries(RUNS))('is seen in tests: %s', (_, [command, red, green]) => {
    const line = `${command} 2>&1 | tail -20`
    expect(hiddenFailure(line, red)).toBe('tests')
    expect(hiddenFailure(line, green)).toBeNull()
    // The last one counts.
    expect(hiddenFailure(`${line}; ${line}`, `${red}\n${green}`)).toBe(green.startsWith('?') ? 'tests' : null)
    expect(hiddenFailure(`${line}; ${line}`, `${green}\n${red}`)).toBe('tests')
  })
  it.each(Object.entries(CHECKS))('is seen in other checks: %s', (_, [command, red, green]) => {
    expect(hiddenFailure(`${command} | head -5`, red)).toBe('errors')
    expect(hiddenFailure(`${command} | head -5`, green)).toBeNull()
    expect(hiddenFailure(`${command}; ${command}`, `${red}\n${green}`)).toBe('errors')
  })
  it('counts for each package, whatever stands before its lines', () => {
    const [, red, green] = RUNS.Vitest ?? ['', '', '']
    const of = (name: string, text: string) => text.replace(/^/gm, name)
    for (const [web, api] of [
      ['web:test: ', '@shop/api:test:unit: '],
      ['packages/web test: ', 'packages/api test:unit: '],
    ] as const) {
      expect(hiddenFailure('pnpm test | tail', `${of(web, red)}\n${of(api, green)}`)).toBe('tests')
      expect(hiddenFailure('pnpm test | tail', `${of(web, red)}\n${of(web, green)}`)).toBeNull()
    }
  })
  it('is seen when a green part of the same Cargo run follows', () => {
    const [red, green] = ['test result: FAILED. 1 passed; 1 failed', 'test result: ok. 3 passed; 0 failed']
    const line = 'cargo test --no-fail-fast 2>&1 | grep "test result"'
    expect(hiddenFailure(line, `${green}\n${red}\n${green}\n${green}`, 'tests')).toBe('tests')
    expect(hiddenFailure(line, `${green}\n${green}`)).toBeNull()
  })
  it('is over when Playwright ends green after a run where all failed', () => {
    const red = '  2 failed\n    a.spec.ts:1:47 › a ─────\n    a.spec.ts:1:102 › b ─────'
    const line = 'npx playwright test | tail -4'
    // The list, the line and the dot reporter.
    for (const before of ['  ✓  2 a.spec.ts:1:102 › b (0ms)\n', '[2/2] a.spec.ts:1:102 › b', '··'])
      expect(hiddenFailure(`${line}; ${line}`, `${red}\n${before}\n  2 passed (3.2s)`, 'tests')).toBeNull()
    expect(hiddenFailure(line, `${red}\n  2 passed (3.2s)\n\nTo open last HTML report run:`)).toBe('tests')
    expect(hiddenFailure(line, 'Error: no config', 'tests')).toBe('tests')
  })
  it('is said of tests when both went wrong', () => {
    expect(hiddenFailure('make | cat', `error TS2322: x\n${RUNS.Jest?.[1]}`)).toBe('tests')
  })
  it('is none of a line that only reads', () => {
    const red = `${RUNS.Vitest?.[1]}\nsrc/a.ts(1,7): error TS2322: x`
    for (const line of [
      'cat run.log',
      'cd /shop && tail -50 run.log | grep -E "fail|error; x" > found.txt 2>&1',
      "sed -n '1,20p' run.log",
      'gh run view 12 --log-failed | tail',
      'git diff HEAD~1; git -C /shop --no-pager log -p',
      'for f in *.log; do cat "$f"; done',
      'sleep 5 && X=1 jq . run.json',
      'ls | xargs grep failed',
      "cat > notes.md <<'EOF'\nvitest run; tsc\nEOF\ncat notes.md",
      'cat run.log # not npx tsc',
      'if [[ -f run.log && $a == b ]]; then cat run.log; fi',
      'while read -r f; do cat "$f"; done < list',
      'set -o pipefail; tail run.log',
      'timeout 20 tail -f run.log; timeout -k 5 2m tail -f run.log',
      'ps aux | grep vitest; tail run.log',
      'tail -5 run.log || :',
      'command -v rg && /usr/bin/tail run.log',
      'i=0; until [ $i = 3 ]; do i=$((i+1)); [ -f run.log ] || continue; tac run.log; break; done',
      'git stash list; git ls-files; cat run.log',
      'case $X in a) cat run.log;; esac',
    ])
      expect([line, hiddenFailure(line, red, 'tests')]).toEqual([line, null])
    for (const line of [
      'vitest run > run.log; cat run.log',
      'cd /shop && (npm test) | tail',
      'cat a.txt\nnpx tsc | head',
      'CI=1 npm test & wait; cat run.log',
      'OUT=$(npm test 2>&1); echo "$OUT"',
      'set -o pipefail; timeout 60 npm test | tail',
      'if [[ -f a ]]; then /usr/bin/make test; fi | tail',
    ])
      expect([line, hiddenFailure(line, red)]).toEqual([line, 'tests'])
  })
  it('goes by what Claude noticed when the output says nothing, but not against a green end', () => {
    expect(hiddenFailure('npm test | head -3', 'x', 'tests')).toBe('tests')
    expect(hiddenFailure('npm test | head -3', 'x', 'errors')).toBe('errors')
    const [, red, green] = RUNS.Jest ?? ['', '', '']
    expect(hiddenFailure('npm test; npm test', `${red}\n${green}`, 'tests')).toBeNull()
    expect(hiddenFailure('npm test; npm run lint', green, 'errors')).toBe('errors')
  })
  it('keeps the step of either agent out of the fold', () => {
    const [command, output] = ['npm test | tail', RUNS.Jest?.[1] ?? '']
    const claude = makeConversation('s', [], '/plans')
    const say = (type: string, part: object, more: object = {}) =>
      claude.receive({ type, parent_tool_use_id: null, uuid: 'u', message: { content: [part] }, ...more } as never)
    const run = (id: string, content: string, result: object) => {
      say('assistant', { type: 'tool_use', id, name: 'Bash', input: { command } })
      return say('user', { type: 'tool_result', tool_use_id: id, content }, { tool_use_result: result })
    }
    const item = { type: 'commandExecution', id: 'c', command, status: 'completed', aggregatedOutput: output }
    const wrong = { item: { status: 'failed', content: { command, output, wrong: 'tests' } } }
    expect(run('a', output, { stdout: output })).toMatchObject([wrong])
    expect(translateNotification('item/completed', { turnId: '1', item })).toMatchObject(wrong)
    expect(run('b', 'x', { hiddenRunFailure: 'other' })).toMatchObject([{ item: { content: { wrong: 'errors' } } }])
    // It may still turn green.
    const left = { stdout: output, backgroundTaskId: 'b', hiddenRunFailure: 'tests' }
    expect(run('c', output, left)).toMatchObject([{ item: { status: 'completed' } }])
    const ended = [run('a', output, {}), run('d', 'ok', {})].flat() as ReadonlyArray<{ item: Item }>
    expect(toRows(ended.map((it) => it.item))).toHaveLength(2)
  })
  it('takes no time over long lines', () => {
    const start = performance.now()
    hiddenFailure('npm test', 'a:b c:'.repeat(200_000))
    hiddenFailure('npm test', `${' '.repeat(200_000)}x\n${'"'.repeat(99_999)}`)
    hiddenFailure(`npm test ${'"\\'.repeat(20_000)}${'<<a '.repeat(5_000)}`, 'x')
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})
