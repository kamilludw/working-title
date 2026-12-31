import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { Context, Effect, Fiber, Layer, Option, Semaphore, Stream } from 'effect'
import { asking } from '../../shared/asked.ts'
import { type Item, ItemId, isActive, type Refusal, type ThreadId } from '../../shared/domain.ts'
import type { ExampleRow } from '../../shared/examples.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Exec } from '../Exec.ts'
import { type Checkpoint, findFirst, findRoot } from '../git/checkpoints.ts'
import { FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { Threads } from '../Threads.ts'
import { isStrange, seemsStrange } from '../worktrees/repo.ts'
import { findLibraries, layOut } from './oldFiles.ts'
import { envFor, makeFolder, type Ran, runIn, type Side, sweep } from './sandbox.ts'

/** So many commands run at once. */
const AT_ONCE = 3

export interface Example {
  /** In the user's words. */
  readonly label: string
  /** Prints one line. */
  readonly command: string
}
export interface Compared {
  readonly rows: ReadonlyArray<ExampleRow>
  readonly leftOut: ReadonlyArray<{ readonly label: string; readonly why: string }>
}
/** What the agent last ran for a request, until its turn is over. */
interface Kept {
  readonly request: ItemId
  /** Where that turn worked, wherever the chat goes later. */
  readonly cwd: string
  readonly examples: ReadonlyArray<Example & Pick<ExampleRow, 'before'>>
  /** The commands that the user said yes to. */
  readonly agreed: ReadonlySet<string>
}

const none = (message: string) => Effect.fail(new Rejected({ message }))

const beforeOf = (first: Ran, again: Ran) => {
  if (first._tag === 'Failed') return { why: `failed on the old files: ${first.why}` }
  if (first._tag === 'Unfit') return { why: `${first.why}, on the old files` }
  if (again._tag !== 'Printed' || again.text !== first.text)
    return { why: 'prints something else each time on the old files' }
  return { text: first.text }
}
const nowOf = (ran: Ran): ExampleRow['now'] | null =>
  ran._tag === 'Printed' ? ran.text : ran._tag === 'Failed' ? { fails: ran.why } : null

/** Runs examples of what a change does, on the files from before the user's last request and on those now. */
export class Examples extends Context.Service<
  Examples,
  {
    /** The user is asked first, unless the chat has Full access. Null when nobody could be asked. */
    readonly compare: (
      id: ThreadId,
      examples: ReadonlyArray<Example>,
    ) => Effect.Effect<Compared | 'decline' | Refusal | null, Rejected>
    /** Puts the last ones below the reply of a chat that is done, as they are on the files that it left. */
    readonly show: (id: ThreadId) => Effect.Effect<void, Rejected>
  }
>()('hearthside/backend/Examples') {
  static readonly layer = Layer.effect(
    Examples,
    Effect.gen(function* () {
      const threads = yield* Threads
      const exec = yield* Exec
      const login = yield* LoginEnv
      const folderEnv = yield* FolderEnv
      const scope = yield* Effect.scope
      const kept = new Map<ThreadId, Kept>()
      const turn = yield* Semaphore.make(1)

      /** Ends with the app at the latest, which then waits until nothing is left of it. */
      const run = <A, E>(cwd: string, work: Effect.Effect<A, E, Exec>) =>
        Effect.gen(function* () {
          const working = yield* threads
            .workIn(cwd, turn.withPermit(Effect.provideService(work, Exec, exec)))
            .pipe(Effect.forkIn(scope))
          return yield* Fiber.join(working).pipe(Effect.onInterrupt(() => Fiber.interrupt(working)))
        })

      const requestOf = Effect.fnUntraced(function* (id: ThreadId) {
        const first = Option.getOrUndefined(yield* Stream.runHead(threads.watch(id)))
        const items: ReadonlyArray<Item> = first?._tag === 'Snapshot' ? first.items : []
        return items.reduce(asking, [])[0] ?? []
      })
      const permissionOf = (id: ThreadId) => Effect.map(threads.findThread(id), ({ permission }) => permission)

      /** What a command there gets. A stranger's code must not run by itself. */
      const envIn = Effect.fnUntraced(function* (cwd: string) {
        const strange = none('this folder has the code of a fork, which doesn’t run by itself.')
        if (yield* isStrange(cwd)) return yield* strange
        const chosen = yield* folderEnv(cwd)
        if (yield* seemsStrange(cwd)) return yield* strange
        return envFor(yield* login, chosen)
      })

      const compareIn = Effect.fnUntraced(function* (
        cwd: string,
        then: Checkpoint,
        examples: ReadonlyArray<Example>,
      ): Effect.fn.Return<Compared & Pick<Kept, 'examples'>, Rejected, Exec> {
        return yield* Effect.gen(function* () {
          const env = yield* envIn(cwd)
          const root = yield* Effect.promise(() => realpath(then.root))
          const folder = yield* makeFolder
          const old = join(folder, 'old')
          yield* Effect.promise(() => mkdir(old))
          const libraries = yield* findLibraries(root)
          yield* layOut({ commit: then.commit, root }, libraries, old)
          const before: Side = {
            cwd: join(old, relative(root, cwd)),
            root: old,
            closed: { folder: root, but: libraries.map((path) => join(root, path)) },
          }
          const now: Side = { cwd, root, closed: null }
          if (!existsSync(before.cwd)) return yield* none('this folder wasn’t there before.')
          const all = yield* Effect.forEach(
            examples,
            Effect.fnUntraced(function* (example, at) {
              const on = (side: Side, name: string) => runIn(side, example.command, env, join(folder, `${name}${at}`))
              const first = yield* on(before, 'a')
              // Not again after a failure: nothing can come of it.
              const was = beforeOf(first, first._tag === 'Printed' ? yield* on(before, 'b') : first)
              if (was.text === undefined) return { example, why: was.why }
              const ran = yield* on(now, 'c')
              const is = nowOf(ran)
              if (is === null) return { example, why: `${ran._tag === 'Unfit' && ran.why}, on the files now` }
              return { example, row: { label: example.label, before: was.text, now: is } }
            }),
            { concurrency: AT_ONCE },
          )
          return {
            rows: all.flatMap(({ row }) => row ?? []),
            leftOut: all.flatMap(({ example: { label }, why }) => (why === undefined ? [] : [{ label, why }])),
            examples: all.flatMap(({ example, row }) => (row ? [{ ...example, before: row.before }] : [])),
          }
        }).pipe(Effect.scoped)
      })

      const again = Effect.fnUntraced(function* ({ cwd, examples }: Kept) {
        const env = yield* envIn(cwd)
        const root = (yield* findRoot(cwd)) ?? cwd
        const folder = yield* makeFolder
        const rows = yield* Effect.forEach(
          examples,
          ({ before, command, label }, at) =>
            Effect.map(runIn({ cwd, root, closed: null }, command, env, join(folder, String(at))), (ran) => {
              const now = nowOf(ran)
              return now === null ? [] : [{ label, before, now }]
            }),
          { concurrency: AT_ONCE },
        )
        return rows.flat()
      }, Effect.scoped)

      yield* sweep.pipe(
        Effect.provideService(Exec, exec),
        Effect.catchCause((cause) => Effect.logWarning('old examples not removed', cause)),
        Effect.forkScoped,
      )

      return Examples.of({
        compare: Effect.fn('Examples.compare')(function* (id, examples) {
          const { projectId } = yield* threads.findThread(id)
          const folder = yield* threads.folderOf({ projectId, threadId: id })
          const cwd = yield* Effect.promise(() => realpath(folder))
          const requests = yield* requestOf(id)
          const [request] = requests
          const then = yield* findFirst(cwd, id, requests).pipe(Effect.provideService(Exec, exec))
          if (request === undefined || then === null)
            return yield* none(
              'the files from before the user’s message were not kept in this folder. It has to be in git.',
            )
          // Or work in another folder would look as if it changed nothing.
          if ((yield* threads.previewRestore(id, then.message)).changes.length === 0)
            return yield* none('nothing has changed in this chat’s folder since the user’s message.')
          const last = kept.get(id)
          const agreed = new Set(last?.request === request ? last.agreed : [])
          if ((yield* permissionOf(id)) !== 'full' && !examples.every(({ command }) => agreed.has(command))) {
            const answer = yield* threads.askUser(id, {
              title:
                examples.length === 1
                  ? 'Run an example, before and now?'
                  : `Run ${examples.length} examples, before and now?`,
              detail: examples.map(({ command, label }) => `# ${label}\n${command}`).join('\n\n'),
              reason:
                'On the files from before your message and on those now, and again when the turn ends. Without network, and they can only write to a temporary folder.',
            })
            if (answer !== 'accept') return answer
            for (const { command } of examples) agreed.add(command)
          }
          kept.delete(id)
          const { examples: fit, ...compared } = yield* run(cwd, compareIn(cwd, then, examples))
          kept.set(id, { request, cwd, examples: fit, agreed })
          return compared
        }),
        show: Effect.fn('Examples.show')(function* (id) {
          const last = kept.get(id)
          if (!last || last.examples.length === 0) return
          const { state } = yield* threads.findThread(id)
          if (state._tag !== 'Idle' || (yield* threads.isHalted(id))) return
          const mayRun =
            (yield* permissionOf(id)) === 'full' || last.examples.every(({ command }) => last.agreed.has(command))
          if ((yield* requestOf(id))[0] !== last.request || !mayRun || !existsSync(last.cwd)) return
          const rows = yield* run(last.cwd, again(last))
          if (rows.length === 0 || isActive((yield* threads.findThread(id)).state)) return
          kept.delete(id)
          yield* threads.putItem(id, {
            id: ItemId.make(randomUUID()),
            status: 'completed',
            content: { _tag: 'Examples', rows },
          })
        }),
      })
    }),
  )
}
