import { join } from 'node:path'
import { BrowserWorkerRunner } from '@effect/platform-browser'
import { NodeServices } from '@effect/platform-node'
import { Cause, Effect, Layer, Logger, ManagedRuntime } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { RpcMiddleware, RpcServer } from 'effect/rpc'
import type { MessagePortMain } from 'electron'
import { DISK_FULL } from '../shared/host.ts'
import { appendToLog, logFileIn } from '../shared/logFile.ts'
import { BackendRpc } from '../shared/rpc.ts'
import { Accounts } from './Accounts.ts'
import { AgentProcesses } from './AgentProcesses.ts'
import * as Announcements from './Announcements.ts'
import { agentTools } from './appTools/followUp.ts'
import { layer as appTools } from './appTools/layer.ts'
import { attentionHandlers } from './attentionHandlers.ts'
import { bringInHandlers } from './bringIn/handlers.ts'
import { Continuations } from './Continuations.ts'
import { careHandlers } from './care/handlers.ts'
import * as ClaudeDriver from './claude/ClaudeDriver.ts'
import * as CodexDriver from './codex/CodexDriver.ts'
import { findRuntime } from './codex/localModels.ts'
import { contextHandlers } from './context/handlers.ts'
import { DailyBackup } from './DailyBackup.ts'
import { Desktop } from './Desktop.ts'
import { Drivers } from './Driver.ts'
import { draftHandlers } from './draft/handlers.ts'
import { makeNamer } from './draft/nameChat.ts'
import { Exec } from './Exec.ts'
import { Examples } from './examples/Examples.ts'
import { FollowUps } from './FollowUps.ts'
import * as fakeDriver from './fakeDriver.ts'
import { filesHandlers } from './files/files.ts'
import { Watcher } from './files/Watcher.ts'
import { branchHandlers } from './git/branchHandlers.ts'
import { gitHandlers } from './git/handlers.ts'
import { historyHandlers } from './git/historyHandlers.ts'
import { slowGitHandlers } from './git/slowHandlers.ts'
import { versionHandlers } from './git/versions.ts'
import { gitHubHandlers } from './github/handlers.ts'
import { healthHandlers } from './health.ts'
import { Images } from './Images.ts'
import { KeepConversations } from './keepConversations.ts'
import { type Env, LoginEnv } from './LoginEnv.ts'
import { Lookouts } from './Lookouts.ts'
import { languageHandlers } from './language/handlers.ts'
import { describeError, makeLogger } from './log.ts'
import { Memory } from './Memory.ts'
import { neverRunHandlers } from './neverRun.ts'
import { overviewHandlers } from './overview/handlers.ts'
import { Preferences } from './Preferences.ts'
import { readProjectContext } from './projectContext.ts'
import { reportHandlers } from './report.ts'
import { Schedules } from './Schedules.ts'
import { SetAsides } from './SetAsides.ts'
import { Shortening } from './Shortening.ts'
import { hadNoRoom, Store, whyFailed } from './Store.ts'
import { scratchHandlers } from './scratch.ts'
import { layer as sleeps } from './sleeps.ts'
import { startHandlers } from './start/handlers.ts'
import { Threads } from './Threads.ts'
import { terminalHandlers } from './terminal/terminals.ts'
import { ticketHandlers } from './tickets.ts'
import { usageHandlers } from './usageHandlers.ts'
import { Watch } from './Watch.ts'
import { worktreeHandlers } from './worktrees/handlers.ts'
import { makeSetUp } from './worktrees/setUp.ts'

const [dataDir, driver] = process.argv.slice(2)
if (!dataDir) throw new Error('missing data directory')
const log = (text: string) => appendToLog(logFileIn(dataDir), text)
// Node would only print it, where nobody looks in the packaged app.
process.on('uncaughtException', (error) => {
  console.error(error)
  log(`uncaught ${describeError(error)}`)
  process.exit(1)
})
// Electron only prints these too, and goes on.
process.on('unhandledRejection', (error) => {
  console.error(error)
  log(`unhandled ${describeError(error)}`)
})

