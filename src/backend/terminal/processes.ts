import { basename } from 'node:path'
import { Effect } from 'effect'
import { signalGroup } from '../AgentProcesses.ts'
import { Exec } from '../Exec.ts'

interface Process {
  readonly pid: number
  readonly parent: number
  readonly group: number
  readonly tty: string
  readonly name: string
}
export const parseProcesses = (ps: string): ReadonlyArray<Process> =>
  ps
    .trim()
    .split('\n')
    .map((line) => {
      const [pid, parent, group, tty = '', ...path] = line.trim().split(/\s+/)
      // A login shell has a dash before its name.
      const name = basename(path.join(' ')).replace(/^-/, '')
      return { pid: Number(pid), parent: Number(parent), group: Number(group), tty, name }
    })
const list = Effect.gen(function* () {
  const { stdout } = yield* (yield* Exec).run('/bin/ps', ['-Ao', 'pid=,ppid=,pgid=,tty=,comm='], {
    cwd: '/',
    timeout: 5_000,
  })
  return parseProcesses(stdout)
})

/**
 * Everything that a terminal's first process started and that is still there, and itself. Some programs, such as
 * agents, leave the terminal but not their parent.
 */
export const processesOf = (first: number, all: ReadonlyArray<Process>): ReadonlySet<number> => {
  const tty = all.find(({ pid }) => pid === first)?.tty
  if (tty === undefined) return new Set()
  const found = new Set([first])
  // Parents may be listed after their children.
  for (let before = 0; before < found.size; ) {
    before = found.size
    for (const { parent, pid, tty: other } of all)
      if (found.has(parent) || (tty !== '??' && other === tty)) found.add(pid)
  }
  return found
}

/** Their process groups. Shells give every job a group of its own. */
export const groupsOf = (first: number, all: ReadonlyArray<Process>) => {
  const found = processesOf(first, all)
  return [...new Set(all.filter(({ pid }) => found.has(pid)).map(({ group }) => group))].filter((group) => group > 1)
}

/** Ends all of it: politely first, then for certain. */
export const endTerminal = Effect.fnUntraced(function* (first: number) {
  const listed = yield* list.pipe(
    Effect.map((all) => groupsOf(first, all)),
    // Without the list, at least the first one's own group.
    Effect.orElseSucceed(() => [first]),
  )
  for (const group of listed) {
    signalGroup(group, 'SIGHUP')
    // A stopped process can't act on the first signal.
    signalGroup(group, 'SIGCONT')
  }
  // On a busy Mac a killed program too can take a moment, and its folder may be about to go. Quitting waits 8 s for all.
  const areGone = Effect.gen(function* () {
    for (let waited = 0; waited < 1_000 && listed.some((group) => signalGroup(group, 0)); waited += 50)
      yield* Effect.sleep('50 millis')
  })
  yield* areGone
  for (const group of listed) signalGroup(group, 'SIGKILL')
  yield* areGone
})

/**
 * What a shell runs in the background or has stopped. Not what has its very command line: those are parts of the shell
 * itself, mostly of its prompt.
 */
export const listJobs = Effect.fnUntraced(
  function* (shell: number) {
    const all = yield* list
    const own = all.find(({ pid }) => pid === shell)
    const jobs = all.filter(
      ({ group, parent, tty }) => own !== undefined && parent === shell && tty === own.tty && group !== own.group,
    )
    if (jobs.length === 0) return []
    const pids = [shell, ...jobs.map(({ pid }) => pid)].join(',')
    const { stdout } = yield* (yield* Exec).run('/bin/ps', ['-ww', '-o', 'pid=,args=', '-p', pids], {
      cwd: '/',
      timeout: 5_000,
    })
    const lines = new Map(
      stdout.split('\n').map((line) => {
        const [pid, ...command] = line.trim().split(' ')
        return [Number(pid), command.join(' ')]
      }),
    )
    return jobs.filter(({ pid }) => lines.has(pid) && lines.get(pid) !== lines.get(shell))
  },
  Effect.orElseSucceed(() => []),
)

/** Whether a terminal's first process has the keyboard, and not something it started. */
export const isInForeground = Effect.fnUntraced(function* (first: number) {
  const exec = yield* Exec
  return yield* exec.run('/bin/ps', ['-o', 'tpgid=', '-p', String(first)], { cwd: '/', timeout: 3_000 }).pipe(
    Effect.map(({ stdout }) => Number(stdout) === first),
    Effect.orElseSucceed(() => false),
  )
})

/**
 * Whether something writes to this file and has no port that others can reach, nor has anything it started. `but`: one
 * that only has it open too. False when that can't be told.
 */
export const writesWithoutPort = Effect.fnUntraced(
  function* (file: string, but: number | undefined) {
    const exec = yield* Exec
    const lsof = (...args: ReadonlyArray<string>) => exec.run('/usr/sbin/lsof', args, { cwd: '/', timeout: 5_000 })
    const { stdout: open } = yield* lsof('-t', '--', file)
    const all = yield* list
    const writers = open.split('\n').filter((pid) => pid !== '' && Number(pid) !== but)
    const pids = new Set(writers.flatMap((pid) => [...processesOf(Number(pid), all)]))
    if (pids.size === 0) return false
    // Its code is 1 both when there is none and when something went wrong.
    const found = yield* lsof('-w', '-nP', '-a', '-p', [...pids].join(','), '-iTCP', '-sTCP:LISTEN')
    return found.stdout === '' && found.stderr === ''
  },
  Effect.orElseSucceed(() => false),
)

/** The folder a process works in, null when it can't be told. */
export const folderOfProcess = Effect.fnUntraced(function* (pid: number) {
  const exec = yield* Exec
  return yield* exec
    .run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { cwd: '/', timeout: 3_000 })
    .pipe(
      Effect.map(({ stdout }) => /^n(\/.*)$/m.exec(stdout)?.[1] ?? null),
      Effect.orElseSucceed(() => null),
    )
})
