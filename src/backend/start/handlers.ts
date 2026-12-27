import { randomUUID } from 'node:crypto'
import { Effect, Fiber, Option, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  isActive,
  PROVIDER_NAMES,
  type ProjectId,
  type Provider,
  type Thread,
  type ThreadId,
  UNSET,
} from '../../shared/domain.ts'
import { Rejected } from '../../shared/rejected.ts'
import { Pair, StartRpc, Template, TemplateId } from '../../shared/rpc/start.ts'
import { nameFrom } from '../../shared/rpc.ts'
import { BRANCH_PATTERN, branchFor, ticketFrom } from '../../shared/ticket.ts'
import { makeNamer } from '../draft/nameChat.ts'
import { Exec } from '../Exec.ts'
import { findRoot } from '../git/changes.ts'
import { git } from '../git/git.ts'
import { Images } from '../Images.ts'
import { Threads } from '../Threads.ts'
import { readHead } from '../worktrees/head.ts'
import { readIssue } from './issue.ts'

const decodeTemplates = Schema.decodeUnknownEffect(Schema.Array(Template))
const decodePairs = Schema.decodeUnknownEffect(Schema.Array(Pair))

/** Who is asked too. A local model is no match for either. */
const OPPONENT: Record<Provider, 'codex' | 'claude'> = { claude: 'codex', codex: 'claude', local: 'claude' }

type CreateWorktree = (request: {
  readonly threadId: ThreadId
  readonly branch: string
  readonly from?: ThreadId
}) => Effect.Effect<void, Rejected>

type MoveThread = (request: {
  readonly threadId: ThreadId
  readonly path: string | null
}) => Effect.Effect<void, Rejected>

