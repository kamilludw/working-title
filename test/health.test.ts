import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { NodeServices } from '@effect/platform-node'
import { afterEach, assert, beforeEach, describe, it } from '@effect/vitest'
import { Cause, Effect, Logger, Schema } from 'effect'
import { ProviderError } from '../src/backend/Driver.ts'
import { Exec } from '../src/backend/Exec.ts'
import { hasTimeout, readGitHub, readInstalled, readSizes, takesNewest, tilde } from '../src/backend/health.ts'
import { CLAUDE, CODEX, compareVersions } from '../src/backend/locate.ts'
import { describeError, makeLogger } from '../src/backend/log.ts'
import { reportOf } from '../src/renderer/healthReport.ts'
import { appendToLog, logFileIn } from '../src/shared/logFile.ts'
import type { Health } from '../src/shared/rpc/health.ts'

let dir: string
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'health-')))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('the log file', () => {
  it('keeps one full file besides the one it writes', () => {
    const file = logFileIn(dir)
    for (let line = 0; line < 50; line++) appendToLog(file, `line ${line} ${'x'.repeat(50)}`, 1000)
    const [now, old] = [readFileSync(file, 'utf8'), readFileSync(`${file}.old`, 'utf8')]
    assert.isAtMost(now.length, 1000)
    assert.isAtMost(old.length, 1000)
    assert.include(now, 'line 49')
    assert.isFalse(existsSync(`${file}.old.old`))
  })

  it('writes a line longer than the file may be, and never throws', () => {
    const file = logFileIn(dir)
    appendToLog(file, 'x'.repeat(200), 100)
    assert.isFalse(existsSync(`${file}.old`))
    writeFileSync(join(dir, 'file'), '')
    appendToLog(logFileIn(join(dir, 'file')), 'nowhere to go')
  })
})

describe('what is logged', () => {
  it('says what broke and where, but nothing private', () => {
    const text = describeError(new Error(`ENOENT: no such file, open '${homedir()}/work/secret.ts'\nmore`))
    assert.include(text, 'Error: ENOENT: no such file, open …')
    assert.match(text, /\n\s+at /)
    for (const word of [homedir(), 'secret.ts', 'more']) assert.notInclude(text, word)
    assert.include(
      describeError(new Error('refused sk-ant-1 and ghp_2 with bearer 3 for me@example.com')),
      'Error: refused … and … with … for …',
    )
  })

  it('leaves out messages that may hold what an agent or a tool printed', () => {
    const wrong = (() => {
      try {
        return JSON.parse('sk-token')
      } catch (error) {
        return error
      }
    })()
    const misfit = Effect.runSync(Effect.flip(Schema.decodeUnknownEffect(Schema.Number)('my message')))
    for (const error of [wrong, misfit, new ProviderError({ message: 'sk-token my message' })]) {
      assert.notMatch(describeError(error), /sk-token|my message/)
    }
    assert.strictEqual(describeError('my message'), 'a string was thrown')
    assert.notInclude(describeError(new Error('outer', { cause: new ProviderError({ message: 'inner' }) })), 'inner')
  })

  it('blanks a name that has an apostrophe before it, in it, or no end', () => {
    for (const message of ["can't open 'secret.ts'", "open 'Mum's secret.ts'", 'no field "secret\nmore"']) {
      assert.notMatch(describeError(new Error(message)), /secret/)
    }
  })

  it('takes no line of a message for a place in the code', () => {
    const printed = 'it said:\n    at secret.ts:1\n  at ["secret"]'
    for (const error of [new Error(printed), new ProviderError({ message: printed })]) {
      const text = describeError(error)
      assert.notInclude(text, 'secret')
      assert.match(text, /\n\s+at .*health\.test/)
    }
  })

  it.effect('has every line of a cause', () =>
    Effect.gen(function* () {
      const lines: Array<string> = []
      yield* Effect.logError('it failed', Cause.fail(new Error('no space left'))).pipe(
        Effect.provide(Logger.layer([makeLogger((text) => lines.push(text))])),
      )
      assert.lengthOf(lines, 1)
      assert.match(lines[0] ?? '', /^Error it failed\nError: no space left/)
    }),
  )
})

