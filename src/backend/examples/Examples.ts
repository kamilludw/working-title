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
/** What a pull request waits for its examples, in milliseconds, and how many it has. */
const PATIENCE = 60_000
export const MOST = 12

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

/** What came of one. */
type Tried =
  | { readonly example: Example; readonly why: string; readonly row?: undefined }
  | { readonly example: Example; readonly row: ExampleRow; readonly why?: undefined }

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
    /** The newest that ran in a chat, each command once. */
    readonly recent: (id: ThreadId) => Effect.Effect<ReadonlyArray<Example>, Rejected>
    /**
     * Runs them on two commits, and leaves out what fails on either. Before one that never ran in this chat the user is
     * asked, as in `compare`.
     */
    readonly onCommits: (
      id: ThreadId,
      examples: ReadonlyArray<Example>,
      commits: { readonly before: string; readonly now: string },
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
      /** What the user agreed to for a pull request, which no table has. */
      const agreedTo = new Map<ThreadId, ReadonlySet<string>>()
      const turn = yield* Semaphore.make(1)

      /** Ends with the app at the latest, which then waits until nothing is left of it. */
      const run = <A, E>(cwd: string, work: Effect.Effect<A, E, Exec>) =>
        Effect.gen(function* () {
          const working = yield* threads
            .workIn(cwd, turn.withPermit(Effect.provideService(work, Exec, exec)))
            .pipe(Effect.forkIn(scope))
          return yield* Fiber.join(working).pipe(Effect.onInterrupt(() => Fiber.interrupt(working)))
        })

      const itemsOf = Effect.fnUntraced(function* (id: ThreadId): Effect.fn.Return<ReadonlyArray<Item>, Rejected> {
        const first = Option.getOrUndefined(yield* Stream.runHead(threads.watch(id)))
        return first?._tag === 'Snapshot' ? first.items : []
      })
      const requestOf = (id: ThreadId) => Effect.map(itemsOf(id), (items) => items.reduce(asking, [])[0] ?? [])
      /** All that ran in a chat, the newest first. Those of this turn have no table yet. */
      const ranIn = Effect.fnUntraced(function* (id: ThreadId) {
        const tables = (yield* itemsOf(id)).flatMap(({ content }) =>
          content._tag === 'Examples' ? [content.rows] : [],
        )
        const shown = tables
          .toReversed()
          .flat()
          .flatMap(({ command, label }) => (command === undefined ? [] : [{ label, command }]))
        return [...(kept.get(id)?.examples ?? []), ...shown]
      })
      const permissionOf = (id: ThreadId) => Effect.map(threads.findThread(id), ({ permission }) => permission)

      const ask = (id: ThreadId, examples: ReadonlyArray<Example>, where: string) =>
        threads.askUser(id, {
          title:
            examples.length === 1
              ? 'Run an example, before and now?'
              : `Run ${examples.length} examples, before and now?`,
          detail: examples.map(({ command, label }) => `# ${label}\n${command}`).join('\n\n'),
          reason: `${where} Without network, and they can only write to a temporary folder.`,
        })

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
        then: Pick<Checkpoint, 'commit' | 'root'>,
        examples: ReadonlyArray<Example>,
        /** A commit in place of the files as they are. */
        instead: string | null = null,
      ): Effect.fn.Return<Compared & Pick<Kept, 'examples'>, Rejected, Exec> {
        const end = performance.now() + PATIENCE
        return yield* Effect.gen(function* () {
          const env = yield* envIn(cwd)
          const root = yield* Effect.promise(() => realpath(then.root))
          const folder = yield* makeFolder
          const libraries = yield* findLibraries(root)
          const lay = Effect.fnUntraced(function* (name: string, commit: string) {
            const side = join(folder, name)
            yield* Effect.promise(() => mkdir(side))
            yield* layOut({ commit, root }, libraries, side)
            const closed = { folder: root, but: libraries.map((path) => join(root, path)) }
            return { cwd: join(side, relative(root, cwd)), root: side, closed } satisfies Side
          })
          const before = yield* lay('old', then.commit)
          const now: Side = instead === null ? { cwd, root, closed: null } : yield* lay('new', instead)
          if (!existsSync(before.cwd)) return yield* none('this folder wasn’t there before.')
          const all = yield* Effect.forEach(
            examples,
            Effect.fnUntraced(
              function* (example, at): Effect.fn.Return<Tried, never, Exec> {
                const on = (side: Side, name: string) => runIn(side, example.command, env, join(folder, `${name}${at}`))
                const first = yield* on(before, 'a')
                // Not again after a failure: nothing can come of it.
                const was = beforeOf(first, first._tag === 'Printed' ? yield* on(before, 'b') : first)
                if (was.text === undefined) return { example, why: was.why }
                const ran = yield* on(now, 'c')
                const is = nowOf(ran)
                if (is === null) return { example, why: `${ran._tag === 'Unfit' && ran.why}, on the files now` }
                if (instead !== null && typeof is !== 'string') return { example, why: `fails now: ${is.fails}` }
                return { example, row: { label: example.label, before: was.text, now: is } }
              },
              (trying, example) =>
                instead === null
                  ? trying
                  : Effect.timeoutOrElse(trying, {
                      duration: Math.max(0, end - performance.now()),
                      orElse: () => Effect.succeed<Tried>({ example, why: 'not done within a minute' }),
                    }),
            ),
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
              return now === null ? [] : [{ label, before, now, command }]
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
            const answer = yield* ask(
              id,
              examples,
              'On the files from before your message and on those now, and again when the turn ends.',
            )
            if (answer !== 'accept') return answer
            for (const { command } of examples) agreed.add(command)
          }
          kept.delete(id)
          const { examples: fit, ...compared } = yield* run(cwd, compareIn(cwd, then, examples))
          kept.set(id, { request, cwd, examples: fit, agreed })
          return compared
        }),
        recent: (id) =>
          Effect.map(ranIn(id), (all) =>
            all.filter((it, at) => all.findIndex(({ command }) => command === it.command) === at).slice(0, MOST),
          ),
        onCommits: Effect.fn('Examples.onCommits')(function* (id, examples, { before, now }) {
          const { projectId } = yield* threads.findThread(id)
          const folder = yield* threads.folderOf({ projectId, threadId: id })
          const cwd = yield* Effect.promise(() => realpath(folder))
          const root = (yield* findRoot(cwd).pipe(Effect.provideService(Exec, exec))) ?? cwd
          const ran = new Set([...(yield* ranIn(id)).map(({ command }) => command), ...(agreedTo.get(id) ?? [])])
          const added = examples.filter(({ command }) => !ran.has(command))
          if (added.length > 0 && (yield* permissionOf(id)) !== 'full') {
            const answer = yield* ask(
              id,
              added,
              'On the files where the branch began and on its last commit, for the description of a pull request.',
            )
            if (answer !== 'accept') return answer
            agreedTo.set(id, new Set([...(agreedTo.get(id) ?? []), ...added.map(({ command }) => command)]))
          }
          const { leftOut, rows } = yield* run(cwd, compareIn(cwd, { commit: before, root }, examples, now))
          return { rows, leftOut }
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
