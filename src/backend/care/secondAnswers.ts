import { Effect, Fiber, FiberMap, Schema, Semaphore, Stream, SubscriptionRef } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type Catalog,
  type Item,
  isActive,
  isChecking,
  mayGoOn,
  PROVIDER_NAMES,
  type Settings,
  type Thread,
  ThreadId,
} from '../../shared/domain.ts'
import { isOwnWords } from '../../shared/limits.ts'
import { Rejected } from '../../shared/rejected.ts'
import type { Rival } from '../../shared/rpc/start.ts'
import { answeredLast, saidLast } from '../../shared/secondAnswer.ts'
import { answersRequest, claimIn } from '../draft/prompt.ts'
import { makeWriter } from '../draft/write.ts'
import { Threads } from '../Threads.ts'

type Items = ReadonlyArray<Item>

const Pending = Schema.Struct({
  threadId: ThreadId,
  main: ThreadId,
  question: Schema.String,
  /** What `main` said to it. */
  answer: Schema.String,
  /** Set until `main` says how the two compare, which a quit can cut off. */
  isAnswered: Schema.BooleanFromBit,
})
type Pending = typeof Pending.Type
const decode = Schema.decodeUnknownEffect(Schema.Array(Pending))

const LOW = ['none', 'minimal', 'low']
/** With a low effort an agent may answer without a look at any file. */
export const atLeastMedium = ({ defaults, models }: Catalog, settings: Settings): Settings => {
  const model = models.find(({ id }) => id === (settings.model ?? defaults.model))
  const effort = settings.effort ?? (settings.model === null ? defaults.effort : null) ?? model?.defaultEffort ?? null
  if (effort === null || !LOW.includes(effort)) return settings
  return { ...settings, effort: model?.efforts.find((other) => !LOW.includes(other)) ?? settings.effort }
}

const LOOKS: ReadonlyArray<Item['content']['_tag']> = ['Command', 'Tool', 'Subagent', 'Workflow', 'FileChange']
const lookedAnywhere = (items: Items) =>
  items.some(({ content, status }) => LOOKS.includes(content._tag) && status !== 'declined')
const hasTheirWords = (items: Items) =>
  items.some(({ content }) => content._tag === 'Answers' || (content._tag === 'UserMessage' && isOwnWords(content)))

const isAtWork = ({ state }: Thread) => isActive(state) || mayGoOn(state)

