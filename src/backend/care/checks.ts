import { randomUUID } from 'node:crypto'
import { Cause, Effect, FiberMap, Option, Queue, Semaphore, Stream } from 'effect'
import { type Item, ItemId, isActive, type ThreadId } from '../../shared/domain.ts'
import { failureAsText } from '../../shared/failure.ts'
import { within } from '../awakeTime.ts'
import { Exec } from '../Exec.ts'
import { readBranch, readRemotes } from '../github/branch.ts'
import { type Env, LoginEnv } from '../LoginEnv.ts'
import { type Finished, Threads } from '../Threads.ts'
import { isFromFork } from '../worktrees/head.ts'
import { Ports } from '../worktrees/Ports.ts'
import type { CareStore } from './CareStore.ts'
import { afterFailure, wasFixing } from './fixing.ts'

const MINUTES = 15
/** Of what it prints. The transcript keeps less. */
const MAX_OUTPUT = 200_000
const STRANGE = 'From a fork: the check doesn’t run by itself.'
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what colours are made of.
const plain = (text: string) => text.replace(/\u001B\[[\d;?]*[A-Za-z]/g, '')

/** Runs a project's check command after the turns that changed files, and hands failures to the agent if asked to. */
export const makeChecks = Effect.fnUntraced(function* (store: CareStore) {
  const threads = yield* Threads
  const exec = yield* Exec
  const login = yield* LoginEnv
  const ports = yield* Ports
  const running = yield* FiberMap.make<ThreadId>()
  /** Since which message a thread's changes are unchecked: a check gives way to the next turn. */
  const owed = new Map<ThreadId, ItemId>()
  /** So that two chats in one folder never check it at the same time. */
  const folders = new Map<string, Semaphore.Semaphore>()
  const turnOf = (folder: string) => {
    const turn = folders.get(folder) ?? Semaphore.makeUnsafe(1)
    folders.set(folder, turn)
    return turn
  }

  const itemsOf = (id: ThreadId) =>
    threads.watch(id).pipe(
      Stream.runHead,
      Effect.map((first): ReadonlyArray<Item> => {
        const snapshot = Option.getOrUndefined(first)
        return snapshot?._tag === 'Snapshot' ? snapshot.items : []
      }),
    )

  /**
   * An agent that wakes by itself often only says something, and then the last check still holds, also one that the user
   * stopped.
   */
  const isChecked = Effect.fnUntraced(function* ({ since, threadId }: Finished) {
    if (owed.has(threadId)) return false
    const items = yield* itemsOf(threadId)
    const last = items.findLastIndex(({ content }) => content._tag === 'Check')
    if (last <= items.findIndex(({ id }) => id === since)) return false
    return !items.slice(last).some(({ content }) => /^(FileChange|Command|Subagent)$/.test(content._tag))
  })

  const hasChanged = Effect.fnUntraced(function* ({ since, threadId }: Finished) {
    const changes = yield* Effect.option(threads.previewRestore(threadId, since))
    if (Option.isSome(changes)) return changes.value.length > 0
    // Outside git only the agent can tell.
    const items = yield* itemsOf(threadId)
    return items
      .slice(items.findIndex(({ id }) => id === since))
      .some(({ content, status }) => content._tag === 'FileChange' && status === 'completed')
  })

  /** A stranger's code must not run before anybody has looked at it, as with the setup command. */
  const isStrange = Effect.fnUntraced(
    function* (cwd: string) {
      if (yield* Effect.promise(() => isFromFork(cwd))) return true
      const config = yield* readRemotes(cwd)
      const branch = yield* readBranch(cwd, config, '')
      return branch !== null && branch.pullRequest !== null
    },
    Effect.provideService(Exec, exec),
  )

  const giveUp = (id: ThreadId, why: string) => threads.tell(id, `Stopped fixing: ${why}.`)

  /** Hands a check that failed to the agent, or says why it gives up. False when it did neither. */
  const fix = Effect.fnUntraced(function* (id: ThreadId) {
    const { fixingSince } = store.of(id)
    // Queued messages wait for the user, and would go with it.
    if (fixingSince === null || (yield* threads.findThread(id)).queue.length > 0) return false
    const next = afterFailure(yield* itemsOf(id), fixingSince)
    if (next === null) return false
    if (next._tag === 'GiveUp') yield* giveUp(id, next.why)
    else
      yield* threads.sendTurn(
        id,
        `${failureAsText(`The check \`${next.command}\``, next.output)}\nFix what it found.`,
        [],
        'check',
      )
    return true
  }, Effect.uninterruptible)

  const check = Effect.fnUntraced(function* (threadId: ThreadId, cwd: string, command: string, extra: Env) {
    const id = ItemId.make(randomUUID())
    let said = ''
    const put = (status: Item['status'], more = '') =>
      threads.putItem(threadId, {
        id,
        status,
        content: { _tag: 'Check', command, output: `${plain(said)}${more}` },
      })
    yield* put('running')
    const result = yield* Effect.gen(function* () {
      const heard = yield* Queue.make<string>()
      yield* Stream.fromQueue(heard).pipe(
        Stream.runForEach((text) => threads.appendText(threadId, id, plain(text))),
        Effect.forkScoped,
      )
      // The user's own command line, so it needs their shell.
      const env = yield* login
      return yield* exec.run(env.SHELL ?? '/bin/zsh', ['-c', command], {
        cwd,
        env: extra,
        timeout: (MINUTES + 1) * 60_000,
        onOutput: (text) => {
          said = `${said}${text}`.slice(-MAX_OUTPUT)
          Queue.offerUnsafe(heard, text)
        },
      })
    }).pipe(
      // Ends the listening too: nothing may be added once the check is done.
      Effect.scoped,
      Effect.map(({ code }) => (code === 0 ? ('completed' as const) : ('failed' as const))),
      // Killed, say, or too talkative.
      Effect.catch(({ message }) => {
        said += `\n${message}`
        return Effect.succeed('failed' as const)
      }),
      (checking) => within(Effect.asSome(checking), MINUTES * 60_000, () => Effect.succeedNone),
      Effect.onInterrupt(() => Effect.ignore(put('interrupted'))),
    )
    if (Option.isSome(result)) {
      yield* put(result.value)
      return result.value
    }
    yield* put('interrupted', `\nStopped after ${MINUTES} minutes.`)
    const why = `check took more than ${MINUTES} minutes`
    if (store.of(threadId).fixingSince !== null) yield* giveUp(threadId, `the ${why}`)
    else yield* threads.tell(threadId, `The ${why}.`)
    return 'interrupted'
  })

  /** Ends when a thread works again, or is no longer there to see. */
  const goesOn = (id: ThreadId) =>
    threads.workspace.pipe(
      Stream.filter((workspace) => {
        const thread = workspace.threads.find((other) => other.id === id)
        return !thread || thread.archived || isActive(thread.state)
      }),
      Stream.runHead,
      Effect.as(null),
    )

  const afterTurn = Effect.fnUntraced(function* (finished: Finished) {
    const { threadId } = finished
    const { projectId } = yield* threads.findThread(threadId)
    const command = store.commandOf(projectId)
    if (command === null || (yield* isChecked(finished))) return
    const cwd = yield* threads.folderOf({ projectId, threadId })
    const outcome = yield* Effect.gen(function* () {
      const since = owed.get(threadId) ?? finished.since
      // First, as finding out takes a while too.
      owed.set(threadId, since)
      // The earlier message may be gone since, with what came after it.
      const changed =
        (yield* hasChanged({ threadId, since })) || (since !== finished.since && (yield* hasChanged(finished)))
      if (changed) {
        if (!(yield* isStrange(cwd))) {
          const env = yield* ports.envOf(projectId, cwd)
          const outcome = yield* threads.workIn(cwd, turnOf(cwd).withPermit(check(threadId, cwd, command, env)))
          owed.delete(threadId)
          return outcome
        }
        owed.delete(threadId)
        const isSaid = ({ content }: Item) => content._tag === 'Notice' && content.text === STRANGE
        if (!(yield* itemsOf(threadId)).some(isSaid))
          yield* threads.putItem(threadId, {
            id: ItemId.make(randomUUID()),
            status: 'completed',
            content: { _tag: 'Notice', text: STRANGE },
          })
        return null
      }
      owed.delete(threadId)
      if (store.of(threadId).fixingSince !== null && wasFixing(yield* itemsOf(threadId)))
        yield* giveUp(threadId, 'the agent changed nothing')
      return null
    }).pipe(Effect.raceFirst(goesOn(threadId)))
    if (outcome !== 'failed') return
    // Its account may be in use by Settings, say.
    const isDealtWith = yield* fix(threadId).pipe(
      Effect.catch((error) => Effect.as(Effect.logWarning('check not handed over', error), false)),
    )
    if (!isDealtWith) yield* threads.markUnread(threadId)
  })

  yield* threads.finished.pipe(
    Stream.runForEach((finished) =>
      FiberMap.run(
        running,
        finished.threadId,
        afterTurn(finished).pipe(
          Effect.catchCause((cause) =>
            // Its folder goes.
            Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning('no check', cause),
          ),
          threads.underway,
        ),
      ),
    ),
    Effect.forkScoped({ startImmediately: true }),
  )

  return {
    itemsOf,
    isChecking: (id: ThreadId) => FiberMap.hasUnsafe(running, id),
    stop: (id: ThreadId) => {
      owed.delete(id)
      return FiberMap.remove(running, id)
    },
    fix,
  }
})
export type Checks = Effect.Success<ReturnType<typeof makeChecks>>
