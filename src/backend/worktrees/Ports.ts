import { existsSync } from 'node:fs'
import { connect } from 'node:net'
import { Context, Effect, Layer, Semaphore, type Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import type { ProjectId } from '../../shared/domain.ts'
import { PORTS } from '../../shared/ports.ts'
import type { WorktreePorts } from '../../shared/rpc/worktrees.ts'
import type { Env } from '../LoginEnv.ts'

/** Whether something answers there. Listening on it instead would work next to a server that has another address. */
const answers = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 500 })
    const done = (is: boolean) => {
      socket.destroy()
      resolve(is)
    }
    socket.on('connect', () => done(true))
    socket.on('timeout', () => done(false))
    socket.on('error', () => done(false))
  })
const isInUse = async (first: number) => {
  const ports = Array.from({ length: PORTS.each }, (_, at) => first + at)
  const found = await Promise.all(ports.flatMap((port) => [answers('127.0.0.1', port), answers('::1', port)]))
  return found.includes(true)
}

/** A block of ports for each worktree, so that several dev servers can run at once. */
export class Ports extends Context.Service<
  Ports,
  {
    readonly changes: Stream.Stream<WorktreePorts>
    readonly setOn: (projectId: ProjectId, on: boolean) => Effect.Effect<void>
    /** Gives each of a project's worktrees its number, if the project wants that. They keep it until they are gone. */
    readonly give: (projectId: ProjectId, folders: ReadonlyArray<string>) => Effect.Effect<void>
    /** Null for the folder of a project: that one keeps the defaults. */
    readonly portOf: (projectId: ProjectId, folder: string) => Effect.Effect<number | null>
    /** What programs in a folder are told of it. */
    readonly envOf: (projectId: ProjectId, folder: string) => Effect.Effect<Env>
  }
>()('hearthside/backend/Ports') {
  static readonly layer = Layer.effect(
    Ports,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const changing = yield* Semaphore.make(1)
      /** One at a time and to the end, or what is told could be older than what is kept. */
      const change = <A, E>(effect: Effect.Effect<A, E>) => changing.withPermit(Effect.uninterruptible(effect))
      const readPorts = sql<{ folder: string; port: number }>`SELECT folder, port FROM ports`.pipe(Effect.orDie)
      const read = Effect.gen(function* () {
        const projects = yield* sql<{ id: string }>`SELECT id FROM projects WHERE ports = 1`.pipe(Effect.orDie)
        const ports = yield* readPorts
        return {
          projects: projects.map(({ id }) => id),
          ports: Object.fromEntries(ports.map(({ folder, port }) => [folder, port])),
        } satisfies WorktreePorts
      })
      const all = yield* SubscriptionRef.make<WorktreePorts>(yield* read)
      const reload = Effect.flatMap(read, (now) => SubscriptionRef.set(all, now))

      const give = Effect.fnUntraced(function* (projectId: ProjectId, folders: ReadonlyArray<string>) {
        const projects = yield* sql<{ id: string; path: string; ports: number }>`
          SELECT id, path, ports FROM projects`.pipe(Effect.orDie)
        if (!projects.some(({ id, ports }) => id === projectId && ports === 1)) return
        const known = yield* readPorts
        const wanted = folders.filter(
          (folder) =>
            existsSync(folder) &&
            !known.some((one) => one.folder === folder) &&
            !projects.some(({ path }) => path === folder),
        )
        if (wanted.length === 0) return
        // Only now that one is needed: a folder that is made again meanwhile has its old number.
        for (const { folder } of known.filter(({ folder }) => !existsSync(folder)))
          yield* sql`DELETE FROM ports WHERE folder = ${folder}`.pipe(Effect.orDie)
        const taken = new Set((yield* readPorts).map(({ port }) => port))
        let port: number = PORTS.first
        for (const folder of wanted) {
          while (port < PORTS.last && (taken.has(port) || (yield* Effect.promise(() => isInUse(port)))))
            port += PORTS.each
          if (port > PORTS.last) {
            yield* Effect.logWarning('no ports left for worktrees')
            break
          }
          yield* sql`INSERT INTO ports ${sql.insert({ folder, port })}`.pipe(Effect.orDie)
          port += PORTS.each
        }
        yield* reload
      }, change)

      const portOf = Effect.fnUntraced(function* (projectId: ProjectId, folder: string) {
        const isOn = () => SubscriptionRef.getUnsafe(all).projects.includes(projectId)
        if (!isOn()) return null
        const known = () => SubscriptionRef.getUnsafe(all).ports[folder] ?? null
        if (known() === null) yield* give(projectId, [folder])
        return known()
      })
      return Ports.of({
        changes: SubscriptionRef.changes(all),
        setOn: (projectId, on) =>
          sql`UPDATE projects SET ports = ${on ? 1 : 0} WHERE id = ${projectId}`.pipe(
            Effect.orDie,
            Effect.andThen(reload),
            change,
          ),
        give,
        portOf,
        envOf: (projectId, folder) =>
          Effect.map(
            portOf(projectId, folder),
            (port): Env => (port === null ? {} : { PORT: `${port}`, HEARTHSIDE_PORT: `${port}` }),
          ),
      })
    }),
  )
}
