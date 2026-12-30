import { existsSync } from 'node:fs'
import {
  Clock,
  Context,
  Effect,
  Fiber,
  FiberMap,
  Layer,
  Option,
  Schedule,
  Schema,
  Semaphore,
  Stream,
  SubscriptionRef,
} from 'effect'
import { SqlClient } from 'effect/sql'
import { isActive, isChecking, type ProjectId, type ThreadId } from '../shared/domain.ts'
import { Lookout } from '../shared/lookout.ts'
import { refusal, refusedBy } from '../shared/neverRun.ts'
import { Rejected } from '../shared/rejected.ts'
import { afterLook, readSeen, type Seen } from './afterLook.ts'
import { within } from './awakeTime.ts'
import { Exec } from './Exec.ts'
import { FolderEnv } from './LoginEnv.ts'
import { Store } from './Store.ts'
import { makeSteady } from './steady.ts'
import { Threads } from './Threads.ts'
import { Ports } from './worktrees/Ports.ts'
import { isStrange, seemsStrange } from './worktrees/repo.ts'

const MINUTES = 5
type Script = Pick<Lookout, 'threadId' | 'script' | 'stays'>
const trouble = (why: string): Seen => ({ _tag: 'Trouble', why })
const STRANGE = trouble('a fork’s branch is checked out')

const decode = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ json: Schema.fromJsonString(Lookout) })))

/** Runs an agent's script again and again, without the agent, for as long as the app runs. A chat has at most one. */
export class Lookouts extends Context.Service<
  Lookouts,
  {
    readonly all: Stream.Stream<ReadonlyArray<Lookout>>
    /** What the script finds now. Only for one that the user agreed to. Fails when the user said never to run it. */
    readonly look: (of: Script) => Effect.Effect<Seen, Rejected>
    /** Why the user's rules forbid a script, if they do. */
    readonly refused: (of: Script) => Effect.Effect<string | null, Rejected>
    /** `replaces`: the script that the user was told goes. Another one is left alone. */
    readonly save: (lookout: Lookout, replaces: string | null) => Effect.Effect<void, Rejected>
    readonly lookNow: (id: ThreadId) => Effect.Effect<void, Rejected>
    readonly remove: (id: ThreadId) => Effect.Effect<void>
  }
