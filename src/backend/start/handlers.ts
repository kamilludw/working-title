import { randomUUID } from 'node:crypto'
import { Effect, Fiber, Option, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ItemId,
  isActive,
  type Message,
  PROVIDER_NAMES,
  type ProjectId,
  type Thread,
  type ThreadId,
} from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import {
  type Fork,
  type Group,
  MOST_COMPARED,
  type Rival,
  StartRpc,
  Template,
  TemplateId,
} from '../../shared/rpc/start.ts'
import { nameFrom } from '../../shared/rpc.ts'
import { nameSides } from '../../shared/sides.ts'
import { BRANCH_PATTERN, branchFor, ticketFrom } from '../../shared/ticket.ts'
import { makeNamer } from '../draft/nameChat.ts'
import { Exec } from '../Exec.ts'
import { findRoot } from '../git/changes.ts'
import { placeOf } from '../git/checkpoints.ts'
import { keepStart } from '../git/forks.ts'
import { git } from '../git/git.ts'
import { Images } from '../Images.ts'
import { Threads } from '../Threads.ts'
import { readHead } from '../worktrees/head.ts'
import { readIssue } from './issue.ts'

const decodeTemplates = Schema.decodeUnknownEffect(Schema.Array(Template))

/** What the branches of compared chats end in, which has to do for a branch as it is. */
const endingsOf = (sides: ReadonlyArray<Pick<Thread, 'provider' | 'settings'>>) =>
  nameSides(
    sides.map(({ provider, settings }) => ({ model: settings.model ?? provider, effort: settings.effort })),
  ).map((name) =>
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, ''),
  )

const notCompared = new Rejected({ message: 'This chat is no longer compared with another one.' })
const mainIsGone = new Rejected({ message: 'The chat that this one came from is gone.' })

type CreateWorktree = (request: {
  readonly threadId: ThreadId
  readonly branch: string
  readonly from?: ThreadId
}) => Effect.Effect<void, Rejected>

type MoveThread = (request: {
  readonly threadId: ThreadId
  readonly path: string | null
}) => Effect.Effect<void, Rejected>

