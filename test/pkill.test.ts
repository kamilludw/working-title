import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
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
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, assert, beforeEach, describe, it } from 'vitest'
import { PKILL } from '../src/backend/claude/pkill.ts'

/** Never the real `kill`: a mistake here would end programs of whoever runs the tests. This one writes down what it gets. */
const HARMLESS = PKILL.replaceAll('/bin/kill ', '"$STAND_IN" ')

let dir: string
/** In what they are started with, so that nothing else on this Mac fits. */
let name: string
let started: Array<number>
beforeEach(() => {
  assert.notInclude(HARMLESS, '/bin/kill')
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'pkill-')))
  name = `stand-in-${randomUUID()}`
  started = []
  for (const tool of ['pkill', 'killall']) {
    writeFileSync(join(dir, tool), HARMLESS)
    chmodSync(join(dir, tool), 0o755)
  }
  writeFileSync(join(dir, 'stand-in'), `#!/bin/sh\necho "$@" >> '${dir}/killed'\n`)
  chmodSync(join(dir, 'stand-in'), 0o755)
})
afterEach(() => {
  // Zero would be the tests themselves.
  for (const pid of started.filter((pid) => pid > 1)) process.kill(pid, 'SIGKILL')
  rmSync(dir, { recursive: true, force: true })
})

