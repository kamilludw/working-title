import { describe, expect, it } from 'vitest'
import { missingRules, partsOf } from '../src/backend/commandRules.ts'

const missing = (line: string, ...allowed: ReadonlyArray<string>) => missingRules(line, allowed, '/repo')

describe('partsOf', () => {
  it('splits a line into commands', () => {
    expect(partsOf(`npm test -- "a b" 'c;d' 2>&1 | tail -3 && git commit -m"x"`)).toEqual([
      { words: ['npm', 'test', '--', 'a b', 'c;d'], piped: false },
      { words: ['tail', '-3'], piped: true },
      { words: ['git', 'commit', '-mx'], piped: false },
    ])
  })
  it('gives up on anything that could do more than it says', () => {
    for (const line of [
      'npm test $(rm -rf .)',
      'npm test `rm x`',
      'npm test "$(rm x)"',
      'npm test $HOME',
      'npm test > out.txt',
      'npm test >& out',
      'npm test < in',
      'npm test <(rm x)',
      'npm test & rm x',
      'npm test\nrm x',
      'npm test \\; rm',
      '(npm test)',
      '{ npm test; }',
      'npm test *(e:rm:)',
      'npm test 2>&1x',
      'npm test 2>out',
      'npm test # x',
      "npm test 'x",
      'npm test &&',
      '| npm test',
      '',
    ])
      expect(partsOf(line), line).toBeNull()
  })
})

describe('missingRules', () => {
  it('names what a command does, without what it does it to', () => {
    for (const [line, ...rules] of [
      ['npx vitest run test/a.test.ts -t "x y" 2>&1 | tail -20', 'npx vitest'],
      ['npm run check -- --fix', 'npm run check'],
      ['pnpm exec tsc --noEmit', 'pnpm exec tsc'],
      ['gh pr view 12', 'gh pr view'],
      ['git commit -m "Fix it"', 'git commit'],
      ['node scripts/build.mjs --all', 'node scripts/build.mjs'],
      ['./gradlew test', './gradlew'],
      ['tsc --noEmit', 'tsc'],
      ['cd /repo && npm test; npm test || echo failed', 'npm test'],
      ['npm test && git add src/a.ts', 'npm test', 'git add'],
    ] as ReadonlyArray<ReadonlyArray<string>>)
      expect(missing(line ?? ''), line).toEqual(rules)
  })
  it('has none for what could be anything, is grave, or is not known', () => {
    for (const line of [
      'node -e "console.log(1)"',
      'node --test',
      'npx tsx a.ts',
      'npx -y vitest',
      'pnpm exec node a.js',
      'npm run',
      'git -c core.pager=x log',
      'git push',
      'git push --force',
      'git reset --hard',
      'npm publish',
      'gh pr merge 1',
      'gh api /x',
      'docker run x && rm -rf x',
      'rm -rf dist',
      'curl https://example.com',
      'sudo npm test',
      'env npm test',
      'A=1 npm test',
      '/tmp/evil',
      '../evil.sh',
      'src/../../evil.sh',
      './node_modules/.bin/tsx x',
      'python3 /tmp/x.py',
      'cd /elsewhere && npm test',
      'cd .. && npm test',
      'cd - && npm test',
      'cat /etc/passwd',
      'cd src && ./run.sh',
      'cd src && node a/b.js',
      'npm install left-pad',
      'pnpm add left-pad',
      'gh pr create',
      'git checkout .',
      'npm test | cat ../x',
      'npm test | xargs rm',
    ])
      expect(missing(line), line).toBeNull()
  })
  it('is empty when all of it is allowed', () => {
    expect(missing('cd src && npm test -- a 2>&1 | grep -c ok', 'npm test')).toEqual([])
    expect(missing('npm test && git commit -m x', 'npm test')).toEqual(['git commit'])
    // The first words, not the first letters.
    expect(missing('npm test-all', 'npm test')).toEqual(['npm test-all'])
    expect(missing('npm test && rm -rf x', 'npm test')).toBeNull()
    expect(missing('cd src && ./run.sh', './run.sh')).toBeNull()
    expect(missingRules('npm test', ['npm test'], '/repo', '/repo/src')).toEqual([])
    expect(missingRules('npm test', ['npm test'], '/repo', '/elsewhere')).toBeNull()
    expect(missing('"npm test" x', 'npm test')).toBeNull()
  })
})