/** Templates, chats for tickets, and groups of chats with the same messages. */
export const startHandlers = Effect.fnUntraced(function* (createWorktree: CreateWorktree, moveThread: MoveThread) {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const images = yield* Images
  const exec = yield* Exec
  const nameChats = yield* makeNamer
  const scope = yield* Effect.scope
  /** So that a second click never makes a second group. */
  const grouping = yield* Semaphore.make(1)

  const readTemplates = sql`SELECT * FROM templates ORDER BY name COLLATE NOCASE`.pipe(
    Effect.flatMap(decodeTemplates),
    Effect.orDie,
  )
  /** Without those of which all but one were deleted. */
  const readGroups = sql<{ id: string; threadId: ThreadId }>`
    SELECT groupId AS id, threadId FROM compared ORDER BY groupId, position`.pipe(
    Effect.map((rows) =>
      [...Map.groupBy(rows, ({ id }) => id).values()].flatMap(
        (group): ReadonlyArray<Group> => (group.length > 1 ? [group.map(({ threadId }) => threadId)] : []),
      ),
    ),
    Effect.orDie,
  )
  const templates = yield* SubscriptionRef.make(yield* readTemplates)
  const groups = yield* SubscriptionRef.make(yield* readGroups)
  const readForks = sql<Fork & { upTo: ItemId }>`SELECT threadId, main, upTo FROM forks`.pipe(Effect.orDie)
  const forks = yield* SubscriptionRef.make<ReadonlyArray<Fork>>(yield* readForks)
  const reloadForks = Effect.flatMap(readForks, (all) => SubscriptionRef.set(forks, all))
  const reloadTemplates = Effect.flatMap(readTemplates, (all) => SubscriptionRef.set(templates, all))
  const reloadGroups = Effect.flatMap(readGroups, (all) => SubscriptionRef.set(groups, all))
  /** The thread's group. Asks the database, because deleting a thread takes it out there. */
  const groupOf = (id: ThreadId) => Effect.map(readGroups, (all) => all.find((group) => group.includes(id)) ?? null)

  const patternOf = (id: ProjectId) =>
    sql<{ branchPattern: string | null }>`SELECT branchPattern FROM projects WHERE id = ${id}`.pipe(
      Effect.map(([row]) => row?.branchPattern ?? null),
      Effect.orDie,
    )
  const isRepo = (path: string) =>
    readHead(path).pipe(
      Effect.map(({ _tag }) => _tag !== 'NoRepo'),
      Effect.provideService(Exec, exec),
    )
  /** It has to end once started, also when the window goes: half a chat is worse than none. */
  const toTheEnd = <A>(effect: Effect.Effect<A, Rejected>) =>
    effect.pipe(Effect.forkIn(scope), Effect.flatMap(Fiber.join))

  /** Branches for the same work that don't exist yet. */
  const freeBranches = Effect.fnUntraced(function* (cwd: string, name: string, endings: ReadonlyArray<string>) {
    const taken = new Set(
      (yield* git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], { cwd }).pipe(
        Effect.provideService(Exec, exec),
      ))
        .split('\n')
        .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, '')),
    )
    for (let number = 1; ; number++) {
      const branches = endings.map((ending) => `${name}-${ending}${number === 1 ? '' : `-${number}`}`)
      if (!branches.some((branch) => taken.has(branch))) return branches
    }
  })

  /** For chats in one folder: agents that change it without asking undo each other's work. */
  const requireAsking = Effect.fnUntraced(function* (folder: string, chats: ReadonlyArray<Thread>) {
    const free = chats.filter(({ permission, planning }) => !planning && permission !== 'ask')
    const [first] = free
    if (!first) return
    // The user sees the settings of one chat only.
    const where =
      chats.length === 1
        ? ''
        : free.length > 1
          ? chats.length > 2
            ? ' in all chats'
            : ' in both chats'
          : ` in the chat with ${PROVIDER_NAMES[first.provider]}`
    const repo = yield* findRoot(folder).pipe(
      Effect.provideService(Exec, exec),
      Effect.orElseSucceed(() => null),
    )
    const instead = repo !== null && repo.prefix !== '' ? ', or add the repo’s top folder as the project' : ''
    return yield* new Rejected({
      message: `${chats.length > 2 ? 'Several' : 'Both'} agents would change the same folder. Choose Ask first or Plan first${where}${instead}.`,
    })
  })

  /** The last item of a thread's conversation. Null for a new one. */
  const lastIn = (id: ThreadId) =>
    threads.watch(id).pipe(
      Stream.runHead,
      Effect.map((first) => {
        const items = Option.isSome(first) && first.value._tag === 'Snapshot' ? first.value.items : []
        return items.some(({ content }) => content._tag === 'UserMessage') ? (items.at(-1)?.id ?? null) : null
      }),
    )

  /**
   * Makes a thread like `thread` for each of the others, and gives all of them a folder: forks if there is a conversation
   * up to `last`.
   */
  const gather = Effect.fnUntraced(function* (
    thread: Thread,
    others: ReadonlyArray<Rival>,
    text: string,
    last: ItemId | null,
    alone: boolean,
  ) {
    const { id, projectId } = thread
    const { path } = yield* threads.findProject(projectId)
    // A fork needs a commit to start from. Without one it shares the folder, as outside git.
    const hasStart =
      last === null ||
      (yield* placeOf(yield* threads.folderOf({ projectId, threadId: id })).pipe(Effect.provideService(Exec, exec))) !==
        null
    const isApart = hasStart && (yield* isRepo(path))
    if (!isApart && others.length + (alone ? 0 : 1) > 1) yield* requireAsking(path, [thread])

    const made: Array<ThreadId> = []
    yield* Effect.gen(function* () {
      for (const { accountId, settings } of others) {
        const other = yield* last === null ? threads.createThread(projectId) : threads.forkThread(id, null)
        made.push(other.id)
        const line = last === null ? null : yield* lastIn(other.id)
        if (line !== null) yield* bind(other.id, id, line)
        // What costs extra is chosen for each thread. Whoever compares only chooses a model and an effort.
        yield* threads.configureThread(other.id, accountId, { ...settings, speed: null, ultracode: null })
        // As for every new thread, full access is the user's to give.
        yield* threads.setPermission(other.id, thread.permission === 'full' ? 'ask' : thread.permission)
        yield* threads.setPlanning(other.id, thread.planning)
      }
      if (isApart) {
        const line = text.trim().split('\n', 1)[0] ?? ''
        const name = branchFor((yield* patternOf(projectId)) ?? BRANCH_PATTERN, ticketFrom(line))
        const sides = [...(alone ? [] : [thread]), ...(yield* Effect.forEach(made, threads.findThread))]
        const branches = yield* freeBranches(path, name, endingsOf(sides))
        const from = last !== null || thread.worktree !== null ? { from: id } : {}
        if (last !== null)
          yield* keepStart(yield* threads.folderOf({ projectId, threadId: id }), made).pipe(
            Effect.provideService(Exec, exec),
          )
        // The thread itself stays where it is, if that isn't shared.
        for (const [at, { id: threadId }] of sides.entries())
          if (threadId !== id || (last === null && thread.worktree === null))
            yield* createWorktree({ threadId, branch: branches[at] ?? '', ...from })
      }
      const group = alone ? made : [id, ...made]
      if (group.length > 1) yield* join(group)
    }).pipe(
      Effect.onError(() =>
        Effect.forEach(made, (other) => Effect.ignore(threads.deleteThread(other)), { discard: true }),
      ),
    )
    return made
  })
  const bind = Effect.fnUntraced(function* (threadId: ThreadId, main: ThreadId, upTo: ItemId) {
    // What a new chat starts with follows the main one.
    yield* sql`INSERT INTO asides ${sql.insert({ threadId })}`.pipe(
      Effect.andThen(sql`INSERT INTO forks ${sql.insert({ threadId, main, upTo })}`),
      sql.withTransaction,
      Effect.orDie,
    )
    yield* reloadForks
  })
  const join = Effect.fnUntraced(function* (group: Group) {
    const groupId = randomUUID()
    // It can be left over from a group whose other threads were deleted.
    yield* sql`DELETE FROM compared WHERE ${sql.in('threadId', group)}`.pipe(
      Effect.andThen(
        Effect.forEach(
          group,
          (threadId, position) => sql`INSERT INTO compared ${sql.insert({ threadId, groupId, position })}`,
          { discard: true },
        ),
      ),
      sql.withTransaction,
      Effect.orDie,
    )
    yield* reloadGroups
  })

  /** To all or to none: the user is going to send it again. */
  const askEach = Effect.fnUntraced(function* (from: ThreadId, group: Group, message: Message) {
    for (const threadId of group) {
      const { projectId } = yield* threads.findThread(threadId)
      yield* threads.folderOf({ projectId, threadId })
      if (threadId !== from && message.images.length > 0) yield* images.copyAll(from, threadId)
    }
    // The one that the user is in last: the others may not be able to take it.
    for (const threadId of [...group].sort((a, b) => Number(a === from) - Number(b === from)))
      yield* threads.queueMessage(threadId, message, 'afterTurn')
    yield* nameChats(group, message.text)
  })
  const requireMessage = ({ images, text }: Message) =>
    text.trim() === '' && images.length === 0
      ? Effect.fail(new Rejected({ message: 'Write a message first.' }))
      : Effect.void

  return StartRpc.of({
    WatchTemplates: () => SubscriptionRef.changes(templates),
    SaveTemplate: Effect.fnUntraced(function* ({ id, projectId, text, ...rest }) {
      const name = yield* nameFrom(rest.name)
      if (text.trim() === '') return yield* new Rejected({ message: 'Write a message first.' })
      if (projectId !== null) yield* threads.findProject(projectId)
      const row = { id: id ?? TemplateId.make(randomUUID()), projectId, name, text }
      yield* sql`INSERT INTO templates ${sql.insert(row)}
        ON CONFLICT (id) DO UPDATE SET ${sql.update(row, ['id'])}`.pipe(Effect.orDie)
      yield* reloadTemplates
    }),
    DeleteTemplate: ({ id }) =>
      sql`DELETE FROM templates WHERE id = ${id}`.pipe(Effect.orDie, Effect.andThen(reloadTemplates)),

    ReadBranchPattern: ({ projectId }) => patternOf(projectId),
    SetBranchPattern: Effect.fnUntraced(function* ({ projectId, pattern }) {
      yield* threads.findProject(projectId)
      const branchPattern = pattern.trim() || null
      yield* sql`UPDATE projects SET branchPattern = ${branchPattern} WHERE id = ${projectId}`.pipe(Effect.orDie)
    }),

    ReadIssue: Effect.fnUntraced(function* ({ projectId, url }) {
      const { path } = yield* threads.findProject(projectId)
      return yield* readIssue(path, url).pipe(Effect.provideService(Exec, exec))
    }),

    StartThread: ({ projectId, accountId, settings, permission, planning, title, branch, path: place, text }) =>
      Effect.gen(function* () {
        const { path } = yield* threads.findProject(projectId)
        const { id } = yield* threads.createThread(projectId)
        yield* Effect.gen(function* () {
          yield* threads.configureThread(id, accountId, settings)
          yield* threads.setPermission(id, permission)
          yield* threads.setPlanning(id, planning)
          yield* threads.renameThread(id, title)
          if (place !== undefined) yield* moveThread({ threadId: id, path: place === path ? null : place })
          else if (yield* isRepo(path)) yield* createWorktree({ threadId: id, branch })
          if (text !== null) yield* threads.queueMessage(id, { text, images: [] }, 'afterTurn')
        }).pipe(Effect.onError(() => Effect.ignore(threads.deleteThread(id))))
        return id
      }).pipe(toTheEnd),

    WatchGroups: () => SubscriptionRef.changes(groups),
    Compare: ({ alone, message, others, threadId }) =>
      Effect.gen(function* () {
        const last = yield* lastIn(threadId)
        const isAlone = alone && last !== null
        if (message !== null || !isAlone) yield* requireMessage(message ?? { text: '', images: [] })
        const thread = yield* threads.findThread(threadId)
        if (isActive(thread.state)) return yield* new Rejected({ message: 'This chat is still working.' })
        if (!isAlone && (yield* groupOf(threadId)) !== null)
          return yield* new Rejected({ message: 'This chat is already compared with another one.' })
        if (others.length + (isAlone ? 0 : 1) > MOST_COMPARED)
          return yield* new Rejected({ message: `At most ${MOST_COMPARED} can be compared.` })
        const made = yield* gather(thread, others, message?.text ?? thread.title, last, isAlone)
        if (message) yield* askEach(threadId, isAlone ? made : [threadId, ...made], message)
        return isAlone ? (made[0] ?? threadId) : threadId
      }).pipe(grouping.withPermit, toTheEnd),
    AskAll: ({ threadId, message }) =>
      Effect.gen(function* () {
        yield* requireMessage(message)
        const group = yield* groupOf(threadId)
        if (group === null) return yield* notCompared
        const all = yield* Effect.forEach(
          group,
          Effect.fnUntraced(function* (id) {
            const thread = yield* threads.findThread(id)
            // Until its worktree is there it has none that it could share.
            const folder = (yield* threads.isPreparing(id))
              ? null
              : yield* threads.folderOf({ projectId: thread.projectId, threadId: id })
            return { thread, folder }
          }),
        )
        for (const [folder, chats] of Map.groupBy(all, ({ folder }) => folder))
          if (folder !== null && chats.length > 1)
            yield* requireAsking(
              folder,
              chats.map(({ thread }) => thread),
            )
        yield* askEach(threadId, group, message)
      }).pipe(grouping.withPermit, toTheEnd),
    WatchForks: () => SubscriptionRef.changes(forks),
    MergeFork: ({ model, threadId }) =>
      Effect.gen(function* () {
        const fork = (yield* readForks).find((it) => it.threadId === threadId)
        if (!fork) return yield* mainIsGone
        const { main, upTo } = fork
        // What it gets now would be deleted with it in a moment.
        if ((yield* threads.findThread(main)).archived && (yield* threads.isLeaving(main))) return yield* mainIsGone
        yield* threads.mergeFork({ id: threadId, upTo, model }, main, (save) =>
          save.pipe(
            Effect.andThen(sql`DELETE FROM forks WHERE threadId = ${threadId}`),
            Effect.andThen(sql`DELETE FROM compared WHERE threadId = ${threadId}`),
            sql.withTransaction,
            Effect.orDie,
          ),
        )
        yield* Effect.andThen(reloadForks, reloadGroups)
        yield* threads.archive(threadId, true)
        if ((yield* threads.findThread(main)).archived) yield* threads.archive(main, false)
        return main
      }).pipe(grouping.withPermit, toTheEnd),
    KeepThread: Effect.fnUntraced(function* ({ threadId }) {
      const others = (yield* groupOf(threadId))?.filter((id) => id !== threadId)
      if (!others) return yield* notCompared
      for (const other of others) yield* threads.archive(other, true)
      // Or the next chat would start with a model that was turned down.
      yield* Effect.forEach(
        others,
        (threadId) => sql`INSERT INTO asides ${sql.insert({ threadId })} ON CONFLICT DO NOTHING`,
      ).pipe(
        Effect.andThen(sql`DELETE FROM compared WHERE ${sql.in('threadId', [threadId, ...others])}`),
        sql.withTransaction,
        Effect.orDie,
      )
      yield* reloadGroups
      return others
    }),
  })
})
