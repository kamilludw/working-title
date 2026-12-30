import { describe, expect, it } from 'vitest'
import { commandsIn, isRule, refusal, refusedBy } from '../src/shared/neverRun.ts'

const refuses = (command: string, line: string) => refusedBy([{ command, instead: '' }], line) !== null

describe('a rule for a command that never runs', () => {
  it('takes it with options anywhere, and without `run`', () => {
    for (const [command, line] of [
      ['pnpm format', 'pnpm format && git add -A'],
      ['pnpm format', 'pnpm run format'],
      ['pnpm format', 'pnpm -r format'],
      ['pnpm format', 'pnpm --filter web format'],
      ['pnpm format', 'pnpm --filter=web run format --write'],
      ['pnpm run format', 'pnpm format'],
      ['git push', 'git -C web push'],
      ['git push', 'git -c user.name=x push origin main'],
      ['git push --force', 'git push origin main --force'],
      ['git push --force', 'git --force push'],
      ['docker compose down', 'docker compose -f x.yml down -v'],
      ['docker run', 'docker run ubuntu'],
      ['pkill', 'pkill -f vite'],
      ['rm -rf', 'rm -rf build'],
      ['npm run', 'npm run build'],
      ['pkill node', 'pkill -f node'],
      ['rm .env', 'rm -f .env'],
      ['git checkout -- .', 'git checkout main -- . docs'],
      ['git rm .env', 'git rm -f .env'],
    ] as const)
      expect(refuses(command, line), `${command}: ${line}`).toBe(true)
  })
  it('takes its own words', () => {
    for (const command of [
      'pkill -f vite',
      'rm -f .env',
      'git push -f origin main',
      'git switch -c main',
      'git -C web push',
      'git --git-dir x push',
      'pnpm --filter web run format',
      'pnpm -F web format',
      'docker compose -f x.yml down',
      'docker rm -f web',
      'make -f x.mk clean',
      'tar -C build -xf a.tar',
      'git checkout -- .',
      'npm run format -- --write',
      'git checkout --',
    ])
      expect(refuses(command, command), command).toBe(true)
  })
  it('leaves other commands alone', () => {
    for (const [command, line] of [
      ['pnpm format', 'pnpm format:check'],
      ['pnpm format', 'pnpm test format'],
      ['pnpm format', 'npm run format'],
      ['git push', 'git stash push'],
      ['git push', 'git -C push status'],
      ['git push', 'git log --grep push'],
      ['pnpm format', 'pnpm -F format test'],
      ['git push', 'git'],
      ['git push', 'git $task'],
      ['git push --force', 'git push --force-with-lease'],
      ['git push --force', 'git push -- --force'],
      ['git checkout -- .', 'git checkout -- a.ts'],
      ['git checkout -- .', 'git checkout .'],
      ['git checkout --', 'git checkout main'],
      ['docker run', 'docker ps'],
      ['cargo build', 'cargo run build'],
      ['pkill', 'pgrep -f vite'],
      ['pkill', 'which pkill'],
      ['pkill', 'command -v pkill || echo no'],
      ['pkill', 'command -pV pkill'],
    ] as const)
      expect(refuses(command, line), `${command}: ${line}`).toBe(false)
  })
  it('counts wherever a command starts', () => {
    for (const line of [
      'ls && pnpm format',
      'ls; pnpm format',
      'ls | pnpm format',
      'ls & pnpm format',
      'ls &<a pnpm format',
      'ls\npnpm format',
      'ls 2>&1 | pnpm format > out.txt',
      '>out.txt pnpm format',
      'echo $(pnpm format)',
      'echo "it is $(cd web && pnpm format)"',
      'echo `pnpm format`',
      'diff <(pnpm format) x',
      '(pnpm format)',
      '{ pnpm format; }',
      'if ! pnpm format; then echo no; fi',
      'for x in a b; do pnpm format; done',
      'A=1 B="2 3" pnpm format',
      'sudo pnpm format',
      'sudo -u me pnpm format',
      'env A=1 pnpm format',
      'timeout 60 pnpm format',
      'command -p pnpm format',
      'ls | xargs -n 1 pnpm format',
      'ls | xargs -I{} pnpm format {}',
      '/opt/homebrew/bin/pnpm format',
      '"pnpm" \'format\'',
      '\\pnpm format',
      'pnpm \\\n  format',
      "bash -c 'pnpm format'",
      '/bin/zsh -lc "cd web && pnpm format"',
      "sudo bash -c 'pnpm format'",
      "bash -euo pipefail -c 'pnpm format'",
      'pnpm format # tidy up',
      "cat <<'EOF' > a.md\nhello\nEOF\npnpm format",
    ])
      expect(refuses('pnpm format', line), line).toBe(true)
  })
  it('does not count in texts, comments and arguments', () => {
    for (const line of [
      'git commit -m "a; pnpm format"',
      "git commit -m 'a; $(pnpm format)'",
      'git commit -m "a \\$(pnpm format)"',
      'echo pnpm format',
      'ls # ; pnpm format',
      'git commit -m "$(cat <<\'EOF\'\nTidy\npnpm format\nEOF\n)"',
      'cat > run.sh <<EOF\npnpm format\nEOF',
      'cat <<-EOF\n\tpnpm format\n\tEOF\nls',
      'all=(pnpm format)',
      'rg "pnpm format" docs',
      "bash run.sh 'pnpm format'",
      'cat <<< "pnpm format"',
      "echo 'pnpm format",
      "git commit -m $'Don\\'t stop\\n\\n; pnpm format'",
    ])
      expect(refuses('pnpm format', line), line).toBe(false)
  })
  it('does not count in a pattern', () => {
    for (const line of [
      'case $x in a) b;; pkill) c;; esac',
      'case $x in a|pkill) b;; (c | pkill) d;; esac',
      'if a; then case $x in\n  pkill | a) b ;;\n  pkill)\n c ;;\nesac; fi',
      '[[ $a =~ (x|pkill) ]]',
      'if ! [[ $a =~ ^(pkill)$ && pkill == $b ]]; then c; fi',
      '([[ $a =~ (x|pkill) ]])',
    ])
      expect(refuses('pkill', line), line).toBe(false)
    for (const line of [
      'case $x in a) pkill b;; esac',
      'case $x in a) b;; c) pkill d;; esac',
      'case $x in a) b;; esac; pkill c',
      'case $x in a) b;;\nesac\n(pkill c)',
      'echo $(case $x in a) b;; esac) && pkill c',
      '[[ $a =~ (x|y) ]] && pkill b',
      '[[ $a =~ x ]]; pkill b',
      '[[ -n $(pkill b) ]]',
      'for ((;;)); do pkill a; done',
      "echo $'a\\'b' ; pkill c",
    ])
      expect(refuses('pkill', line), line).toBe(true)
  })
  it('does not see what a script, `uv run` or `npx` starts', () => {
    expect(refuses('pytest', 'pytest -q')).toBe(true)
    expect(refuses('pytest', 'uv run pytest')).toBe(false)
    expect(refuses('prettier', 'npx prettier --write .')).toBe(false)
    expect(refuses('npx prettier', 'npx prettier --write .')).toBe(true)
  })
  it('is given as the reason, in the user’s words', () => {
    const rule = { command: 'pnpm format', instead: 'Format only the files you changed' }
    expect(refusal(rule, 'Your')).toBe(
      'Your rule: never run “pnpm format”. Instead: Format only the files you changed. Nothing in this line ran.',
    )
    expect(refusal({ ...rule, instead: '' }, 'The user’s')).toBe(
      'The user’s rule: never run “pnpm format”. Nothing in this line ran.',
    )
  })
  it('can name what starts another command, and then means only that', () => {
    for (const [command, line] of [
      ['sudo', 'cd web && sudo -u me rm build'],
      ['sudo', 'env A=1 sudo rm build'],
      ['sudo rm', 'sudo -n rm build'],
      ['xargs rm', 'ls | xargs -n 1 rm'],
      ['time', 'time ls'],
      ['env', 'env'],
      ['bash', "bash -c 'ls'"],
      ["bash -c 'rm build'", "bash -c 'rm build'"],
      ['rm', "sudo bash -c 'sudo rm build'"],
    ] as const)
      expect(refuses(command, line), `${command}: ${line}`).toBe(true)
    for (const [command, line] of [
      ['sudo rm', 'rm build'],
      ['sudo rm', 'sudo ls rm'],
      ['sudo rm', 'sudo ls; rm build'],
      ["bash -c 'rm build'", 'rm build'],
      ['b', 'PATH=/a/b ls'],
    ] as const)
      expect(refuses(command, line), `${command}: ${line}`).toBe(false)
  })
  it('has to be one command', () => {
    const rules = ['pnpm format', 'git push --force', 'sudo rm', 'sudo', './deploy.sh', "bash -c 'a && b'"]
    expect(rules.filter((rule) => !isRule(rule))).toEqual([])
    const others = ['', ' ', 'a && b', '--force', 'A=1', 'A=1 a', 'if a', '$(x)', '$x', '# x']
    expect(others.filter(isRule)).toEqual([])
  })
})

describe('the commands of a line', () => {
  it('are its first five: the program, or program and task', () => {
    expect(commandsIn('pnpm format && git add -A')).toEqual(['pnpm format', 'git add'])
    expect(commandsIn('cd web && pnpm --filter api run build | tee out; pkill -f vite')).toEqual([
      'cd',
      'pnpm build',
      'tee',
      'pkill',
    ])
    expect(commandsIn('a; b; a; c; d; e; f')).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(commandsIn("sudo bash -c 'git -C x push; ls'")).toEqual(['git push', 'ls'])
    expect(commandsIn('A=1 sudo -u me rm a; sudo; A=1')).toEqual(['rm', 'sudo'])
    expect(commandsIn('for x in 1 2; do ./go.sh $x; done; [ -f a ] && pnpm $x')).toEqual(['go.sh', 'pnpm'])
    expect(commandsIn('$PROGRAM a; # nothing')).toEqual([])
  })
  it('are each refused by a rule of that name', () => {
    const line = 'cd web && git -C x push | (npx prettier .; docker compose up) && cargo +nightly fmt'
    for (const command of commandsIn(line)) expect(refuses(command, line), command).toBe(true)
  })
})
