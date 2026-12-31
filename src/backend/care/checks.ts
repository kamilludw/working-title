import { randomUUID } from 'node:crypto'
import { Cause, Clock, Effect, Exit, FiberMap, Option, Queue, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import { PUSH_IT } from '../../shared/asks.ts'
import {
  type Item,
  ItemId,
  isActive,
  type ProjectId,
  queuesForCheck,
  SCRATCH,
  type ThreadId,
} from '../../shared/domain.ts'
import { failureAsText } from '../../shared/failure.ts'
import { besideSignIn, LATE } from '../../shared/limits.ts'
import { WAITING, WAITING_FOR_CHAT } from '../../shared/transcript.ts'
import { works } from '../Announcements.ts'
import { within } from '../awakeTime.ts'
import { askSignIn, profilesIn } from '../awsSignIn.ts'
import { Exec } from '../Exec.ts'
import { Examples } from '../examples/Examples.ts'
import { findRoot, goneSince, isStill, type SeenFiles, seeFiles } from '../git/checkpoints.ts'
import { unhurried } from '../git/handlers.ts'
import { type Env, FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { Threads, type Work } from '../Threads.ts'
import { Watch } from '../Watch.ts'
import { makeWeekUse } from '../weekUse.ts'
import { Ports } from '../worktrees/Ports.ts'
import { isStrange, seemsStrange } from '../worktrees/repo.ts'
import type { SetUp } from '../worktrees/setUp.ts'
import { makeBugSearch } from './bugSearch.ts'
import type { CareStore } from './CareStore.ts'
import {
  afterFailure,
  askAboutGone,
  fixedIn,
  goneLine,
  isForPullRequest,
  isNamed,
  lastFixing,
  mayBuildOn,
  stoppedLine,
} from './fixing.ts'
import { makeKeepGoing } from './keepGoing.ts'
import { askLeftOut } from './leftOut.ts'
import { makeNews } from './news.ts'
import type { Going } from './rounds.ts'
import { makeSecondAnswers } from './secondAnswers.ts'
import { commandToOffer } from './testCommand.ts'

const MINUTES = 15
/** The longest that a check waits for another chat, whose agent may hang. */
const PATIENCE = 60 * 60_000
/** So many run at once: ten chats that finish together would only slow each other down, until the time is up. */
const AT_ONCE = 2
/** Of what it prints. The transcript keeps less. */
const MAX_OUTPUT = 200_000
const LONG_AGO = 'The last changes are unchecked. That was more than 12 hours ago, so the check didn’t run by itself.'
const STRANGE = 'From a fork: the check doesn’t run by itself.'
/** A stash would take away the files of other chats in the folder too. */
const FIX_IT = `Fix what your changes broke. What failed before them too, leave alone: show that by running it on the old code, in a copy elsewhere and not with \`git stash\`, and name it in your reply.
Don’t delete a file just to make it pass.`
// biome-ignore lint/suspicious/noControlCharactersInRegex: that is what colours are made of.
const plain = (text: string) => text.replace(/\u001B\[[\d;?]*[A-Za-z]/g, '')

/** Runs a project's check command after the turns that changed files, and hands failures to the agent if asked to. */
export const makeChecks = Effect.fnUntraced(function* (store: CareStore, setUp: SetUp) {
  const threads = yield* Threads
  const examples = yield* Examples
  const exec = yield* Exec
  const login = yield* LoginEnv
  const folderEnv = yield* FolderEnv
  const ports = yield* Ports
  const watch = yield* Watch
  /** By folder: its last check if that passed, and what files it saw. Not saved: to say nothing is always right. */
  const passed = yield* SubscriptionRef.make<
    ReadonlyMap<string, Pick<SeenFiles, 'commit' | 'root'> & { readonly command: string }>
  >(new Map())
  const running = yield* FiberMap.make<ThreadId>()
  /** Null once there is nothing left to check. */
  const owe = (id: ThreadId, owedSince: ItemId | null) =>
    Effect.suspend(() => (store.of(id).owedSince === owedSince ? Effect.void : store.save(id, { owedSince }))).pipe(
      Effect.uninterruptible,
    )
  const slots = Semaphore.makeUnsafe(AT_ONCE)
  /** So that two chats in one folder never check it at the same time, nor one before the other has got what failed. */
  const folders = new Map<string, Semaphore.Semaphore>()
  const turnOf = (folder: string) => {
    const turn = folders.get(folder) ?? Semaphore.makeUnsafe(1)
    folders.set(folder, turn)
    return turn
  }

  // The user switched it on for the check of the project that it leaves.
  yield* threads.beforeLeaving((id, what) =>
    what === 'project' ? store.save(id, { fixingSince: null, owedSince: null }) : Effect.void,
  )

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
  const isChecked = Effect.fnUntraced(function* ({ since, threadId }: Work) {
    if (store.of(threadId).owedSince !== null) return false
    const items = yield* itemsOf(threadId)
    const last = items.findLastIndex(({ content }) => content._tag === 'Check')
    if (last <= items.findIndex(({ id }) => id === since)) return false
    return !items.slice(last).some(({ content }) => /^(FileChange|Command|Subagent|Workflow)$/.test(content._tag))
  })

  const hasChanged = Effect.fnUntraced(function* ({ since, threadId }: Work) {
    const preview = yield* Effect.option(threads.previewRestore(threadId, since))
    if (Option.isSome(preview)) return preview.value.changes.length > 0
    const { projectId } = yield* threads.findThread(threadId)
    const cwd = yield* threads.folderOf({ projectId, threadId })
    // Of another folder, say, when the agent went to a worktree. Outside git, a check after every command is too much.
    const isInGit = (yield* findRoot(cwd).pipe(Effect.provideService(Exec, exec))) !== null
    const items = yield* itemsOf(threadId)
    return items
      .slice(items.findIndex(({ id }) => id === since))
      .some(
        ({ content, status }) =>
          (content._tag === 'FileChange' && status === 'completed') ||
          (isInGit && /^(Command|Subagent|Workflow)$/.test(content._tag)),
      )
  })

  const giveUp = (id: ThreadId, why: string) => threads.tell(id, stoppedLine(why), { waits: true })

  const send = (id: ThreadId, items: ReadonlyArray<Item>, text: string, by: 'check' | 'gone', since: number) => {
    // Or the pull request would never get what mends it.
    const isPushed = store.of(id).pullRequest?.since != null && isForPullRequest(items)
    return threads.sendTurn(id, isPushed ? `${text}\n\n${PUSH_IT}` : text, [], by, undefined, since)
  }

  /** Whether queued messages wait for the user, and would go with whatever is sent. */
  const waitsForUser = (id: ThreadId) =>
    Effect.map(threads.findThread(id), ({ queue, state }) => besideSignIn(queue).length > 0 && !queuesForCheck(state))

  /** Hands a check that failed to the agent, or says why it gives up. False when it did neither. */
  const fix = Effect.fnUntraced(function* (id: ThreadId) {
    const { fixingSince } = store.of(id)
    if (fixingSince === null || (yield* waitsForUser(id))) return false
    const items = yield* itemsOf(id)
    const next = afterFailure(items, fixingSince)
    if (next === null) return false
    if (next._tag === 'GiveUp') yield* giveUp(id, next.why)
    else {
      const failure = failureAsText(`The check \`${next.command}\``, next.output)
      yield* send(id, items, `${failure}\n${FIX_IT}`, 'check', fixingSince)
    }
    return true
  }, Effect.uninterruptible)

  /** A check can pass because what it failed on is gone. Asks the agent about that once, then only says so. */
  const lookForGone = Effect.fnUntraced(function* (id: ThreadId, cwd: string) {
    const { fixingSince } = store.of(id)
    if (fixingSince === null || (yield* threads.isHalted(id))) return
    const items = yield* itemsOf(id)
    const fixed = fixedIn(items, fixingSince)
    if (fixed === null) return
    const all = yield* goneSince(cwd, id, fixed.first).pipe(Effect.provideService(Exec, exec))
    const gone = all.filter((path) => isNamed(path, fixed.printed))
    if (gone.length === 0) return
    const say = threads.tell(id, goneLine(gone))
    const mayAsk = Effect.map(waitsForUser(id), (waits) => !fixed.isAsked && !waits)
    yield* Effect.uninterruptible(
      Effect.flatMap(mayAsk, (may) =>
        may ? Effect.catch(send(id, items, askAboutGone(gone), 'gone', fixingSince), () => say) : say,
      ),
    )
  })

  /** Once per chat. */
  const tellStrange = Effect.fnUntraced(function* (id: ThreadId) {
    const isSaid = ({ content }: Item) => content._tag === 'Notice' && content.text === STRANGE
    if ((yield* itemsOf(id)).some(isSaid)) return
    yield* threads.putItem(id, {
      id: ItemId.make(randomUUID()),
      status: 'completed',
      content: { _tag: 'Notice', text: STRANGE },
    })
  })

  /** Has the folder to itself for as long as the scope is open. `none`: there is nothing to run after all. */
  const check = Effect.fnUntraced(function* (
    threadId: ThreadId,
    projectId: ProjectId,
    cwd: string,
    atFirst: string,
    extra: Env,
  ) {
    let command = atFirst
    const id = ItemId.make(randomUUID())
    let said = ''
    const put = (status: Item['status'], more = '') =>
      threads.putItem(threadId, {
        id,
        status,
        content: { _tag: 'Check', command, output: `${plain(said)}${more}` },
      })
    const run = Effect.gen(function* () {
      // The user can have changed or removed it during the wait.
      const wanted = store.commandOf(projectId)
      if (wanted === null) return 'none' as const
      command = wanted
      yield* put('running')
      yield* SubscriptionRef.update(passed, (all) => new Map([...all].filter(([folder]) => folder !== cwd)))
      const seen = yield* seeFiles(cwd).pipe(
        Effect.provideService(Exec, exec),
        Effect.orElseSucceed(() => null),
      )
      const heard = yield* Queue.make<string>()
      yield* Stream.fromQueue(heard).pipe(
        Stream.runForEach((text) => threads.appendText(threadId, id, plain(text))),
        Effect.forkScoped,
      )
      // The user's own command line, so it needs their shell.
      const env = yield* login
      // The branch can have changed during any wait before this, also while the shell starts.
      const isTheirs = seemsStrange(cwd).pipe(Effect.provideService(Exec, exec))
      if (yield* isTheirs) return 'strange' as const
      const chosen = yield* folderEnv(cwd)
      if (yield* isTheirs) return 'strange' as const
      const { code } = yield* exec.run(env.SHELL ?? '/bin/zsh', ['-c', command], {
        cwd,
        env: { ...chosen, ...extra },
        timeout: (MINUTES + 1) * 60_000,
        onOutput: (text) => {
          said = `${said}${text}`.slice(-MAX_OUTPUT)
          Queue.offerUnsafe(heard, text)
        },
      })
      if (code !== 0) return 'failed' as const
      // Written during the check, also by the check itself: nobody knows which of them it saw.
      if (seen && (yield* Effect.orElseSucceed(seen.isUntouched.pipe(Effect.provideService(Exec, exec)), () => false)))
        yield* SubscriptionRef.update(passed, (all) => new Map(all).set(cwd, { ...seen, command }))
      return 'completed' as const
    }).pipe(
      // Ends the listening too: nothing may be added once the check is done.
      Effect.scoped,
      // Killed, say, or too talkative.
      Effect.catch(({ message }) => {
        said += `\n${message}`
        return Effect.succeed('failed' as const)
      }),
      (checking) => within(Effect.asSome(checking), MINUTES * 60_000, () => Effect.succeedNone),
    )
    const takeTurn = Effect.gen(function* () {
      const turn = turnOf(cwd)
      const isTaken = yield* Effect.acquireRelease(turn.takeIfAvailable(1), (is) =>
        is ? turn.release(1) : Effect.void,
      )
      if (isTaken) return
      yield* put('running', WAITING_FOR_CHAT)
      yield* turn.takeScoped(1)
    })
    // Or the agent would be sent after what another one is in the middle of.
    const untilAlone = threads.workspace.pipe(
      Stream.map((workspace) =>
        workspace.threads.filter((other) => other.id !== threadId && isActive(other.state) && works(other)),
      ),
      Stream.changesWith((a, b) => a.map((one) => one.id).join() === b.map((one) => one.id).join()),
      Stream.mapEffect((atWork) => threads.findBeside(cwd, atWork)),
      Stream.takeWhile((other) => other !== null),
      Stream.runForEach(() => put('running', WAITING_FOR_CHAT)),
    )
    const result = yield* takeTurn.pipe(
      Effect.andThen(within(untilAlone, PATIENCE, () => Effect.void)),
      Effect.andThen(slots.withPermitsIfAvailable(1)(run)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.andThen(put('running', WAITING), slots.withPermit(run)),
          onSome: Effect.succeed,
        }),
      ),
      Effect.onInterrupt(() => Effect.ignore(put('interrupted'))),
    )
    if (Option.isSome(result)) {
      if (result.value === 'strange' || result.value === 'none') {
        yield* put('interrupted')
        if (result.value === 'strange') yield* tellStrange(threadId)
        return 'none'
      }
      yield* put(result.value)
      return result.value
    }
    yield* put('interrupted', `\nStopped after ${MINUTES} minutes.`)
    const why = `check took more than ${MINUTES} minutes`
    if (store.of(threadId).fixingSince !== null) yield* giveUp(threadId, `the ${why}`)
    else yield* threads.tell(threadId, `The ${why}.`, { waits: true })
    return 'interrupted'
  })

  /** Ends when a thread works again, or is no longer there to see. */
  const goesOn = (id: ThreadId) =>
    threads.workspace.pipe(
      Stream.mapEffect((workspace) => {
        const thread = workspace.threads.find((other) => other.id === id)
        if (!thread || isActive(thread.state)) return Effect.succeed('left' as const)
        if (!thread.archived) return Effect.succeed('here' as const)
        return Effect.map(threads.isLeaving(id), (is) => (is ? 'left' : 'archived'))
      }),
      Stream.filter((where) => where !== 'here'),
      Stream.runHead,
      Effect.map(Option.getOrNull),
    )

  /** Whether what is queued may go on. */
  const afterTurn = Effect.fnUntraced(function* (finished: Work) {
    const { threadId } = finished
    const { projectId } = yield* threads.findThread(threadId)
    const command = store.commandOf(projectId)
    if (command === null) return yield* Effect.as(owe(threadId, null), true)
    if (yield* isChecked(finished)) return mayBuildOn(yield* itemsOf(threadId))
    const cwd = yield* threads.folderOf({ projectId, threadId })
    const turn = yield* Effect.scope
    const outcome = yield* Effect.gen(function* () {
      const since = store.of(threadId).owedSince ?? finished.since
      // First, as finding out takes a while too.
      yield* owe(threadId, since)
      // The earlier message may be gone since, with what came after it.
      const changed =
        (yield* hasChanged({ threadId, since })) || (since !== finished.since && (yield* hasChanged(finished)))
      if (changed) {
        // A stranger's code must not run before anybody has looked at it, as with the setup command.
        if (!(yield* isStrange(cwd).pipe(Effect.provideService(Exec, exec)))) {
          const env = yield* ports.envOf(projectId, cwd)
          const outcome = yield* threads.workIn(
            cwd,
            check(threadId, projectId, cwd, command, env).pipe(Effect.provideService(Scope.Scope, turn)),
          )
          yield* owe(threadId, null)
          if (outcome === 'completed') yield* lookForGone(threadId, cwd)
          return outcome
        }
        yield* owe(threadId, null)
        yield* tellStrange(threadId)
        return 'none'
      }
      yield* owe(threadId, null)
      const items = yield* itemsOf(threadId)
      const fixing = store.of(threadId).fixingSince === null ? null : lastFixing(items)
      if (fixing === 'check') {
        yield* giveUp(threadId, 'the agent changed nothing')
        return 'interrupted'
      }
      // It only said why.
      if (fixing === 'gone') yield* lookForGone(threadId, cwd)
      return mayBuildOn(items) ? 'none' : 'interrupted'
    }).pipe(Effect.raceFirst(goesOn(threadId)))
    // Whoever archives it is done with it. Otherwise it stays due, also when its deletion may be undone.
    if (outcome === 'archived') yield* owe(threadId, null)
    if (outcome !== 'failed') return outcome === 'completed' || outcome === 'none'
    const isDealtWith =
      !(yield* threads.isHalted(threadId)) &&
      (yield* fix(threadId).pipe(
        // Its account may be in use by Settings, say.
        Effect.catch((error) => Effect.as(Effect.logWarning('check not handed over', error), false)),
      ))
    if (!isDealtWith) yield* threads.markUnread(threadId)
    return false
  }, Effect.scoped)

  const isRunning = (id: ThreadId) => FiberMap.hasUnsafe(running, id)
  const weekUse = yield* makeWeekUse
  const lookForBug = yield* makeBugSearch(store, setUp, itemsOf, weekUse)
  /** Apart from `running` too. */
  const searching = yield* FiberMap.make<ThreadId>()
  const search = (id: ThreadId, going: Going) =>
    FiberMap.run(
      searching,
      id,
      Effect.flatMap(threads.findThread(id), ({ projectId }) => threads.folderOf({ projectId, threadId: id })).pipe(
        Effect.flatMap((cwd) => threads.workIn(cwd, Effect.scoped(lookForBug(id, going)))),
        Effect.raceFirst(goesOn(id)),
        Effect.catchCause((cause) => Effect.logWarning('no search for a bug', cause)),
        threads.underway,
      ),
    )
  const keepGoing = yield* makeKeepGoing(store, {
    hasChanged,
    isChecking: isRunning,
    itemsOf,
    weekUse,
    whenDone: search,
  })
  const isTended = (id: ThreadId) => {
    const { fixingSince, going, pullRequest } = store.of(id)
    return fixingSince !== null || going !== null || pullRequest?.since != null
  }
  const news = yield* makeNews({ goesOn, isTended, itemsOf })
  const seconds = yield* makeSecondAnswers(itemsOf)
  /** Before `news`, which would put away a chat that has nothing more to do. */
  const waitForSignIn = Effect.fnUntraced(
    function* ({ since, threadId }: Work) {
      if (!(yield* threads.isAlone(threadId))) return
      const items = yield* itemsOf(threadId)
      const turn = items.slice(items.findLastIndex(({ id }) => id === since))
      const [asked] = turn
      // Once, or it could go on like that for as long as a sign-in lasts.
      if (asked?.content._tag === 'UserMessage' && asked.content.by === 'signIn') return
      for (const profile of profilesIn(turn))
        if ((yield* askSignIn(profile)) === 'expired') return yield* threads.continueAfterSignIn(threadId, profile)
    },
    Effect.provideService(Exec, exec),
    Effect.catchCause((cause) => Effect.logWarning('a chat will not wait for a sign-in', cause)),
  )
  /** Once all that followed a turn is over. */
  const goOnOrSettle = (id: ThreadId, stopped = false, failed = false) =>
    Effect.tap(keepGoing.afterTurn(id, failed), (waits) => (waits ? Effect.void : threads.settle(id, stopped)))
  /** Offers the project the tests that its agent just ran as its check. */
  const offerCheck = Effect.fnUntraced(function* (finished: Work) {
    const { since, threadId } = finished
    const { projectId, state } = yield* threads.findThread(threadId)
    if (projectId === SCRATCH || state._tag !== 'Idle' || !store.mayOffer(threadId, projectId)) return
    const cwd = yield* threads.folderOf({ projectId, threadId })
    const items = yield* itemsOf(threadId)
    const command = commandToOffer(items.slice(items.findIndex(({ id }) => id === since)), cwd)
    const after = items.findLast(({ content }) => content._tag === 'UserMessage')
    if (command === null || !after || !(yield* hasChanged(finished))) return
    // Nothing would run there.
    if (yield* isStrange(cwd).pipe(Effect.provideService(Exec, exec))) return
    yield* store.offer(threadId, { projectId, command, after: after.id })
  })
  /** Apart from `running`, as the chat is done: whoever starts something in it needn't wait. */
  const asking = yield* FiberMap.make<ThreadId>()
  const addToReply = (finished: Work) => {
    const id = finished.threadId
    return FiberMap.run(
      asking,
      id,
      offerCheck(finished).pipe(
        Effect.catchCause((cause) => Effect.logWarning('no check offered', cause)),
        Effect.andThen(examples.show(id)),
        Effect.catchCause((cause) => Effect.logWarning('no examples of a change', cause)),
        Effect.andThen(askLeftOut(threads, id, { hasChanged, itemsOf })),
        Effect.raceFirst(goesOn(id)),
        Effect.catchCause((cause) => Effect.logWarning('not asked what a reply left out', cause)),
        threads.underway,
      ),
    )
  }

  const sayWhyQueued = (id: ThreadId) =>
    threads.findThread(id).pipe(
      Effect.flatMap(({ queue }) =>
        besideSignIn(queue).length > 0
          ? threads.tell(id, 'The check could not run, so what is queued waits.', { waits: true })
          : Effect.void,
      ),
      Effect.ignore,
    )
  const start = (finished: Work) =>
    FiberMap.run(
      running,
      finished.threadId,
      afterTurn(finished).pipe(
        Effect.catchCause((cause) =>
          // Its folder goes, and with it what there was to check. A quit doesn't get here.
          (Cause.hasInterruptsOnly(cause)
            ? owe(finished.threadId, null)
            : Effect.andThen(Effect.logWarning('no check', cause), sayWhyQueued(finished.threadId))
          ).pipe(Effect.as(false)),
        ),
        Effect.flatMap((mayGo) => threads.afterCheck(finished.threadId, mayGo)),
        // Whatever came of it. Not when it gives way to the next one, nor at a quit.
        Effect.exit,
        Effect.flatMap((exit) =>
          Exit.isSuccess(exit) && exit.value
            ? Effect.void
            : // Before anybody hears of it, as this may put the chat away.
              waitForSignIn(finished).pipe(
                Effect.andThen(news.afterTurn(finished.threadId, 'done')),
                Effect.andThen(seconds.afterTurn(finished.threadId)),
                Effect.andThen(goOnOrSettle(finished.threadId)),
                Effect.tap((waits) => (waits ? Effect.void : addToReply(finished))),
              ),
        ),
        threads.underway,
      ),
    )
  /** What was left half done may well fail, so it is checked with what comes next. */
  const oweLater = Effect.fnUntraced(
    function* (work: Work) {
      const { since, threadId } = work
      const { projectId } = yield* threads.findThread(threadId)
      if (store.commandOf(projectId) === null || store.of(threadId).owedSince !== null) return
      if (yield* isChecked(work)) return
      // First, as finding out takes a while. It can't wait: later the changes may be somebody else's.
      yield* owe(threadId, since)
      if (!(yield* hasChanged(work))) yield* owe(threadId, null)
    },
    Effect.catchCause((cause) => Effect.logWarning('no check later', cause)),
    threads.underway,
  )
  // Before what an unfinished turn owes joins it: that is for after the next turn.
  const due = store.owing()
  // One by one, so that the next turn of a thread finds what the one before it owes.
  yield* threads.finished.pipe(
    Stream.map((finished) =>
      finished.ended === 'done'
        ? Effect.asVoid(start(finished))
        : oweLater(finished).pipe(
            Effect.andThen(news.afterTurn(finished.threadId, finished.ended)),
            Effect.andThen(goOnOrSettle(finished.threadId, false, finished.ended === 'failed')),
            Effect.asVoid,
          ),
    ),
    // Those that are kept going wait a moment after a start.
    Stream.merge(Stream.fromIterable(threads.unfinished.map(oweLater))),
    Stream.runForEach((follow) => follow),
    Effect.forkScoped({ startImmediately: true }),
  )
  // Once somebody listens. While its agent gets what fails, only the check can tell that a thread is done.
  const isFixing: Parameters<typeof threads.decideBy>[2] = ({ id, projectId }) =>
    store.of(id).fixingSince !== null && store.commandOf(projectId) !== null
  yield* threads.decideBy(
    (thread) => keepGoing.decides(thread) || news.decides(thread) || seconds.decides(thread) || isFixing(thread),
    (thread) => keepGoing.triesAgain(thread) || news.mayBeKnown(thread),
    isFixing,
    keepGoing.decides,
  )

  /** What was still due when the app quit. Not in the middle of a turn that has yet to go on: then it runs after that. */
  const goOn = Effect.fnUntraced(function* ({ since, threadId }: Work) {
    const { archived, projectId, state } = yield* threads.findThread(threadId)
    if (archived || store.commandOf(projectId) === null) return yield* owe(threadId, null)
    if (state._tag !== 'Idle' || (yield* threads.isHalted(threadId))) return
    // It may come back, say with a disk.
    if (Option.isNone(yield* Effect.option(threads.folderOf({ projectId, threadId })))) return
    const begun = (yield* itemsOf(threadId)).findLast(({ content }) => /^(UserMessage|Check)$/.test(content._tag))
    if ((yield* Clock.currentTimeMillis) - (begun?.at ?? 0) <= LATE) {
      if (store.of(threadId).fixingSince !== null) yield* threads.unsettle(threadId, true)
      return yield* start({ threadId, since })
    }
    yield* owe(threadId, null)
    yield* threads.tell(threadId, LONG_AGO)
  })
  for (const owed of due)
    yield* goOn(owed).pipe(Effect.catchCause((cause) => Effect.logWarning('a check did not go on', cause)))

  return {
    itemsOf,
    isChecking: isRunning,
    keepGoing: keepGoing.set,
    seconds,
    stop: (id: ThreadId) =>
      Effect.andThen(FiberMap.remove(running, id), owe(id, null)).pipe(
        Effect.ensuring(
          news.seen(id).pipe(Effect.andThen(seconds.afterTurn(id)), Effect.andThen(goOnOrSettle(id, true))),
        ),
      ),
    stopSearch: (id: ThreadId) => FiberMap.remove(searching, id),
    fix,
    /** The command that passed in a folder, for as long as the files are exactly those that it saw. Otherwise null. */
    watchPassed: (folder: string) =>
      SubscriptionRef.changes(passed).pipe(
        Stream.map((all) => all.get(folder)),
        Stream.changes,
        Stream.switchMap((last) => {
          if (!last) return Stream.succeed(null)
          const read = unhurried(
            isStill(last).pipe(
              Effect.provideService(Exec, exec),
              Effect.orElseSucceed(() => false),
              Effect.map((is) => (is ? last.command : null)),
            ),
          )
          return Stream.mapEffect(watch.changes(last.root), () => read)
        }),
        Stream.changes,
      ),
  }
})
export type Checks = Effect.Success<ReturnType<typeof makeChecks>>