/** Electron's Node-side port has the web `MessagePort`'s behaviour but an EventEmitter's interface. */
const toWebPort = (port: MessagePortMain) => {
  const listeners = new Set<(event: { data: unknown }) => void>()
  const deliver = (data: unknown) => {
    for (const listener of listeners) listener({ data })
  }
  port.on('message', ({ data }) => deliver(data))
  // `[1]` is what a web worker client sends on close; a closed or reloaded window can't send it.
  port.on('close', () => deliver([1]))
  return {
    addEventListener: (type: string, listener: (event: { data: unknown }) => void) => {
      if (type === 'message') listeners.add(listener)
    },
    removeEventListener: (_: string, listener: (event: { data: unknown }) => void) => listeners.delete(listener),
    postMessage: (message: unknown) => port.postMessage(message),
    start: () => port.start(),
    close: () => port.close(),
  } as unknown as MessagePort
}

const handlers = BackendRpc.toLayer(
  Effect.gen(function* () {
    const threads = yield* Threads
    const accounts = yield* Accounts
    const schedules = yield* Schedules
    const followUps = yield* FollowUps
    const lookouts = yield* Lookouts
    const setAsides = yield* SetAsides
    const images = yield* Images
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exec = yield* Exec
    const login = yield* LoginEnv
    const setUp = yield* makeSetUp(join(dataDir, 'packages'))
    const worktrees = yield* worktreeHandlers(setUp)
    const nameChat = yield* makeNamer
    const terminals = yield* terminalHandlers
    return {
      ...(yield* contextHandlers),
      WatchSchedules: () => schedules.all,
      SaveSchedule: (schedule) => schedules.save(schedule),
      DeleteSchedule: ({ id }) => schedules.remove(id),
      RunSchedule: ({ id }) => schedules.run(id),
      WatchFollowUps: () => followUps.all,
      SaveFollowUp: (followUp) => followUps.save(followUp),
      DeleteFollowUp: ({ threadId }) => followUps.remove(threadId),
      WatchLookouts: () => lookouts.all,
      LookNow: ({ threadId }) => lookouts.lookNow(threadId),
      DeleteLookout: ({ threadId }) => lookouts.remove(threadId),
      WatchSetAside: () => setAsides.all,
      NoteSetAsideShown: ({ threadId, titles }) => setAsides.noteShown(threadId, titles),
      DropSetAside: (aside) => Effect.asVoid(setAsides.remove(aside)),
      PreviewRestore: ({ threadId, itemId }) => threads.previewRestore(threadId, itemId),
      RestoreFiles: ({ threadId, itemId, changes }) => threads.restoreFiles(threadId, itemId, changes),
      ForkThread: ({ threadId, itemId }) => threads.forkThread(threadId, itemId),
      ...(yield* gitHandlers),
      ...(yield* historyHandlers),
      ...(yield* branchHandlers),
      ...(yield* slowGitHandlers),
      ...(yield* versionHandlers),
      ...(yield* attentionHandlers),
      ...(yield* usageHandlers),
      ...(yield* gitHubHandlers),
      ...terminals,
      ...(yield* overviewHandlers),
      ...(yield* careHandlers(setUp)),
      ...(yield* ticketHandlers),
      ...(yield* reportHandlers),
      ...(yield* neverRunHandlers),
      WatchWorkspace: () => threads.workspace,
      WatchThread: ({ threadId }) => threads.watch(threadId),
      AddProject: ({ path }) => threads.addProject(path),
      RenameProject: ({ projectId, name }) => threads.renameProject(projectId, name),
      MoveProject: ({ projectId, path }) => threads.moveProject(projectId, path),
      DisallowCommand: ({ projectId, rule }) => threads.disallow(projectId, rule),
      DisallowReviewer: ({ projectId, provider }) => threads.setReviewer(projectId, provider, false),
      DeleteProject: ({ projectId }) => threads.deleteProject(projectId),
      RenameThread: ({ threadId, title }) => threads.renameThread(threadId, title),
      DeleteThread: ({ threadId }) => threads.deleteThread(threadId),
      ConfigureThread: ({ threadId, accountId, settings }) => threads.configureThread(threadId, accountId, settings),
      SetPlanning: ({ threadId, planning }) => threads.setPlanning(threadId, planning),
      SetPermission: ({ threadId, permission }) => threads.setPermission(threadId, permission),
      ReadProjectContext: ({ projectId }) =>
        threads.findProject(projectId).pipe(
          Effect.flatMap(({ path }) => readProjectContext(path)),
          Effect.provideService(Exec, exec),
          Effect.provideService(LoginEnv, login),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        ),
      ListModels: ({ projectId, accountId, maxAge }) => threads.listModels(projectId, accountId, maxAge),
      ListSkills: ({ place, accountId }) => threads.listSkills(place, accountId),
      SetGrant: ({ grant, on }) => threads.setGrant(grant, on),
      SendTurn: ({ threadId, message, when }) =>
        Effect.tap(threads.queueMessage(threadId, message, when), () => nameChat([threadId], message.text)),
      SendLines: ({ threadId, message }) =>
        Effect.tap(threads.sendLines(threadId, message), () => nameChat([threadId], message.text)),
      SendAgain: ({ threadId }) =>
        threads.sendAgain(threadId).pipe(
          Effect.tap(({ text }) => nameChat([threadId], text)),
          Effect.asVoid,
        ),
      TellEnded: ({ threadId }) => threads.tellEnded(threadId),
      UnqueueMessage: ({ threadId, id }) => threads.unqueueMessage(threadId, id),
      StopTask: ({ threadId, id }) => threads.stopTask(threadId, id),
      AskSide: ({ earlier, question, threadId }) => threads.askSide(threadId, question, earlier),
      TakeWhole: ({ threadId, itemId }) => threads.takeWhole(threadId, itemId),
      AskAgain: ({ step, threadId }) => threads.askAgain(threadId, step),
      SendQueued: ({ threadId }) => threads.sendQueued(threadId),
      // Finding the thread first keeps anything else out of the paths.
      AddImage: ({ threadId, base64 }) => Effect.andThen(threads.findThread(threadId), images.add(threadId, base64)),
      ReadImage: ({ threadId, id }) => Effect.andThen(threads.findThread(threadId), images.read(threadId, id)),
      Interrupt: ({ threadId }) => threads.interrupt(threadId),
      Respond: ({ threadId, approvalId, answer }) => threads.respond(threadId, approvalId, answer),
      LeaveUnanswered: ({ threadId }) => threads.leaveUnanswered(threadId),
      Stay: ({ threadId, approvalId }) => threads.stay(threadId, approvalId),
      AddAccount: ({ provider }) => accounts.add(provider),
      RenameAccount: ({ accountId, name }) => accounts.rename(accountId, name),
      RemoveAccount: ({ accountId }) => threads.removeAccount(accountId),
      AccountStatus: ({ accountId }) => accounts.status(accountId),
      AccountUsage: ({ accountId }) => threads.usage(accountId),
      SignIn: ({ accountId }) => threads.signIn(accountId),
      SubmitCode: ({ accountId, code }) => accounts.submitCode(accountId, code),
      ...(yield* filesHandlers),
      ...(yield* languageHandlers),
      ...worktrees,
      ...(yield* draftHandlers),
      ...(yield* bringInHandlers),
      ...(yield* startHandlers(worktrees.CreateWorktree, worktrees.MoveThread)),
      ...(yield* scratchHandlers(join(dataDir, 'scratch'))),
      ...(yield* healthHandlers(dataDir, terminals.WatchTerminals())),
    }
  }),
)