/** Templates, chats for tickets, and pairs of chats with the same message. */
export const startHandlers = Effect.fnUntraced(function* (createWorktree: CreateWorktree, moveThread: MoveThread) {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const images = yield* Images
  const exec = yield* Exec
  const nameChats = yield* makeNamer
  const scope = yield* Effect.scope
  /** So that a second click never makes a second pair. */
  const pairing = yield* Semaphore.make(1)

  const readTemplates = sql`SELECT * FROM templates ORDER BY name COLLATE NOCASE`.pipe(
    Effect.flatMap(decodeTemplates),
    Effect.orDie,
  )
  const readPairs = sql`SELECT * FROM pairs`.pipe(Effect.flatMap(decodePairs), Effect.orDie)
  const templates = yield* SubscriptionRef.make(yield* readTemplates)
  const pairs = yield* SubscriptionRef.make(yield* readPairs)
  const reloadTemplates = Effect.flatMap(readTemplates, (all) => SubscriptionRef.set(templates, all))
  const reloadPairs = Effect.flatMap(readPairs, (all) => SubscriptionRef.set(pairs, all))
  /** The other thread of its pair. Asks the database, because deleting a thread ends its pair there. */
  const partnerOf = (id: ThreadId) =>
    Effect.map(readPairs, (all) => {
      const pair = all.find(({ one, other }) => one === id || other === id)
      return pair ? (pair.one === id ? pair.other : pair.one) : null
    })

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

  /** Two branches for the same work that don't exist yet. */
  const freeBranches = Effect.fnUntraced(function* (cwd: string, name: string, providers: ReadonlyArray<Provider>) {
    const taken = new Set(
      (yield* git(['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes/origin'], { cwd }).pipe(
        Effect.provideService(Exec, exec),
      ))
        .split('\n')
        .map((ref) => ref.replace(/^refs\/(heads|remotes\/origin)\//, '')),
    )
    for (let number = 1; ; number++) {
      const branches = providers.map((provider) => `${name}-${provider}${number === 1 ? '' : `-${number}`}`)
      if (!branches.some((branch) => taken.has(branch))) return branches
    }
  })

  /** For chats in one folder: two agents that change it without asking undo each other's work. */
  const requireAsking = Effect.fnUntraced(function* (folder: string, chats: ReadonlyArray<Thread>) {
    const free = chats.filter(({ permission, planning }) => !planning && permission !== 'ask')
    const [first] = free
    if (!first) return
    // The user sees the settings of one chat only.
    const where =
      chats.length === 1
        ? ''
        : free.length > 1
          ? ' in both chats'
          : ` in the chat with ${PROVIDER_NAMES[first.provider]}`
    const repo = yield* findRoot(folder).pipe(
      Effect.provideService(Exec, exec),
      Effect.orElseSucceed(() => null),
    )
    const instead = repo !== null && repo.prefix !== '' ? ', or add the repo’s top folder as the project' : ''
    return yield* new Rejected({
      message: `Both agents would change the same folder. Choose Ask first or Plan first${where}${instead}.`,
    })
  })

  /** Makes a thread like `thread`, but with the other agent, and gives both a folder. */
  const pairUp = Effect.fnUntraced(function* (thread: Thread, text: string) {
    if (thread.providerThreadOf !== null || isActive(thread.state))
      return yield* new Rejected({ message: 'Only a new chat can be asked together with another agent.' })
    const { id, projectId, provider } = thread
    const { path } = yield* threads.findProject(projectId)
    const workspace = yield* threads.workspace.pipe(Stream.runHead, Effect.map(Option.getOrThrow))
    const candidates = workspace.accounts.filter((account) => account.provider === OPPONENT[provider])
    // As the user last had it, here or else anywhere.
    const known = workspace.threads.filter((other) => candidates.some((account) => account.id === other.account))
    const latest = known.find((other) => other.projectId === projectId) ?? known[0]
    const account = candidates.find((account) => account.id === latest?.account) ?? candidates[0]
    if (!account) return yield* new Rejected({ message: 'There is no other agent to ask.' })
    const settings = { ...(latest?.settings ?? UNSET), speed: null, ultracode: null }
    const isApart = yield* isRepo(path)
    if (!isApart && thread.worktree === null) yield* requireAsking(path, [thread])

    const partner = yield* threads.createThread(projectId)
    yield* Effect.gen(function* () {
      yield* threads.configureThread(partner.id, account.id, settings)
      // As for every new thread, full access is the user's to give.
      yield* threads.setPermission(partner.id, thread.permission === 'full' ? 'ask' : thread.permission)
      yield* threads.setPlanning(partner.id, thread.planning)
      if (isApart) {
        const line = text.trim().split('\n', 1)[0] ?? ''
        const name = branchFor((yield* patternOf(projectId)) ?? BRANCH_PATTERN, ticketFrom(line))
        const [own = '', others = ''] = yield* freeBranches(path, name, [provider, account.provider])
        if (thread.worktree === null) yield* createWorktree({ threadId: id, branch: own })
        yield* createWorktree({
          threadId: partner.id,
          branch: others,
          ...(thread.worktree !== null && { from: id }),
        })
      }
      yield* sql`INSERT INTO pairs ${sql.insert({ one: id, other: partner.id })}`.pipe(Effect.orDie)
      yield* reloadPairs
    }).pipe(Effect.onError(() => Effect.ignore(threads.deleteThread(partner.id))))
    return partner.id
  })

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

    WatchPairs: () => SubscriptionRef.changes(pairs),
    AskBoth: ({ threadId, message }) =>
      Effect.gen(function* () {
        if (message.text.trim() === '' && message.images.length === 0)
          return yield* new Rejected({ message: 'Write a message first.' })
        const thread = yield* threads.findThread(threadId)
        const known = yield* partnerOf(threadId)
        if (known !== null && !(yield* threads.isPreparing(threadId)) && !(yield* threads.isPreparing(known))) {
          const other = yield* threads.findThread(known)
          const folder = yield* threads.folderOf({ projectId: thread.projectId, threadId })
          if (folder === (yield* threads.folderOf({ projectId: other.projectId, threadId: known })))
            yield* requireAsking(folder, [thread, other])
        }
        const partner = known ?? (yield* pairUp(thread, message.text))
        if (message.images.length > 0) yield* images.copyAll(threadId, partner)
        // If one can't have it, nor may the other: the user is going to send it again.
        yield* threads.folderOf({ projectId: thread.projectId, threadId })
        yield* threads.queueMessage(partner, message, 'afterTurn')
        yield* threads.queueMessage(threadId, message, 'afterTurn')
        yield* nameChats([threadId, partner], message.text)
      }).pipe(pairing.withPermit, toTheEnd),
    KeepThread: Effect.fnUntraced(function* ({ threadId }) {
      const other = yield* partnerOf(threadId)
      if (other === null) return yield* new Rejected({ message: 'This chat is no longer compared with another one.' })
      yield* threads.archive(other, true)
      // Or the next chat would start with the agent that was turned down.
      yield* sql`INSERT INTO asides ${sql.insert({ threadId: other })} ON CONFLICT DO NOTHING`.pipe(
        Effect.andThen(sql`DELETE FROM pairs WHERE one IN (${threadId}, ${other})`),
        sql.withTransaction,
        Effect.orDie,
      )
      yield* reloadPairs
      return other
    }),
  })
})