const SLEEPS = 'setTimeout(() => {}, 60_000)'
/** Starts a program that no longer has a parent, as after the command that started it. */
const orphan = (chat: string | null, what: string, { program = process.execPath, script = SLEEPS } = {}) => {
  const { stdout } = spawnSync(
    '/bin/bash',
    ['-c', 'exec "$1" -e "$2" "$3" >/dev/null 2>&1 & echo $!', 'bash', program, script, what],
    { encoding: 'utf8', env: { SECRET: 'hidden', ...(chat !== null && { HEARTHSIDE_STARTED_BY: chat }) } },
  )
  const pid = Number(stdout)
  assert.isAbove(pid, 1)
  started.push(pid)
  return pid
}
/** A program at `path` in the test's folder. */
const installed = (path: string) => {
  const program = join(dir, path)
  mkdirSync(dirname(program), { recursive: true })
  // A clone, as Node is large.
  assert.strictEqual(spawnSync('/bin/cp', ['-c', process.execPath, program]).status, 0)
  return program
}
/** Its variables are then no longer in what `ps` shows. */
const titled = (title: string) => `process.title = '${title}'; ${SLEEPS}`
const run = (tool: 'pkill' | 'killall', args: ReadonlyArray<string>, env: Record<string, string> = {}) => {
  rmSync(join(dir, 'killed'), { force: true })
  const { status, stderr, stdout } = spawnSync(join(dir, tool), args, {
    encoding: 'utf8',
    env: { HEARTHSIDE_STARTED_BY: 'mine', STAND_IN: join(dir, 'stand-in'), ...env },
  })
  assert.strictEqual(stderr, '')
  assert.notInclude(stdout, 'hidden')
  const killed = existsSync(join(dir, 'killed')) ? readFileSync(join(dir, 'killed'), 'utf8').trim().split('\n') : []
  return { killed, status, stdout }
}
/** Until all have their own name instead of that of the shell that starts them. */
const settled = async (count: number, pattern = `^[^ ]*(node|/x) -e .*${name}`) => {
  for (let i = 0; i < 200; i++) {
    const { stdout } = spawnSync('/usr/bin/pgrep', ['-f', pattern], { encoding: 'utf8' })
    if (stdout.split('\n').filter(Boolean).length === count) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.fail('they did not start')
}

describe('pkill for the commands of Claude', () => {
  it('ends what this chat started, and names the rest', async () => {
    const mine = orphan('mine', name)
    orphan('mine-too', `${name} other`)
    orphan(null, `${name} nobody`)
    // As `open` leaves it.
    orphan('mine', `${name} app`, { program: installed('Applications/X.app/x') })
    await settled(4)
    const { killed, status, stdout } = run('pkill', ['-f', name])
    assert.deepStrictEqual(killed, [`-TERM ${mine}`])
    assert.strictEqual(status, 0)
    const [first, ...others] = stdout.trimEnd().split('\n')
    assert.strictEqual(first, 'Ended 1. Left 3 that are not this chat’s:'.replace('’', "'"))
    assert.lengthOf(others, 3)
    for (const line of others) assert.match(line, /^ {2}\S.{0,99}$/)
    for (const pid of started) assert.notInclude(stdout, String(pid))

    assert.deepStrictEqual(run('pkill', ['-9', '-f', name]).killed, [`-9 ${mine}`])
    assert.include(run('pkill', ['-SIGINT', '-f', name]).stdout, 'Sent -INT to 1. Left 3')
    assert.deepStrictEqual(run('pkill', ['-P', '1', '-f', name]).killed, [`-TERM ${mine}`])
    // Without a chat nothing has its mark.
    assert.deepStrictEqual(run('pkill', ['-f', name], { HEARTHSIDE_STARTED_BY: '' }).killed, [])
  })

  it('knows what this chat started by its variables, also under a title of its own', async () => {
    const mine = orphan('mine', name, { script: titled(`${name} next-server`) })
    orphan('other', name, { script: titled(`${name} other`) })
    orphan('mine', name, { program: installed('Applications/X.app/x'), script: titled(`${name} app`) })
    await settled(3, `^${name} `)
    const { killed, stdout } = run('pkill', ['-f', name])
    assert.deepStrictEqual(killed, [`-TERM ${mine}`])
    assert.include(stdout, "Ended 1. Left 2 that are not this chat's:")
  })

  it('leaves all when ps fails', async () => {
    orphan('mine', name)
    await settled(1)
    writeFileSync(join(dir, 'pkill'), HARMLESS.replaceAll('ps -', 'false -'))
    const { killed, status, stdout } = run('pkill', ['-f', name])
    assert.deepStrictEqual([killed, status], [[], 1])
    assert.include(stdout, "Nothing ended. Left 1 that is not this chat's:")
  })

  it('ends nothing when it isn’t plain what is meant', async () => {
    orphan('mine', name)
    await settled(1)
    for (const [tool, args, said] of [
      ['pkill', ['-f', name, '-n'], 'After the name, macOS takes "-n" as another name.\nPut options first.'],
      ['pkill', ['-lf', name], `Here pkill doesn't take "-l" like that.`],
      ['pkill', ['-vf', name], `Here pkill doesn't take "-v" like that.`],
      ['pkill', ['-f', `${name}-none`], 'No program fits.'],
      ['pkill', [], "macOS doesn't understand these options."],
      ['killall', ['-m', 'n.*'], 'Here killall takes a signal and names, not "-m".'],
      ['killall', ['-9'], 'No name was given.'],
      ['killall', [name, '-9'], 'After the name, macOS takes "-9" as another name.\nPut options first.'],
    ] as const)
      assert.deepStrictEqual(
        run(tool, args),
        { killed: [], status: 1, stdout: `Nothing ended. ${said}\n` },
        `${tool} ${args.join(' ')}`,
      )
  })

  it('takes what Claude’s commands run for the chat’s, but not its MCP servers, what they start, or an app', async () => {
    const app = installed('Applications/X.app/x')
    const tool = installed('Applications/Xcode.app/Contents/Developer/usr/bin/x')
    const start = `const { spawn } = require('node:child_process')
const start = (program, script, detached) => {
  const child = spawn(program, ['-e', script, '${name}'], { detached, stdio: ['ignore', 'pipe', 'ignore'] })
  console.log(child.pid)
  child.stdout.pipe(process.stdout)
}
`
    const node = process.execPath
    const starts = (program: string, script: string, detached: boolean) =>
      `start(${JSON.stringify(program)}, ${JSON.stringify(script)}, ${detached})\n`
    const server = `${start}${starts(node, SLEEPS, true)}${SLEEPS}`
    const claude = spawn(
      node,
      [
        '-e',
        `${start}${starts(node, SLEEPS, true)}${starts(tool, SLEEPS, true)}${starts(app, SLEEPS, true)}${starts(node, server, false)}${SLEEPS}`,
      ],
      { detached: true },
    )
    started.push(claude.pid ?? 0)
    const pids = await new Promise<Array<number>>((resolve) => {
      let said = ''
      claude.stdout.on('data', (data) => {
        said += data
        const lines = said.split('\n').slice(0, -1)
        if (lines.length === 5) resolve(lines.map(Number))
      })
    })
    started.push(...pids)
    const { killed, stdout } = run('pkill', ['-f', name], {
      CLAUDE_PID: String(claude.pid),
      HEARTHSIDE_STARTED_BY: 'x',
    })
    assert.sameMembers(killed, [`-TERM ${pids[0]}`, `-TERM ${pids[1]}`])
    // The app, the server, what that started, and Claude, whose script has the name too here.
    assert.include(stdout, 'Ended 2. Left 4')
  })

  it('names five at most', async () => {
    for (let i = 0; i < 7; i++) orphan('other', name)
    await settled(7)
    const { killed, status, stdout } = run('pkill', ['-f', name])
    const lines = stdout.trimEnd().split('\n')
    assert.deepStrictEqual(
      [killed, status, lines.length, lines[0], lines[6]],
      [[], 1, 7, "Nothing ended. Left 7 that are not this chat's:", '  and 2 more'],
    )
  })

  it('takes a name of killall as it stands, and whole', async () => {
    const short = `s${randomUUID().slice(0, 8)}(v1)`
    writeFileSync(join(dir, short), '')
    rmSync(join(dir, short))
    spawnSync('/bin/cp', [process.execPath, join(dir, short)])
    const { stdout } = spawnSync(
      '/bin/bash',
      ['-c', '"$1" -e "$2" "$3" >/dev/null 2>&1 & echo $!', 'bash', join(dir, short), SLEEPS, name],
      { encoding: 'utf8', env: { HEARTHSIDE_STARTED_BY: 'mine' } },
    )
    const pid = Number(stdout)
    started.push(pid)
    const fits = () => run('killall', ['-KILL', short]).killed
    for (let i = 0; i < 100 && fits().length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 100))
    assert.deepStrictEqual(fits(), [`-KILL ${pid}`])
    assert.deepStrictEqual(run('killall', [short.slice(0, 6)]).killed, [])
  })
})
