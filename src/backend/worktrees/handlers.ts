import { Cache, Effect, Exit, Fiber, Option, Schedule, Semaphore, Stream, SubscriptionRef } from 'effect'
import type { Project, ProjectId, ThreadId, Workspace, Worktree } from '../../shared/domain.ts'
import { npmCiIn } from '../../shared/npmCi.ts'
import { Rejected } from '../../shared/rejected.ts'
import {
  type Folders,
  type Head,
  type ListedWorktree,
  type Making,
  mayHang,
  WorktreesRpc,
} from '../../shared/rpc/worktrees.ts'
import { nameSome } from '../../shared/transcript.ts'
import { Exec } from '../Exec.ts'
import { requireRoot } from '../git/changes.ts'
import { findStart, layStart } from '../git/forks.ts'
import { git } from '../git/git.ts'
import { inTurn } from '../git/turns.ts'
import { makeGitHub } from '../github/handlers.ts'
import { FolderEnv, LoginEnv } from '../LoginEnv.ts'
import { repoRoot } from '../SharedContext.ts'
import { Store } from '../Store.ts'
import { Threads } from '../Threads.ts'
import { readHead, topOf } from './head.ts'
import { listOwnIgnored } from './ignored.ts'
import { copyIncluded } from './include.ts'
import { Ports } from './Ports.ts'
import { makePackages } from './packages.ts'
import * as Repo from './repo.ts'
import { makeClockCheck, whyStays } from './unwatched.ts'

const SETUP_TIMEOUT = 900_000
/** Of what a failed setup command said. */
const MAX_OUTPUT = 2_000
const THEIRS = 'A fork’s branch is checked out here now, so the setup command did not run.'

const FROM_FORK =
  'Treated as from a fork: no ignored files were copied, and the setup command did not run. Language servers and the project’s own agent settings stay off here, and the app’s git buttons run no hooks.'

const checkoutStopped = new Rejected({
  message: 'You stopped the checkout. This chat works where it did unless you choose another folder.',
})

const foldersOf = ({ projects, threads }: Workspace) => [
  ...new Set([...projects.map(({ path }) => path), ...threads.flatMap(({ worktree }) => worktree?.path ?? [])]),
]
const same = (one: unknown, other: unknown) => JSON.stringify(one) === JSON.stringify(other)
const whenDifferent = <A, E, R>(stream: Stream.Stream<A, E, R>) => Stream.changesWith(stream, same)