const healthy: Health = {
  app: '1.2.3',
  electron: '45.0.0',
  agents: [
    { provider: 'claude', installed: { _tag: 'Found', path: '~/bin/claude', version: '9.0.0' } },
    { provider: 'codex', installed: { _tag: 'TooOld', path: '/opt/codex', version: '0.1.0', minimum: '0.2.0' } },
  ],
  git: { _tag: 'Found', path: '/usr/bin/git', version: '2.50.0' },
  gh: { _tag: 'Missing', install: 'Install gh.' },
  gitHub: null,
  npm: null,
  hasTimeout: true,
  languages: [
    { name: 'Python', server: null, wanted: 'basedpyright-langserver' },
    { name: 'Go', server: 'gopls', wanted: 'gopls' },
  ],
  shell: '/bin/zsh',
  shellAnswered: true,
  database: 1_500_000,
  images: 0,
  backups: { count: 2, bytes: 3_000, newest: '2026-12-23' },
  running: { agents: 1, terminals: 2 },
}

describe('health', () => {
  it('is one line each in the report, with what to do', () => {
    assert.strictEqual(
      reportOf(healthy, new Date('2026-12-26T12:00')),
      [
        'Hearthside: 1.2.3',
        'Electron: 45.0.0',
        'Claude: 9.0.0 · ~/bin/claude',
        'Codex: 0.1.0 · /opt/codex (Too old. Update it to 0.2.0 or newer.)',
        'git: 2.50.0 · /usr/bin/git',
        'gh: Not found (Install gh.)',
        'Language servers: Python: no basedpyright-langserver · Go: gopls',
        'Login shell: /bin/zsh',
        'Database: 1.5 MB',
        'Images: 0 KB',
        'Backups: 2 · 3 KB · newest 23 Dec',
        'Running: Agents: 1 · Terminals: 2',
      ].join('\n'),
    )
  })

  it('names the version it was tested with when the installed one is newer', () => {
    const installed = { _tag: 'Found', path: '~/bin/claude', version: '9.0.0', tested: '8.0.0' } as const
    const report = reportOf({ ...healthy, agents: [{ provider: 'claude', installed }] })
    assert.include(report, 'Claude: 9.0.0, tested with 8.0.0 · ~/bin/claude\n')
  })

  it('was tested with the version of the SDK and of the newest recording', () => {
    const root = join(import.meta.dirname, '..')
    const sdk = readFileSync(join(root, 'node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8')
    assert.strictEqual(CLAUDE.tested, JSON.parse(sdk).claudeCodeVersion)
    const recorded = readdirSync(join(root, 'test/fixtures')).flatMap(
      (name) => /^codex-(.*)-turns/.exec(name)?.[1] ?? [],
    )
    assert.strictEqual(CODEX.tested, recorded.sort(compareVersions).at(-1))
  })

  it('says what to do about a tool that is there but does not work', () => {
    const git = { _tag: 'Broken', path: '/usr/bin/git', isSlow: false, install: 'Install it.' } as const
    assert.include(reportOf({ ...healthy, git }), 'git: /usr/bin/git (It does not start. Install it.)')
    const slow = 'git: /usr/bin/git (It did not answer within 30 seconds. Check again.)'
    assert.include(reportOf({ ...healthy, git: { ...git, isSlow: true } }), slow)
  })

  it.effect('says how to keep npm off new versions, unless it is told or too old', () =>
    Effect.gen(function* () {
      const readWith = (stdout: string, code = 0) =>
        Effect.provideService(takesNewest, Exec, Exec.of({ run: () => Effect.succeed({ stdout, stderr: '', code }) }))
      assert.isTrue(yield* readWith('null\n'))
      for (const set of ['3\n', '0\n', 'undefined\n', '']) assert.isFalse(yield* readWith(set))
      assert.isFalse(yield* readWith('null\n', 1))
      const installed = { _tag: 'Found', path: '/opt/homebrew/bin/npm', version: '11.20.0' } as const
      const row = 'npm: 11.20.0 · /opt/homebrew/bin/npm'
      const npm = (takesNewest: boolean) => reportOf({ ...healthy, npm: { installed, takesNewest } })
      assert.include(npm(false), `${row}\n`)
      assert.include(
        npm(true),
        `${row} (It takes versions the minute they come out. To wait three days, run npm config set min-release-age=3 in a terminal.)\n`,
      )
      assert.notInclude(reportOf(healthy), 'npm')
    }),
  )

  it.live('names timeout only while it is missing', () =>
    Effect.gen(function* () {
      assert.isFalse(yield* hasTimeout({ PATH: dir }))
      writeFileSync(join(dir, 'timeout'), '')
      assert.isFalse(yield* hasTimeout({ PATH: dir }))
      chmodSync(join(dir, 'timeout'), 0o755)
      assert.isTrue(yield* hasTimeout({ PATH: `/nowhere:${dir}` }))
      assert.notInclude(reportOf(healthy), 'timeout')
      assert.include(
        reportOf({ ...healthy, hasTimeout: false }),
        'timeout: Not found (Agents often start commands with it, but macOS has none. Run brew install coreutils in a terminal.)',
      )
    }),
  )

  it('says so when the login shell has not answered', () => {
    assert.notInclude(reportOf(healthy), 'has not told')
    assert.include(reportOf({ ...healthy, shellAnswered: false }), 'Login shell: /bin/zsh (It has not told')
  })

  it('says so when the last backup is more than three days old', () => {
    const on = (day: string, backups = healthy.backups) =>
      reportOf({ ...healthy, backups }, new Date(`${day}T12:00`)).match(/^Backups: .*$/m)?.[0]
    assert.notInclude(on('2026-12-26'), '(')
    assert.include(on('2026-12-27'), 'newest 23 Dec (Too old.')
    // Those from before an upgrade have no day.
    assert.strictEqual(on('2026-12-27', { count: 1, bytes: 3_000, newest: null }), 'Backups: 1 · 3 KB')
  })

  it('never names the home folder', () => {
    assert.strictEqual(tilde('/Users/me/bin/x', '/Users/me'), '~/bin/x')
    assert.strictEqual(tilde('/Users/meg/bin/x', '/Users/me'), '/Users/meg/bin/x')
  })

  it('adds up the files of the app', async () => {
    mkdirSync(join(dir, 'images/chat'), { recursive: true })
    for (const [name, size] of Object.entries({
      'data.db': 10,
      'data.db-wal': 5,
      'data.db.1': 3,
      'data.db.2': 4,
      'data.db.day-2026-12-23': 6,
      'data.db.day-2026-12-24': 6,
      'window.json': 100,
      'images/chat/a.png': 7,
    }))
      writeFileSync(join(dir, name), 'x'.repeat(size))
    assert.deepStrictEqual(await readSizes(dir), {
      database: 15,
      images: 7,
      backups: { count: 4, bytes: 19, newest: '2026-12-24' },
    })
    assert.strictEqual((await readSizes(join(dir, 'nope'))).images, 0)
  })

  it.effect('says of the GitHub login only what is wrong with the account in use', () => {
    // `gh auth status` fails for any account, and gives the same advice when it is offline.
    const status = { code: 1, stderr: '  - To re-authenticate, run: gh auth login -h github.com' }
    const readWith = (code: number, stderr = '') =>
      Effect.provideService(
        readGitHub,
        Exec,
        Exec.of({
          run: (_, [command]) => Effect.succeed({ stdout: '', ...(command === 'auth' ? status : { code, stderr }) }),
        }),
      )
    return Effect.gen(function* () {
      assert.strictEqual(yield* readWith(0), 'signedIn')
      const offline = 'Get "https://api.github.com/user": dial tcp 140.82.121.6:443: connect: connection refused'
      assert.strictEqual(yield* readWith(1, offline), 'unknown')
      assert.strictEqual(yield* readWith(1, 'gh: Bad credentials (HTTP 401)'), 'signedOut')
      assert.strictEqual(yield* readWith(4, 'To get started with GitHub CLI, please run:  gh auth login'), 'signedOut')
    })
  })
  it.live('tells an agent that is too old from one that is broken or missing', () =>
    Effect.gen(function* () {
      const cli = { ...CLAUDE, bundled: async () => [] }
      const env = { PATH: dir }
      assert.strictEqual((yield* readInstalled(cli, env))._tag, 'Missing')
      const file = join(dir, 'claude')
      const says = (version: string) => {
        writeFileSync(file, `#!/bin/sh\necho ${version}\n`)
        chmodSync(file, 0o755)
      }
      writeFileSync(file, '#!/bin/sh\necho "my secret: $0" >&2; exit 1\n')
      chmodSync(file, 0o755)
      assert.deepStrictEqual(yield* readInstalled(cli, env), {
        _tag: 'Broken',
        path: file,
        isSlow: false,
        install: `${CLAUDE.install}.`,
      })
      says('0.0.1')
      assert.deepStrictEqual(yield* readInstalled(cli, env), {
        _tag: 'TooOld',
        path: file,
        version: '0.0.1',
        minimum: CLAUDE.minimum,
      })
      says('999.0.0')
      const { tested } = CLAUDE
      assert.deepStrictEqual(yield* readInstalled(cli, env), { _tag: 'Found', path: file, version: '999.0.0', tested })
      says(CLAUDE.tested)
      assert.deepStrictEqual(yield* readInstalled(cli, env), { _tag: 'Found', path: file, version: CLAUDE.tested })
      says(CLAUDE.minimum)
      assert.notProperty(yield* readInstalled(cli, env), 'tested')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