/** Has the other agent answer a question too without the answer that there is, and tells how the two compare. */
export const makeSecondAnswers = Effect.fnUntraced(function* (
  itemsOf: (id: ThreadId) => Effect.Effect<Items, Rejected>,
) {
  const sql = yield* SqlClient.SqlClient
  const threads = yield* Threads
  const write = yield* makeWriter
  const scope = yield* Effect.scope
  /** So that a second click never asks twice. */
  const asking = yield* Semaphore.make(1)

  const read = sql`SELECT * FROM second_answers`.pipe(Effect.flatMap(decode), Effect.orDie)
  const all = yield* SubscriptionRef.make(yield* read)
  const reload = Effect.flatMap(read, (rows) => SubscriptionRef.set(all, rows))
  const pendingIn = (id: ThreadId) => SubscriptionRef.getUnsafe(all).find(({ threadId }) => threadId === id)

  const ask = Effect.fnUntraced(function* (id: ThreadId, { accountId, settings }: Rival) {
    const thread = yield* threads.findThread(id)
    if (isActive(thread.state) || isChecking(thread.state))
      return yield* new Rejected({ message: 'This chat is still working.' })
    const answered = thread.provider === 'local' ? null : answeredLast(yield* itemsOf(id))
    if (!answered) return yield* new Rejected({ message: 'There is no answer here that another agent could check.' })
    for (const { main, threadId } of yield* read)
      if (main === id && !(yield* threads.findThread(threadId)).archived)
        return yield* new Rejected({ message: 'Another agent is still on this chat’s last question.' })
    const { answer, first, question } = answered
    const catalog = yield* Effect.option(threads.listModels(thread.projectId, accountId))
    const { id: threadId } = yield* threads.forkThread(id, first, true)
    yield* Effect.gen(function* () {
      const chosen = { ...settings, speed: null, ultracode: null }
      yield* threads.configureThread(
        threadId,
        accountId,
        catalog._tag === 'Some' ? atLeastMedium(catalog.value, chosen) : chosen,
      )
      yield* threads.setPermission(threadId, 'ask')
      yield* threads.renameThread(threadId, `Second answer: ${thread.title}`)
      const row = { threadId, main: id, question: question.text, answer }
      // What a new chat starts with follows the main one.
      yield* sql`INSERT INTO asides ${sql.insert({ threadId })}`.pipe(
        Effect.andThen(sql`INSERT INTO second_answers ${sql.insert(row)}`),
        sql.withTransaction,
        Effect.orDie,
      )
      // First, as its answer is no news of its own.
      yield* reload
      yield* threads.queueMessage(threadId, question, 'afterTurn')
    }).pipe(Effect.onError(() => Effect.andThen(Effect.ignore(threads.deleteThread(threadId)), reload)))
  })

  const compare = Effect.fnUntraced(function* ({ answer, main, question, threadId }: Pending, since: Items) {
    const other = yield* threads.findThread(threadId)
    const agent = PROVIDER_NAMES[other.provider]
    const second = saidLast(since)
    if (second === null) return `${agent} has answered`
    const { projectId, provider } = yield* threads.findThread(main)
    const place = { projectId, threadId: provider === 'claude' ? main : threadId }
    return yield* write(place, answersRequest(question, answer, second)).pipe(
      Effect.map(claimIn),
      Effect.catch((error) => Effect.as(Effect.logWarning('two answers were not compared', error), null)),
      Effect.map((result) => {
        if (result === null) return `${agent} has answered`
        const how = !lookedAnywhere(since)
          ? ', without opening a file'
          : result.isSame
            ? ' says the same'
            : ' says otherwise'
        return `${agent}${how}: ${result.claim}`
      }),
    )
  })

  const telling = yield* FiberMap.make<ThreadId>()
  /** Once `main` is at rest: in the middle of a turn nobody would find it, or hear of it. */
  const tell = Effect.fnUntraced(function* ({ main, threadId }: Pending, text: string) {
    while (isAtWork(yield* threads.findThread(main))) {
      yield* threads.workspace.pipe(
        Stream.filter((workspace) => !workspace.threads.some((thread) => thread.id === main && isAtWork(thread))),
        Stream.runHead,
      )
      // The end of that turn is news of its own, which goes first.
      yield* Effect.sleep('1 second')
    }
    // It can be told while the two are compared once more, as the user wrote on.
    if (!pendingIn(threadId)) return
    yield* threads
      .tell(main, text, { chat: threadId })
      .pipe(
        Effect.andThen(sql`DELETE FROM second_answers WHERE threadId = ${threadId}`),
        Effect.andThen(reload),
        Effect.uninterruptible,
      )
  })
  const quietly = <A, E>(work: Effect.Effect<A, E>) =>
    Effect.catchCause(work, (cause) => Effect.logWarning('a second answer may be missing', cause))

  const end = Effect.fnUntraced(function* (id: ThreadId) {
    const pending = pendingIn(id)
    if (!pending) return
    yield* sql`UPDATE second_answers SET isAnswered = 1 WHERE threadId = ${id}`
    yield* reload
    const itemsSince = Effect.map(itemsOf(id), (items) =>
      items.slice(
        items.findLastIndex(({ content }) => content._tag === 'UserMessage' && content.text === pending.question) + 1,
      ),
    )
    const text = yield* compare(pending, yield* itemsSince)
    yield* FiberMap.run(telling, id, quietly(tell(pending, text)))
    // Comparing took a while.
    const { archived, state } = yield* threads.findThread(id)
    if (archived || isActive(state) || threads.isLookedAt(id) || hasTheirWords(yield* itemsSince)) return
    yield* threads.archive(id, true)
  })
  const endQuietly = (id: ThreadId) => quietly(end(id))

  // What a quit kept from being compared. The start doesn’t wait for it.
  yield* Effect.forEach(
    SubscriptionRef.getUnsafe(all).filter(({ isAnswered }) => isAnswered),
    ({ threadId }) => endQuietly(threadId),
  ).pipe(Effect.forkScoped)

  return {
    changes: SubscriptionRef.changes(all),
    /** It has to end once started, also when the window goes. */
    ask: (id: ThreadId, other: Rival) =>
      ask(id, other).pipe(asking.withPermit, Effect.forkIn(scope), Effect.flatMap(Fiber.join)),
    /** Whether the end of a good turn is told of in the other chat. */
    decides: ({ id }: { readonly id: ThreadId }) => pendingIn(id) !== undefined,
    /** Once a good turn of a chat is over, before it is settled. */
    afterTurn: endQuietly,
  }
})