/** Everything about worktrees that the window can ask for. `kept`: the folder for the npm packages of each project. */
export const worktreeHandlers = Effect.fnUntraced(function* (kept: string) {
  const threads = yield* Threads
  const store = yield* Store
  const login = yield* LoginEnv
  const folderEnv = yield* FolderEnv
  const exec = yield* Exec
  const ports = yield* Ports
  const scope = yield* Effect.scope
  const making = yield* SubscriptionRef.make<ReadonlyArray<Making>>([])
  /** By repo, so that two new ones never pick the same folder. A hook that hangs holds up no other repo. */
  const adding = new Map<string, Semaphore.Semaphore>()
  const turnIn = Effect.fnUntraced(function* (cwd: string) {
    const root = yield* repoRoot(cwd).pipe(Effect.orElseSucceed(() => cwd))
    const turn = adding.get(root) ?? Semaphore.makeUnsafe(1)
    adding.set(root, turn)
    return turn
  })
  /** What ends the command that runs for a new one now. */
  const stops = new Map<ThreadId, Effect.Effect<void>>()
  /** Branches of new ones, with the project's folder. Git doesn't know them until they are checked out. */
  const reserved = new Set<string>()
  const measuring = yield* Semaphore.make(2)
  const run = Effect.provideService(Exec, exec)
  const packages = makePackages(kept)
  const gitHub = makeGitHub()

  const workspace = threads.workspace.pipe(
    Stream.runHead,
    Effect.map(Option.getOrElse((): Workspace => ({ accounts: [], grants: [], projects: [], threads: [] }))),
  )
  const list = Effect.fnUntraced(function* (projectId: ProjectId) {
    const { path: cwd } = yield* threads.findProject(projectId)
    const { projects } = yield* workspace
    return {
      cwd,
      worktrees: yield* Repo.listWorktrees(
        cwd,
        projects.map(({ path }) => path),
      ).pipe(run),
    }
  })
  /** The renderer names a folder, but only git says which ones there are. */
  const find = Effect.fnUntraced(function* (projectId: ProjectId, path: string) {
    const { cwd, worktrees } = yield* list(projectId)
    const worktree = worktrees.find((other) => other.path === path)
    return worktree
      ? { cwd, worktree }
      : yield* new Rejected({ message: `${path} is no longer a worktree of this project.` })
  })
  const chosen = Effect.fnUntraced(function* (projectId: ProjectId, path: string) {
    const { cwd, worktree } = yield* find(projectId, path)
    if (worktree.gone) return yield* new Rejected({ message: `${path} is not there any more.` })
    return { path, base: yield* Repo.baseOf(cwd, worktree.branch).pipe(run) }
  })
  const projectOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const thread = (yield* workspace).threads.find(({ id }) => id === threadId)
    return thread
      ? yield* threads.findProject(thread.projectId)
      : yield* new Rejected({ message: 'This chat no longer exists.' })
  })

  /** Kept, or every look at a project would cost a request per branch, of a quota that the agents need too. */
  const merges = yield* Cache.makeWith(
    ({ cwd, ...branch }: Repo.PushedBranch & { readonly cwd: string }) => Repo.mergedOnGitHub(cwd, branch).pipe(run),
    { capacity: 2_000, timeToLive: (exit) => (Exit.isSuccess(exit) && exit.value ? 'Infinity' : '10 minutes') },
  )
  /** `again`: also when it was not merged a moment ago. */
  const askGitHub = (cwd: string, again: boolean) =>
    Effect.map(Effect.cached(Repo.gitHubWorks(cwd).pipe(run)), (works) =>
      Effect.fnUntraced(function* (branch: Repo.PushedBranch) {
        if (!(yield* works)) return false
        const key = { cwd, ...branch }
        if (again) yield* Cache.invalidateWhen(merges, key, (isMerged) => !isMerged)
        return yield* Cache.get(merges, key)
      }),
    )

  /** `own`: the code that is known to be from the repo itself, though its branch follows `refs/pull` once its own is gone. */
  const setUp = Effect.fnUntraced(function* (projectId: ProjectId, cwd: string, own: string | undefined) {
    const command = yield* store.setup(projectId)
    if (command === null) return null
    const env = yield* login
    const { run } = yield* Exec
    // Somebody can switch there while files are copied, and while the shell starts.
    const isTheirs = Effect.gen(function* () {
      return (yield* Repo.readCodeOf(cwd)) !== own && (yield* Repo.seemsStrange(cwd))
    })
    if (yield* isTheirs) return THEIRS
    const chosen = { ...(yield* folderEnv(cwd)), ...(yield* ports.envOf(projectId, cwd)) }
    const theirs = new Rejected({ message: THEIRS })
    const shell = Effect.fnUntraced(function* (line: string) {
      if (yield* isTheirs) return yield* theirs
      // The user's own command line, so it needs their shell.
      return yield* run(env.SHELL ?? '/bin/zsh', ['-c', line], { cwd, env: chosen, timeout: SETUP_TIMEOUT })
    })
    return yield* packages.setUp(command, cwd, projectId, shell).pipe(
      Effect.map(({ code, stderr, stdout }) =>
        code === 0 ? null : `The setup command failed (${code}).\n${`${stdout}\n${stderr}`.trim().slice(-MAX_OUTPUT)}`,
      ),
      Effect.catchIf(
        (error) => error === theirs,
        () => Effect.succeed(THEIRS),
      ),
    )
  })

  /** Gives a thread the folder that `add` makes for `branch`. Only one to `equip` gets the ignored files and the setup. */
  const prepare = Effect.fnUntraced(function* (
    threadId: ThreadId,
    { id: projectId, path: cwd }: Project,
    branch: string,
    add: (onAdd: Effect.Effect<void>) => Effect.Effect<
      {
        readonly worktree: Worktree
        readonly notices: ReadonlyArray<string>
        readonly equip: boolean
        readonly own?: string
      },
      Rejected,
      Exec
    >,
    /** Always runs, also when the thread is deleted before its turn. */
    after: Effect.Effect<unknown> = Effect.void,
  ) {
    let stopped = false
    /** The user can stop it. What comes after it goes on. */
    const canStop = Effect.fnUntraced(function* <A, E, R>(work: Effect.Effect<A, E, R>) {
      const running = yield* Effect.forkChild(work)
      const stop = Effect.suspend(() => {
        stopped = true
        return Fiber.interrupt(running)
      })
      stops.set(threadId, stop)
      const exit = yield* Fiber.await(running).pipe(Effect.onInterrupt(() => Fiber.interrupt(running)))
      return yield* Exit.hasInterrupts(exit) ? new Rejected({ message: 'It was stopped.' }) : exit
    })
    const stoppable = Exec.of({ run: (...command) => canStop(exec.run(...command)) })
    const others = SubscriptionRef.update(making, (all) => all.filter((it) => it.threadId !== threadId))
    const step = (step: Making['step'], path: string | null = null) =>
      SubscriptionRef.update(making, (all) => [
        ...all.filter((it) => it.threadId !== threadId),
        { threadId, branch, step, path },
      ])
    const make = Effect.fnUntraced(function* (at: (path: string) => Effect.Effect<void>) {
      yield* step('Fetching')
      const { equip, notices, own, worktree } = yield* (yield* turnIn(cwd)).withPermit(
        add(step('Checking out')).pipe(Effect.mapError((error) => (stopped ? checkoutStopped : error))),
      )
      yield* at(worktree.path)
      if (!equip) return { worktree, notices, stopped }
      yield* step('Copying files', worktree.path)
      const copied = yield* copyIncluded(cwd, worktree.path).pipe(
        Effect.provideService(Exec, exec),
        canStop,
        Effect.map((left) =>
          left.length === 0
            ? null
            : `Left out ${left.join(', ')}: a virtualenv can’t be copied. Let the setup command make it, such as uv sync.`,
        ),
        Effect.catch(({ message }) => Effect.succeed(`Could not copy what .worktreeinclude lists. ${message}`)),
      )
      yield* step('Setting up', worktree.path)
      // As a whole: git can't say whose code it is when only that question is stopped, and it would count as a stranger's.
      const setup = yield* setUp(projectId, worktree.path, own).pipe(
        Effect.provideService(Exec, exec),
        canStop,
        Effect.catch(({ message }) => Effect.succeed(`The setup command did not finish. ${message}`)),
      )
      return { worktree, notices: [...notices, copied, setup].filter((text) => text !== null), stopped }
    })
    const deleted = threads.workspace.pipe(
      Stream.filter(({ threads }) => !threads.some(({ id }) => id === threadId)),
      Stream.runHead,
      Effect.andThen(new Rejected({ message: 'This chat no longer exists.' })),
    )
    const forget = Effect.sync(() => stops.delete(threadId))
    yield* threads.prepareWorktree(threadId, (at) =>
      make(at).pipe(
        Effect.provideService(Exec, stoppable),
        Effect.raceFirst(deleted),
        Effect.ensuring(Effect.all([others, forget, after])),
      ),
    )
  })

  yield* threads.workspace.pipe(
    Stream.map(({ projects }) => projects.map(({ id }) => id)),
    whenDifferent,
    Stream.runForEach(packages.keepOnly),
    Effect.forkScoped,
  )

  const checkClock = makeClockCheck()
  const isClockRight = Effect.sync(() => checkClock(Date.now(), performance.now()))
  yield* Effect.forkScoped(Effect.repeat(isClockRight, Schedule.spaced('20 seconds')))
  const staysFor = Effect.fnUntraced(function* (cwd: string, path: string) {
    if (!(yield* isClockRight)) return 'The Mac’s clock was set.'
    const chats = (yield* workspace).threads.filter(({ archived, worktree }) => !archived && worktree?.path === path)
    const news = yield* Effect.forEach(chats, ({ id }) => store.lastAt(id))
    const why = yield* whyStays(cwd, path, [...news, ...chats.flatMap(({ worked }) => worked?.to ?? [])])
    // Late, as all of that takes seconds. The user may have come back to one meanwhile.
    return why ?? (chats.some(({ id }) => threads.isLookedAt(id)) ? 'A chat there is open.' : null)
  })

  const heads = threads.workspace.pipe(
    Stream.map(foldersOf),
    whenDifferent,
    Stream.switchMap((folders) =>
      Stream.fromEffectSchedule(
        Effect.map(
          Effect.forEach(folders, (path) => Effect.map(readHead(path), (head) => [path, head] as const), {
            concurrency: 16,
          }),
          (all): Readonly<Record<string, Head>> => Object.fromEntries(all),
        ).pipe(run),
        Schedule.spaced('2 seconds'),
      ),
    ),
    whenDifferent,
  )

  /** In the order of their paths, so that the list has them in some order too. */
  const givePorts = (projectId: ProjectId, worktrees: ReadonlyArray<ListedWorktree>) =>
    ports.give(projectId, worktrees.map(({ path }) => path).sort())

  return WorktreesRpc.of({
    WatchFolders: () =>
      Stream.zipLatestWith(heads, SubscriptionRef.changes(making), (heads, making): Folders => ({ heads, making })),

    ListWorktrees: Effect.fnUntraced(function* ({ projectId }) {
      const { worktrees } = yield* list(projectId)
      yield* givePorts(projectId, worktrees)
      return worktrees
    }),

    InspectWorktrees: ({ projectId, path }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const { cwd, worktrees } =
            path === null
              ? yield* list(projectId)
              : yield* find(projectId, path).pipe(Effect.map(({ cwd, worktree }) => ({ cwd, worktrees: [worktree] })))
          if (worktrees.length === 0) return Stream.empty
          const base = yield* Repo.defaultBranch(cwd).pipe(run)
          const onGitHub = yield* askGitHub(cwd, path !== null)
          const project = yield* Effect.promise(() => topOf(cwd))
          const ownOf = ({ fixed, gone, path }: ListedWorktree) =>
            gone || fixed !== null
              ? Effect.succeed([])
              : listOwnIgnored(path, project).pipe(Effect.orElseSucceed(() => null))
          return Stream.fromIterable(worktrees).pipe(
            Stream.mapEffect(
              (worktree) =>
                Repo.inspect(cwd, worktree, base, onGitHub).pipe(
                  Effect.flatMap((state) => Effect.map(ownOf(worktree), (ignored) => ({ ...state, ignored }))),
                  run,
                  Effect.orElseSucceed(() => null),
                  Effect.map((state) => ({ path: worktree.path, state })),
                ),
              { concurrency: 4, unordered: true },
            ),
          )
        }),
      ),

    FindTickets: Effect.fnUntraced(function* ({ keys, projectId }) {
      const { cwd, worktrees } = yield* list(projectId)
      if (worktrees.length === 0) return []
      const unfinished = new Set(SubscriptionRef.getUnsafe(making).map(({ branch }) => branch))
      return yield* Repo.findTickets(cwd, worktrees, unfinished, keys).pipe(run)
    }),

    MeasureWorktree: ({ projectId, path }) =>
      find(projectId, path).pipe(Effect.andThen(measuring.withPermit(Repo.measure(path).pipe(run)))),

    CreateWorktree: Effect.fnUntraced(function* ({ threadId, base, branch: input, from }) {
      const project = yield* projectOf(threadId)
      const branch = yield* Repo.branchFrom(project.path, input).pipe(run)
      if (!from) yield* Repo.requireStart(project.path).pipe(run)
      const folder = from ? yield* threads.folderOf({ projectId: project.id, threadId: from }) : null
      const files = folder === null ? null : yield* findStart(folder, threadId).pipe(run)
      const start: Repo.StartAt | null =
        folder === null
          ? base === undefined
            ? null
            : { _tag: 'Branch', name: base }
          : {
              _tag: 'Commit',
              commit: files?.head ?? (yield* git(['rev-parse', 'HEAD'], { cwd: folder }).pipe(run)).trim(),
              isFork: yield* Repo.isStrange(folder).pipe(run),
            }
      const reservation = `${project.path}\0${branch}`
      if (reserved.has(reservation))
        return yield* new Rejected({ message: `${branch} is being made for another chat.` })
      reserved.add(reservation)
      const release = Effect.sync(() => reserved.delete(reservation))
      yield* prepare(
        threadId,
        project,
        branch,
        (onAdd) =>
          Effect.gen(function* () {
            const { isFork, notices, worktree } = yield* Repo.addWorktree(project.path, branch, onAdd, start)
            if (files) yield* layStart(worktree.path, files)
            const lacks = files?.leftOut ?? []
            return {
              worktree,
              equip: !isFork,
              notices: [
                ...notices,
                ...(isFork ? [FROM_FORK] : []),
                ...(lacks.length > 0
                  ? [`Not in this copy: ${nameSome(lacks)}. Too large, not readable, or a repo of its own.`]
                  : []),
              ],
            }
          }),
        release,
      ).pipe(Effect.onError(() => release))
    }),

    ReviewPullRequest: Effect.fnUntraced(function* ({ projectId, number }) {
      const project = yield* threads.findProject(projectId)
      const source = yield* gitHub.source(project.path, number).pipe(run)
      const { author, isFork, size, title, url } = source
      const { id } = yield* threads.createThread(projectId)
      yield* threads.renameThread(id, `#${number} ${title}`)
      yield* prepare(id, project, source.head, (onAdd) =>
        Effect.map(Repo.checkOutPullRequest(project.path, source, onAdd), ({ code, isNew, notices, worktree }) => ({
          worktree,
          own: code,
          // A stranger's code must not run, or get at the user's secrets, before anybody has looked at it.
          equip: isNew && !isFork,
          notices: isNew && isFork ? [...notices, FROM_FORK] : notices,
        })),
      )
      return { thread: yield* threads.findThread(id), author, url, base: `${source.remote}/${source.base}`, size }
    }),

    CatchUp: ({ number, place }) =>
      Effect.gen(function* () {
        const root = yield* Effect.flatMap(threads.folderOf(place), requireRoot)
        const { here, ...source } = yield* gitHub.source(root, number)
        if (here === null)
          return yield* new Rejected({ message: `The branch of #${number} is not checked out here any more.` })
        return yield* Repo.catchUp(root, here, source).pipe(inTurn(root))
      }).pipe(
        run,
        // Once started it has to end, also when the window goes: files of two commits are worse than old ones.
        Effect.forkIn(scope),
        Effect.flatMap(Fiber.join),
      ),

    StopWorktree: Effect.fnUntraced(function* ({ threadId }) {
      const step = SubscriptionRef.getUnsafe(making).find((it) => it.threadId === threadId)
      // It may be a step further by now.
      if (step && mayHang(step)) yield* stops.get(threadId) ?? Effect.void
    }),

    MoveThread: Effect.fnUntraced(function* ({ threadId, path }) {
      const { id } = yield* projectOf(threadId)
      yield* threads.moveThread(threadId, path === null ? null : yield* chosen(id, path))
    }),

    CreateThread: Effect.fnUntraced(function* ({ aside, like, projectId, path = null }) {
      const worktree = path === null ? null : yield* chosen(projectId, path)
      return yield* threads.createThread(projectId, { worktree, aside: aside ? 'review' : undefined, like })
    }),

    WhyStays: Effect.fnUntraced(function* ({ projectId, path }) {
      const { cwd } = yield* find(projectId, path)
      return yield* staysFor(cwd, path).pipe(run)
    }),

    RemoveWorktree: ({ projectId, path, losing, deleteBranch, unwatched }) =>
      Effect.gen(function* () {
        const { cwd, worktree } = yield* find(projectId, path)
        if (worktree.fixed !== null) return yield* new Rejected({ message: `${path} has to stay.` })
        const remove = Effect.gen(function* () {
          const base = yield* Repo.defaultBranch(cwd)
          // Only a branch that goes too has to be merged, or what goes unseen.
          const onGitHub = deleteBranch || unwatched ? yield* askGitHub(cwd, true) : () => Effect.succeed(false)
          const { loss, merged } = yield* Repo.inspect(cwd, worktree, base, onGitHub)
          if (!same(loss, { files: losing.files, commits: losing.commits, repositories: losing.repositories }))
            return yield* new Rejected({ message: `${path} has changed meanwhile. Nothing was removed.` })
          if (unwatched) {
            // Asked last, right before it goes.
            const why = merged ? yield* staysFor(cwd, path) : 'It isn’t merged.'
            if (why !== null) return yield* new Rejected({ message: `${path} stays. ${why}` })
          }
          // Not even by a quit: git deletes `.git` early, and nothing can remove the rest of the folder then.
          yield* Effect.uninterruptible(
            Effect.gen(function* () {
              yield* Repo.removeWorktree(cwd, path, loss.files + loss.repositories > 0)
              if (deleteBranch && merged && worktree.branch !== null) yield* Repo.deleteBranch(cwd, worktree.branch)
            }),
          )
        })
        // Before anything there is ended for it.
        const why = unwatched ? yield* staysFor(cwd, path).pipe(run) : null
        if (why !== null) return yield* new Rejected({ message: `${path} stays. ${why}` })
        // First the agents: they could still change something.
        yield* threads.vacate(path, remove.pipe(run), worktree.branch)
      }).pipe(
        // Once started it has to end, also when the window goes: half a folder is worse than none.
        Effect.forkIn(scope),
        Effect.flatMap(Fiber.join),
      ),

    ReadSetup: ({ projectId }) => store.setup(projectId),
    SetSetup: Effect.fnUntraced(function* ({ projectId, command }) {
      yield* threads.findProject(projectId)
      yield* store.setSetup(projectId, command.trim() || null)
      if (npmCiIn(command) === null) yield* Effect.forkIn(packages.forget(projectId), scope)
    }),
    WatchPorts: () => ports.changes,
    SetPorts: Effect.fnUntraced(function* ({ on, projectId }) {
      yield* ports.setOn(projectId, on)
      const { worktrees } = yield* list(projectId)
      yield* givePorts(projectId, worktrees)
    }),
  })
})
