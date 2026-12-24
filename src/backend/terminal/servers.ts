import { Effect } from 'effect'
import { PORTS } from '../../shared/ports.ts'
import type { Server } from '../../shared/rpc/terminal.ts'
import { Exec } from '../Exec.ts'
import { parseProcesses, processesOf } from './processes.ts'

/** What Node's own debugger listens on. It is no web page. */
const INSPECTOR = 9229

/** Reads `lsof -Fpn`: which processes listen where, as far as this computer can reach it as localhost. */
export const parseListeners = (lsof: string) => {
  const found: Array<{ readonly pid: number; readonly port: number }> = []
  let pid = 0
  for (const line of lsof.split('\n')) {
    if (line.startsWith('p')) pid = Number(line.slice(1))
    const port = Number(/^n(?:\*|127\.0\.0\.1|\[::1?\]):(\d+)$/.exec(line)?.[1] ?? 0)
    if (port !== 0 && port !== INSPECTOR) found.push({ pid, port })
  }
  return found
}

/**
 * What the programs in some terminals listen on, and whatever listens on the ports from `own` on, such as a server
 * that an agent started. Fails when that can't be told now.
 */
export const serversOf = Effect.fnUntraced(function* (
  terminals: ReadonlyArray<{ readonly name: string; readonly pid: number }>,
  own: number | null,
) {
  const exec = yield* Exec
  const options = { cwd: '/', timeout: 3_000 }
  const listeners = (...which: ReadonlyArray<string>) =>
    Effect.map(exec.run('/usr/sbin/lsof', [...which, '-sTCP:LISTEN', '-nP', '-Fpn'], options), ({ stdout }) =>
      parseListeners(stdout),
    )
  const owners = new Map<number, string>()
  if (terminals.length > 0) {
    const { stdout: ps } = yield* exec.run('/bin/ps', ['-Ao', 'pid=,ppid=,pgid=,tty='], options)
    const all = parseProcesses(ps)
    for (const { name, pid } of terminals) for (const process of processesOf(pid, all)) owners.set(process, name)
  }
  const found = [
    ...(owners.size === 0 ? [] : yield* listeners('-a', '-p', [...owners.keys()].join(), '-iTCP')),
    ...(own === null ? [] : yield* listeners(`-iTCP:${own}-${own + PORTS.each - 1}`)),
  ]
  const servers = new Map<number, Server>()
  // Workers share the port of the process that started them, which has the lowest number.
  for (const { pid, port } of found.sort((a, b) => b.pid - a.pid))
    servers.set(port, { port, pid, name: owners.get(pid) ?? '' })
  return [...servers.values()].sort((a, b) => a.port - b.port)
})