const DriverLive =
  driver === 'fake'
    ? fakeDriver.layer
    : Layer.effect(
        Drivers,
        Effect.gen(function* () {
          const { current } = yield* Preferences
          const { projects } = yield* Store
          return yield* Effect.all({
            codex: CodexDriver.make(null),
            claude: ClaudeDriver.make(
              dataDir,
              Effect.map(current, ({ guesses }) => guesses.on),
              projects,
            ),
            local: CodexDriver.make(findRuntime()),
          })
        }),
      ).pipe(Layer.provide(Preferences.layer), Layer.provide(AgentProcesses.layer(join(dataDir, 'agents'))))
/** Tests must not run the startup files of the user's shell. */
const EnvLive = driver === 'fake' ? Layer.succeed(LoginEnv, Effect.succeed(process.env as Env)) : LoginEnv.layer

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    handlers,
    Announcements.layer(process.parentPort),
    Continuations,
    Shortening,
    KeepConversations,
    agentTools,
    sleeps,
    DailyBackup(join(dataDir, 'data.db')),
  ).pipe(
    Layer.provide(Schedules.layer),
    Layer.provide(FollowUps.layer),
    Layer.provide(Examples.layer),
    Layer.provide(Lookouts.layer),
    Layer.provide(SetAsides.layer),
    Layer.provide(Threads.layer),
    Layer.provide(appTools()),
    Layer.provide(Preferences.layer),
    Layer.provide(Watcher.layer),
    Layer.provide(Desktop.layer),
    Layer.provide(Watch.layer),
    Layer.provide(Accounts.layer(join(dataDir, 'accounts'))),
    Layer.provide(DriverLive),
    Layer.provide(Memory.layer),
    Layer.provide(Images.layer(join(dataDir, 'images'))),
    Layer.provide(Exec.layer),
    Layer.provide(EnvLive),
    Layer.provide(NodeServices.layer),
    Layer.provide(Store.layer(join(dataDir, 'data.db'))),
    Layer.provideMerge(Logger.layer([Logger.defaultLogger, makeLogger(log)])),
  ),
)

