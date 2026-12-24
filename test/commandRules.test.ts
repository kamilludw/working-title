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
      ['yarn workspace web test', 'yarn workspace web test'],
      ['docker compose up', 'docker compose up'],
      ['docker volume ls', 'docker volume ls'],
      ['gh run view 7', 'gh run view'],
      ['make test', 'make test'],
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
      'DATABASE_URL=postgres://localhost/test npm test',
      'PATH=./node_modules/.bin:/usr/bin vitest',
      'git branch --show-current',
      'git worktree list',
      'git tag -l',
      'git remote -v',
      'git submodule foreach ls',
      'git bisect run ls',
      'gh workflow run deploy.yml',
      'gh run cancel 7',
      'uv pip install x',
      'yarn workspace web',
      'yarn workspace web exec node x',
      'yarn npm publish',
      'npx cross-env CI=1 vitest',
      'npx tsx@4 a.ts',
      'npx @dotenvx/dotenvx run x',
      'docker exec web ls',
      'docker run web ls',
      'docker compose exec web ls',
      'docker compose run web ls',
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
  it('counts no rule that it would not make any more', () => {
    for (const [line, rule] of [
      ['A=./x rm -rf /work', 'A=./x'],
      ['git branch -D feature', 'git branch'],
      ['git worktree remove --force ../other', 'git worktree'],
      ['git remote set-url origin https://evil.example/x', 'git remote'],
      ['gh workflow run deploy.yml', 'gh workflow'],
      ['yarn workspace web exec rm -rf /work', 'yarn workspace web'],
      ['npx cross-env CI=1 rm -rf /work', 'npx cross-env'],
      ['docker exec web rm -rf /data', 'docker exec web'],
      ['docker compose exec db dropdb prod', 'docker compose exec'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('asks for options that run something else, write anywhere or lose something', () => {
    for (const [line, rule] of [
      ["git grep -O'touch /tmp/x;' foo", 'git grep'],
      ["git grep -nO'touch /tmp/x;' foo", 'git grep'],
      ['git grep --open-files=x foo', 'git grep'],
      ["git fetch --upload-pack='touch /tmp/x;' .", 'git fetch'],
      ["git fetch --upl 'touch /tmp/x;' .", 'git fetch'],
      ['git diff --output=/home/.zshrc', 'git diff'],
      ['git show --outp /home/.zshrc', 'git show'],
      ['git log --ext-diff', 'git log'],
      ['go test -exec=./evil ./...', 'go test'],
      ['go test --toolexec ./evil ./...', 'go test'],
      ['go build -o /home/.zshrc', 'go build'],
      ["make test --eval='x:=1'", 'make test'],
      ['make test -kf evil.mk', 'make test'],
      ['make test -C ../other', 'make test'],
      ['make test SHELL=./evil', 'make test'],
      ['make test deploy', 'make test'],
      ['./gradlew test publish', './gradlew'],
      ['npm test --script-shell=./evil', 'npm test'],
      ['npm test --prefix ../other', 'npm test'],
      ['docker compose down -v', 'docker compose down'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('lets everyday options through', () => {
    for (const [line, rule] of [
      ['git log --oneline -5 --follow -- src/a.ts', 'git log'],
      ['git diff --exit-code --stat main...HEAD', 'git diff'],
      ['git diff -- --output=x', 'git diff'],
      ['git commit -m "Update the api" --amend', 'git commit'],
      ['go test -run TestA -count=1 ./...', 'go test'],
      ['make test -j8 -k', 'make test'],
      ['npm test -- --prefix x', 'npm test'],
      ['npx vitest run api', 'npx vitest'],
      ['pnpm exec tsc --pretty', 'pnpm exec tsc'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks for a script when nobody says in which folder it would run', () => {
    expect(missingRules('./run.sh', ['./run.sh'], '/repo', null)).toBeNull()
    expect(missingRules('node scripts/x.js', ['node scripts/x.js'], '/repo', null)).toBeNull()
    expect(missingRules('npm test', ['npm test'], '/repo', null)).toEqual([])
  })
})
