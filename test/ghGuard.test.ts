import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Effect, Layer } from 'effect'
import { GH, namesOf, writeNames } from '../src/backend/claude/ghGuard.ts'
import { Exec } from '../src/backend/Exec.ts'
import { type Env, LoginEnv } from '../src/backend/LoginEnv.ts'
import { ProjectId } from '../src/shared/domain.ts'

const PRIVATE = 'github.com/acme/acme-billing'
/** Of a stand-in for GitHub's own `gh`, which is never run here. */
const REPOS: Record<string, string> = {
  '': 'PUBLIC me/open-shop',
  'me/open-shop': 'PUBLIC me/open-shop',
  'github.com/me/open-shop': 'PUBLIC me/open-shop',
  'github.com/me/open-tools': 'PUBLIC me/open-tools',
  'acme/acme-billing': 'PRIVATE acme/acme-billing',
  [PRIVATE]: 'PRIVATE acme/acme-billing',
  'github.com/acme/backend': 'PRIVATE acme/backend',
}
const NAMES = namesOf(
  '/Users/me',
  [
    { folder: '/Users/me/code/acme-billing', repo: PRIVATE },
    { folder: '/Users/me/code/backend', repo: 'github.com/acme/backend' },
    { folder: '/Users/me/code/open-shop', repo: 'github.com/me/open-shop' },
    { folder: '/Users/me/code/open-tools', repo: 'github.com/me/open-tools' },
    { folder: '/Users/me/code/moonlit-notes', repo: null },
  ],
  'notes\nshop\n',
)