let stopping = false
// Without this, a service that can't start, say on a damaged database, would leave the window waiting for ever.
runtime.runPromise(Effect.void).catch((error) => {
  if (stopping) return
  console.error(error)
  log(`could not start: ${describeError(error)}`)
  // A message could get lost on the way out.
  process.exit(hadNoRoom(error, dataDir) ? DISK_FULL : 1)
})

/** Logs why a request died, and gives the window a reason it can show. */
class Deaths extends RpcMiddleware.Service<Deaths>()('hearthside/backend/Deaths') {}
const onDeath: Deaths['Service'] = (request) =>
  Effect.catchCauseIf(request, Cause.hasDies, (cause) => {
    log(`died ${describeError(Cause.squash(cause))}`)
    return Effect.die(new Error(whyFailed(cause)))
  })

/** Serves one window until its port closes. */
const serve = (port: MessagePort) =>
  // A request that dies, as when the disk is full, fails alone. Otherwise the window loses everything it watches.
  RpcServer.make(BackendRpc.middleware(Deaths), { disableFatalDefects: true }).pipe(
    // Not a layer: layers are shared by reference, and every window needs its own connection.
    Effect.provideServiceEffect(RpcServer.Protocol, RpcServer.makeProtocolWorkerRunner),
    Effect.provide(BrowserWorkerRunner.layerMessagePort(port)),
    Effect.provideService(Deaths, onDeath),
    Effect.scoped,
  )

process.parentPort.on('message', ({ data, ports: [port] }) => {
  if (data === 'connect' && port) runtime.runFork(serve(toWebPort(port)))
  if (data === 'shutdown') {
    stopping = true
    runtime.dispose().finally(() => process.exit(0))
  }
})