>()('hearthside/backend/Lookouts') {
  static readonly layer = Layer.effect(
    Lookouts,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* Store
      const threads = yield* Threads
      const exec = yield* Exec
      const folderEnv = yield* FolderEnv
      const ports = yield* Ports
      const read = sql`SELECT json FROM lookouts`.pipe(
        Effect.flatMap(decode),
        Effect.orDie,
        Effect.map((rows) => rows.map(({ json }) => json)),
      )
      const all = yield* SubscriptionRef.make(yield* read)
      const reload = Effect.flatMap(read, (rows) => SubscriptionRef.set(all, rows))
      const find = (id: ThreadId) => SubscriptionRef.getUnsafe(all).find(({ threadId }) => threadId === id)
      const saving = yield* Semaphore.make(1)
      const running = yield* FiberMap.make<ThreadId>()
      /** Those that the user waits for. */
      const asked = new Set<ThreadId>()

      const save = (lookout: Lookout) =>
        sql`UPDATE lookouts SET json = ${JSON.stringify(lookout)} WHERE threadId = ${lookout.threadId}`.pipe(
          Effect.orDie,
          Effect.andThen(reload),
        )
      yield* threads.beforeLeaving((id) =>
        Effect.gen(function* () {
          const lookout = find(id)
          if (!lookout || lookout.stays) return
          const { projectId, worktree } = yield* Effect.orDie(threads.findThread(id))
          yield* save({ ...lookout, stays: { projectId, worktree: worktree?.path ?? null } })
        }).pipe(saving.withPermit),
      )

      const refused = Effect.fnUntraced(function* ({ script, stays, threadId }: Script) {
        const thread = yield* threads.findThread(threadId)
        const { projectId } = stays ?? thread
        const rules = (yield* store.neverRules).filter(
          (rule) => rule.projectId === null || rule.projectId === projectId,
        )
        const rule = refusedBy(rules, script)
        return rule && refusal(rule, 'The user’s')
      })

      const run = Effect.fnUntraced(
        function* (cwd: string, script: string, projectId: ProjectId) {
          // A stranger's code must not run by itself, and what the script calls may be in this folder.
          if (yield* isStrange(cwd)) return STRANGE
          const env = { ...(yield* folderEnv(cwd)), ...(yield* ports.envOf(projectId, cwd)) }
          if (yield* seemsStrange(cwd)) return STRANGE
          // Not the user's shell: only so does a failure anywhere, as in `x=$(…)`, not pass for an empty list.
          const args = ['-e', '-o', 'pipefail', '-c', script]
          return yield* within(
            Effect.map(exec.run('/bin/bash', args, { cwd, env, timeout: (MINUTES + 1) * 60_000 }), readSeen),
            MINUTES * 60_000,
            () => Effect.succeed(trouble(`it took more than ${MINUTES} minutes`)),
          )
        },
        Effect.provideService(Exec, exec),
      )

      const look = Effect.fn('Lookouts.look')(function* (of: Script) {
        const { script, stays, threadId } = of
        const why = yield* refused(of)
        if (why !== null) return trouble(why)
        const { projectId } = stays ?? (yield* threads.findThread(threadId))
        const left = stays?.worktree
        if (left && !existsSync(left)) return trouble(`its folder is gone: ${left}`)
        const folder = left ? Effect.succeed(left) : threads.folderOf({ projectId, threadId: stays ? null : threadId })
        return yield* folder.pipe(
          Effect.flatMap((cwd) => threads.workIn(cwd, run(cwd, script, projectId))),
          Effect.catch(({ message }) => Effect.succeed(trouble(message))),
        )
      })

      /** Ends once a chat is put away or deleted. */
      const leaves = (id: ThreadId) =>
        threads.workspace.pipe(
          Stream.takeWhile((workspace) => workspace.threads.some((thread) => thread.id === id && !thread.archived)),
          Stream.runDrain,
          Effect.as(null),
        )
      const lookAgain = Effect.fnUntraced(function* (id: ThreadId) {
        const lookout = find(id)
        if (!lookout) return
        const seen = yield* Effect.raceFirst(look(lookout), leaves(id))
        if (seen === null) return
        yield* Effect.gen(function* () {
          const current = find(id)
          // Another one took its place.
          if (current?.script !== lookout.script) return
          const { lookout: next, news } = afterLook(current, seen, yield* Clock.currentTimeMillis, asked.has(id))
          yield* save(next)
          if (news !== null) yield* threads.tell(id, news)
        }).pipe(saving.withPermit, Effect.uninterruptible)
      })
      const start = (id: ThreadId) =>
        FiberMap.run(
          running,
          id,
          lookAgain(id).pipe(
            Effect.catchCause((cause) => Effect.logWarning('a script did not look', cause)),
            Effect.ensuring(Effect.sync(() => asked.delete(id))),
          ),
          { onlyIfMissing: true },
        )

      const isSteady = makeSteady()
      const lookDue = Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (!isSteady(now)) return
        // Those of a deleted chat are gone.
        yield* reload
        for (const { next, threadId } of SubscriptionRef.getUnsafe(all)) {
          if (next === null || next > now) continue
          const { archived, state } = yield* threads.findThread(threadId)
          if (archived || isActive(state) || isChecking(state) || (yield* threads.isPreparing(threadId))) continue
          yield* start(threadId)
        }
      }).pipe(Effect.catchCause((cause) => Effect.logError('scripts could not look', cause)))
      // Often, because a timer for the exact moment would be late after the computer slept.
      yield* Effect.forkScoped(Effect.repeat(lookDue, Schedule.spaced('20 seconds')))

      return Lookouts.of({
        all: SubscriptionRef.changes(all),
        look,
        refused,
        save: Effect.fn('Lookouts.save')(function* (lookout, replaces) {
          const { threadId } = lookout
          if ((find(threadId)?.script ?? null) !== replaces)
            return yield* new Rejected({ message: 'What this chat keeps an eye on changed meanwhile.' })
          const json = JSON.stringify(lookout)
          yield* sql`INSERT INTO lookouts ${sql.insert({ threadId, json })}
            ON CONFLICT (threadId) DO UPDATE SET json = excluded.json`.pipe(Effect.orDie)
          yield* reload
        }, saving.withPermit),
        lookNow: Effect.fn('Lookouts.lookNow')(function* (id) {
          const { archived, state } = yield* threads.findThread(id)
          if (archived || isActive(state))
            return yield* new Rejected({ message: archived ? 'This chat is archived.' : 'This chat is still working.' })
          asked.add(id)
          yield* start(id)
          const looking = yield* FiberMap.get(running, id)
          if (Option.isSome(looking)) yield* Fiber.await(looking.value)
        }),
        remove: (id) =>
          Effect.andThen(
            FiberMap.remove(running, id),
            sql`DELETE FROM lookouts WHERE threadId = ${id}`.pipe(Effect.orDie, Effect.andThen(reload)),
          ),
      })
    }),
  )
}