let dir: string
let bin: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'gh guard-')))
  bin = join(dir, 'app/bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(join(dir, 'real'))
  writeFileSync(join(bin, 'gh'), GH)
  writeFileSync(join(dir, 'app/names'), NAMES)
  const answers = Object.entries(REPOS).map(([repo, answer]) => `'${repo}') echo '${answer}' ;;`)
  writeFileSync(
    join(dir, 'real/gh'),
    `#!/bin/bash
if [ "$1 $2" = 'repo view' ]; then
  echo "$3" >> '${dir}/asked'
  case "\${3#--json}" in ${answers.join(' ')} *) echo 'no such repo' >&2; exit 1 ;; esac
  exit 0
fi
printf '%s\\n' "$@" > '${dir}/got'
for last; do :; done
case "$*" in *'--body-file /dev/fd/'*) cat "$last" >> '${dir}/got' ;; *' -') cat >> '${dir}/got' ;; esac
echo 'https://github.com/me/open-shop/issues/7'
echo 'a warning' >&2
exit 3
`,
  )
  for (const file of [join(bin, 'gh'), join(dir, 'real/gh')]) chmodSync(file, 0o755)
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Runs a line as a command of Claude's. */
const run = (line: string, env: Record<string, string> = {}) => {
  for (const file of ['got', 'asked']) rmSync(join(dir, file), { force: true })
  const { status, stderr, stdout } = spawnSync('/bin/bash', ['-c', line], {
    cwd: dir,
    encoding: 'utf8',
    env: { PATH: `${bin}:${join(dir, 'real')}:/usr/bin:/bin`, ...env },
  })
  const read = (file: string) => (existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : null)
  return { status, stderr, stdout, got: read('got'), asked: read('asked') }
}
const SENT = { status: 3, stderr: 'a warning\n', stdout: 'https://github.com/me/open-shop/issues/7\n' }
const isSent = (line: string, env?: Record<string, string>) => {
  const { asked, got, ...said } = run(line, env)
  assert.deepStrictEqual(said, SENT, line)
  assert.isNotNull(got, line)
  return { asked, got }
}
const isRefused = (line: string, env?: Record<string, string>) => {
  const { got, status, stderr, stdout } = run(line, env)
  assert.deepStrictEqual({ got, status, stdout }, { got: null, status: 1, stdout: '' }, line)
  assert.match(stderr, /^Nothing was sent\. /, line)
  return stderr
}

describe('gh for the commands of Claude', () => {
  it('refuses a text for a public repo that names a private project', () => {
    assert.strictEqual(
      isRefused('gh issue create --title "Export drops the last row" --body "As in acme-billing."'),
      'Nothing was sent. This repo is public, and the text names “acme-billing”, a private project of the user. Write it without that. If the user wants it in, they send it themselves.\n',
    )
    writeFileSync(join(dir, 'body.md'), '- one\n- see acme-billing/src\n')
    writeFileSync(join(dir, 'body.json'), JSON.stringify({ body: 'Look:\nacme-billing' }))
    writeFileSync(join(dir, 'note.sh'), 'gh issue comment 7 --body "$1"\n')
    for (const line of [
      'gh issue create --title x --body-file body.md',
      'gh issue create -t x -F body.md',
      'gh pr create -dF body.md',
      'gh pr create --body-file=body.md',
      'gh issue create --title x --body-file - < body.md',
      'gh issue create --title x --body-file <(cat body.md)',
      'gh issue create --title x --body-file /dev/stdin < body.md',
      "gh issue create --title x --body-file /dev/stdin <<'EOF'\nin acme-billing\nEOF",
      'for name in fine acme-billing; do [ $name = fine ] || gh issue create --title "$name"; done',
      'sh note.sh "as in acme-billing"',
      'gh pr comment 7 --body "- item\n- Acme-Billing"',
      'gh pr review 7 --comment --body-file body.md',
      'gh pr review 7 -c -F body.md',
      'gh pr edit 7 --body=acme-billing',
      'gh issue close 7 --comment "moved to acme-billing"',
      'gh release create v1 --notes acme-billing',
      'gh release create v1 -F body.md',
      'gh api repos/me/open-shop/issues -f title=x -f body="in acme-billing"',
      'gh api repos/me/open-shop/issues -F body=@body.md',
      'gh api "repos/{owner}/{repo}/issues" --input body.json',
      'gh api -X PATCH /repos/me/open-shop/issues/7 --input - < body.json',
      'gh api --method POST -H "Accept: application/vnd.github+json" /repos/me/open-shop/issues -f body=acme-billing',
      'gh api --jq .html_url --cache 1h -t {{.id}} -p corsair repos/me/open-shop/issues -f body=acme-billing',
      'gh issue create -R me/open-shop --title acme-billing',
      'gh issue comment https://github.com/me/open-shop/issues/7 --body acme-billing',
    ])
      isRefused(line)
    isRefused('gh issue create --title acme-billing', { GH_REPO: 'me/open-shop' })
    assert.include(
      isRefused('gh issue create --title "acme/backend, moonlit-notes"'),
      'names “acme/backend” and “moonlit-notes”, private projects of the user',
    )
  })

  it('refuses the home folder, and any of it in a gist', () => {
    assert.include(
      isRefused('gh issue create --title x --body "fails in /Users/me/code"'),
      "the text has “/Users/me”, the user's home folder. Write",
    )
    writeFileSync(join(dir, 'log.txt'), 'at /Users/me/x.ts\n')
    for (const line of [
      'gh gist create log.txt',
      'gh gist create --public log.txt',
      'gh gist create - < log.txt',
      'cat log.txt | gh gist create',
      'gh api gists --input log.txt',
    ])
      assert.include(isRefused(line), 'Others can read a gist, and')
    isSent('gh issue create --title x --body "/Users/me2/x"')
  })

  it('lets the same through for a private repo', () => {
    writeFileSync(join(dir, 'body.md'), 'see acme-billing in /Users/me\n')
    for (const line of [
      'gh issue create -R acme/acme-billing --title x --body-file body.md',
      'for n in 1; do gh issue create --repo=acme/acme-billing --title "acme-billing $n"; done',
      'gh api repos/acme/acme-billing/issues -F body=@body.md',
      'gh pr comment https://github.com/acme/acme-billing/pull/7 --body /Users/me',
    ])
      isSent(line)
    // What could be read only once is still there for gh.
    assert.include(isSent('gh issue create -R acme/acme-billing --body-file - < body.md').got, 'see acme-billing in')
    assert.include(isSent('gh issue create -R acme/acme-billing --body-file <(cat body.md)').got, 'see acme-billing in')
  })

  it('leaves everything else as it is, without a question to GitHub', () => {
    writeFileSync(join(dir, 'shot.png'), '')
    for (const line of [
      'gh pr view 7 --json title',
      'gh pr list --search acme-billing',
      'gh api repos/me/open-shop/issues?q=acme-billing',
      'gh api -X GET search/issues -f q=acme-billing',
      'gh api -H "X-From: acme-billing" repos/me/open-shop/issues -f body=fine --jq .acme-billing',
      'gh issue create --title "The backend is slow" --body "my-acme-billing acme-billing2 acme-billings"',
      `gh release create v1 --draft '${join(dir, 'shot.png')}#Shot'`,
      'echo "a  b" | gh issue create --title x --body-file -',
    ])
      assert.isNull(isSent(line).asked, line)
    assert.strictEqual(
      isSent('gh issue create --title "a  b" --body ""').got,
      'issue\ncreate\n--title\na  b\n--body\n\n',
    )
  })

  it('takes a public project’s name for no secret', () => {
    isSent('gh issue create --title "open-shop breaks"')
    isSent('gh issue create --title "open-tools breaks"')
  })

  it('sends nothing when nobody can tell who reads it', () => {
    assert.include(
      isRefused('gh issue create -R me/gone --title acme-billing'),
      'Nobody could tell whether this repo is public',
    )
  })

  it('finds the real one behind that of another build, and says when there is none', () => {
    const other = join(dir, 'other/bin')
    mkdirSync(other, { recursive: true })
    writeFileSync(join(other, 'gh'), GH)
    chmodSync(join(other, 'gh'), 0o755)
    const path = `${bin}:${other}:${bin}:${other}:${join(dir, 'real')}:/usr/bin:/bin`
    isSent('gh pr view 7', { PATH: path })
    const none = run('gh pr view 7', { PATH: `${bin}:/usr/bin:/bin` })
    assert.deepStrictEqual([none.status, none.stderr], [127, 'gh: command not found\n'])
  })
})

describe('a text that gh reads itself', () => {
  /** What a stand-in for `gh` gets from a line: the texts that it reads as `gh` would, the rest of its input, and how it ends. */
  const taken = (shell: string, line: string, path: string) => {
    rmSync(join(dir, 'got'), { force: true })
    const { signal, status, stderr, stdout } = spawnSync(shell, ['-c', line], {
      cwd: dir,
      input: 'from outside',
      env: { PATH: `${path}${join(dir, 'real')}:/usr/bin:/bin` },
    })
    const got = existsSync(join(dir, 'got')) ? readFileSync(join(dir, 'got'), 'latin1') : null
    return { signal, status, stderr: `${stderr}`, stdout: `${stdout}`, got }
  }
  beforeEach(() => {
    writeFileSync(
      join(dir, 'real/gh'),
      `#!/bin/bash
# As gh does with those that are closed.
for fd in 0 1 2; do [ -e /dev/fd/$fd ] || eval "exec $fd<>/dev/null"; done
exec 9>&1 8>&2 > '${dir}/got' 2>&1
before=
for arg; do
  file=
  case "$before $arg" in
    --body-file\\ * | --notes-file\\ * | --input\\ *) file="$arg" ;;
    -F\\ *=@* | *\\ --body-file=*) file="\${arg#*=}"; file="\${file#@}" ;;
  esac
  if [ "$1 $2" = 'gist create' ] && [ -e "$arg" ]; then file="$arg"; fi
  before="$arg"
  if [ -z "$file" ]; then printf '<%s>\n' "$arg"
  elif [ "$file" = - ]; then echo '< a file >'; cat
  else echo '< a file >'; cat "$file"; fi
done
echo '< the rest >'
cat
case "$*" in *' --end-by '*) kill -TERM $$ ;; esac
echo 'https://github.com/me/open-shop/issues/7' >&9
echo 'a warning' >&8
exit 3
`,
    )
    writeFileSync(join(dir, 'body.md'), 'one\r\n\n  two “three”\n\n')
    writeFileSync(join(dir, 'empty.md'), '')
    writeFileSync(join(dir, 'big.md'), 'a line of a long text\n'.repeat(20_000))
    writeFileSync(
      join(dir, 'binary'),
      Uint8Array.from({ length: 4 * 255 }, (_, at) => (at % 255) + 1),
    )
    mkdirSync(join(dir, 'folder'))
  })

  const LINES = [
    ...['body.md', 'empty.md', 'big.md', 'binary'].flatMap((file) => [
      `gh issue create --title x --body-file ${file}`,
      `gh issue create --title x --body-file - < ${file}`,
      `gh issue create --title x --body-file /dev/stdin < ${file}`,
      `gh issue create --title x --body-file=/dev/fd/0 < ${file}`,
      `gh issue create --title x --body-file /dev/fd/3 3< ${file}`,
      `cat ${file} | gh issue create --title x --body-file -`,
      `cat ${file} | gh issue create --title x --body-file /dev/stdin`,
      `cat ${file} | gh gist create`,
      `gh gist create < ${file}`,
      `gh gist create - < ${file}`,
      `gh api repos/me/open-shop/issues -F title=x -F body=@/dev/stdin < ${file}`,
      `gh api repos/me/open-shop/issues --input /dev/stdin < ${file}`,
    ]),
    "gh issue create --title x --body-file /dev/stdin <<'EOF'\none $HOME\n\ntwo\nEOF",
    "gh release create v1 --notes-file - <<'EOF'\none\nEOF",
    "gh pr comment 7 --body-file /dev/stdin <<'EOF'\nEOF",
    '{ read -r line; gh issue create --title "$line" --body-file /dev/stdin; } < body.md',
    '{ read -r line; gh issue create --title "$line" --body-file -; } < body.md',
    'ln -sf /dev/stdin link; gh issue create --title x --body-file link < body.md',
    'gh api repos/me/open-shop/issues -F title=@/dev/stdin -F body=@- < body.md',
    'gh api repos/me/open-shop/issues -F title=@- -F body=@/dev/stdin < body.md',
    'cat body.md | gh api repos/me/open-shop/issues -F title=@/dev/stdin -F body=@-',
    'cat body.md | gh api repos/me/open-shop/issues -F title=@- -F body=@/dev/stdin',
    'mkfifo pipe; cat body.md > pipe & gh issue create --title x --body-file pipe; rm pipe',
    'while read -r line; do gh issue create --title "$line" --body fine < /dev/null; done < body.md',
    'gh issue create --title x --body fine',
    'gh issue create --title x --body-file gone.md',
    'gh issue create --title x --body-file folder',
    'gh issue create --title x --body-file /dev/null',
    'gh issue create --title x --body fine --end-by signal',
    'gh pr comment 7 --body-file - <&-',
    'gh pr comment 7 --body-file body.md <&-',
    'cat body.md | gh pr comment 7 --body-file /dev/stdin >&-',
    'gh pr comment 7 --body-file body.md >&-',
    'gh pr comment 7 --body-file body.md 2>&-',
    'gh pr comment 7 --body-file body.md <&- >&-',
    'gh pr comment 7 --body-file body.md >&- 2>&-',
    'gh pr comment 7 --body-file - <&- >&- 2>&-',
    "gh issue create --title x --body-file /dev/stdin <<< 'one line'",
    "gh issue create --title x --body-file - <<< 'one line'",
  ]
  // The Mac's `sh` doesn't know them.
  const NOT_IN_SH = [
    'gh issue create --title x --body-file <(cat big.md)',
    'gh gist create <(cat body.md) <(cat binary)',
  ]
  for (const shell of ['/bin/bash', '/bin/zsh', '/bin/sh'])
    it(`is the same to the byte as without the script, in ${shell}`, { timeout: 120_000 }, () => {
      for (const line of [...LINES, ...(shell === '/bin/sh' ? [] : NOT_IN_SH)]) {
        const plain = taken(shell, line, '')
        assert.deepStrictEqual(taken(shell, line, `${bin}:`), plain, line)
      }
    })
})

describe('the names to look for', () => {
  /** What is written for projects with these addresses, with a stand-in for `ssh` that has only `aliases`. */
  const written = Effect.fnUntraced(function* (
    remotes: Readonly<Record<string, string | null>>,
    aliases: Readonly<Record<string, string>> = {},
  ) {
    const cases = Object.entries(aliases).map(([alias, host]) => `'-G -- ${alias}') echo 'hostname ${host}' ;;`)
    writeFileSync(
      join(dir, 'real/ssh'),
      `#!/bin/bash\necho "$*" >> '${dir}/ssh'\necho 'user git'\ncase "$*" in ${cases.join(' ')} *) echo "hostname $3" ;; esac\n`,
    )
    chmodSync(join(dir, 'real/ssh'), 0o755)
    const paths = Object.entries(remotes).map(([name, url]) => {
      const path = join(dir, name)
      if (url !== null)
        for (const args of [
          ['init', '-q', path],
          ['-C', path, 'config', 'url.git@github-work:.insteadOf', 'work:'],
          ['-C', path, 'remote', 'add', 'upstream', 'https://github.com/other/thing.git'],
          ['-C', path, 'remote', 'add', 'origin', url],
        ])
          spawnSync('git', args)
      return path
    })
    const env = { ...process.env, PATH: `${join(dir, 'real')}:${process.env.PATH}` } as Env
    const projects = paths.map((path) => ({ id: ProjectId.make(path), name: 'x', path, allowed: [] }))
    yield* writeNames(dir, Effect.succeed(projects)).pipe(
      Effect.provide(Exec.layer.pipe(Layer.provide(Layer.succeed(LoginEnv, Effect.succeed(env))))),
    )
    return readFileSync(join(dir, 'names'), 'utf8').split('\n').slice(1, -1)
  })
  it.live('has those of the other projects when the folder of one is gone', () =>
    Effect.gen(function* () {
      const names = yield* written({ 'unplugged-disk': null, 'acme-billing': `git@${PRIVATE.replace('/', ':')}.git` })
      assert.deepStrictEqual(names, [
        'project\tunplugged-disk\t',
        `project\tacme/acme-billing\t${PRIVATE}`,
        `project\tacme-billing\t${PRIVATE}`,
      ])
      assert.include(readFileSync(join(dir, 'names'), 'utf8'), `home\t${homedir()}\t\n`)
      assert.isFalse(existsSync(join(dir, 'ssh')))
    }),
  )

  it.live('has the real host for one of SSH’s settings, so a public project stays no secret', () =>
    Effect.gen(function* () {
      const names = yield* written(
        {
          one: 'git@github.com-work:me/open-tools.git',
          two: 'ssh://git@github-work/me/open-tools',
          three: 'work:me/open-tools.git',
          four: 'ssh://git@ssh.github.com:443/me/open-tools.git',
          five: 'git@git.acme.dev:me/open-tools.git',
          six: 'https://github-work/me/open-tools.git',
        },
        { 'github.com-work': 'github.com', 'github-work': 'ssh.github.com' },
      )
      const hosts = names.filter((line) => line.includes('\tme/')).map((line) => line.split('\t')[2]?.split('/')[0])
      assert.deepStrictEqual(hosts, [...Array(4).fill('github.com'), 'git.acme.dev', 'github-work'])
      // Those at GitHub.
      writeFileSync(join(dir, 'app/names'), names.slice(0, 8).join('\n'))
      isSent('gh issue create --title "Same crash as in open-tools"')
    }),
  )

  it('has a name alone only when it can’t mean anything else', () => {
    const lines = (folder: string, repo: string | null) =>
      namesOf('/Users/me', [{ folder, repo }], 'garden\nlantern').split('\n').slice(1, -1)
    assert.deepStrictEqual(lines('/x/gardens', 'github.com/me/website'), ['project\tme/website\tgithub.com/me/website'])
    assert.deepStrictEqual(lines('/x/shop', null), [])
    assert.deepStrictEqual(lines('/x/Lantern', null), [])
    assert.deepStrictEqual(lines('/x/moonlit-notes', 'github.com/me/moonlit'), [
      'project\tme/moonlit\tgithub.com/me/moonlit',
      'project\tmoonlit-notes\tgithub.com/me/moonlit',
      'project\tmoonlit\tgithub.com/me/moonlit',
    ])
  })
})
