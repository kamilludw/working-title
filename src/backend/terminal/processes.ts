import { Effect } from 'effect'
import { signalGroup } from '../AgentProcesses.ts'
import { Exec } from '../Exec.ts'

interface Process {
  readonly pid: number
  readonly parent: number
  readonly group: number
  readonly tty: string
}
export const parseProcesses = (ps: string): ReadonlyArray<Process> =>
  ps
    .trim()
    .split('\n')
    .map((line) => {
      const [pid, parent, group, tty = ''] = line.trim().split(/\s+/)
      return { pid: Number(pid), parent: Number(parent), group: Number(group), tty }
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
  const exec = yield* Exec
  const listed = yield* exec.run('/bin/ps', ['-Ao', 'pid=,ppid=,pgid=,tty='], { cwd: '/', timeout: 5_000 }).pipe(
    Effect.map(({ stdout }) => groupsOf(first, parseProcesses(stdout))),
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

/** Whether a terminal's first process has the keyboard, and not something it started. */
export const isInForeground = Effect.fnUntraced(function* (first: number) {
  const exec = yield* Exec
  return yield* exec.run('/bin/ps', ['-o', 'tpgid=', '-p', String(first)], { cwd: '/', timeout: 3_000 }).pipe(
    Effect.map(({ stdout }) => Number(stdout) === first),
    Effect.orElseSucceed(() => false),
  )
})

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
