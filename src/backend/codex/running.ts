import { Effect, Option, Schema, type Scope } from 'effect'
import type { BackgroundTask, ItemId } from '../../shared/domain.ts'
import type { AppServer, Incoming } from './AppServer.ts'
import { bare } from './command.ts'
import { itemId } from './translate.ts'

const { Array: List, Literal, String: Str, Struct, optionalKey } = Schema
const Terminals = Struct({
  /** An older Codex may not say which step it was. */
  data: List(Struct({ itemId: optionalKey(Str), processId: Str, command: Str })),
})
const Terminated = Struct({ terminated: optionalKey(Schema.Boolean) })
const commandIn = Schema.decodeUnknownOption(
  Struct({ threadId: Str, turnId: Str, item: Struct({ type: Literal('commandExecution'), id: Str }) }),
)
const turnIn = Schema.decodeUnknownOption(Struct({ threadId: Str, turn: Struct({ id: Str }) }))

/** The commands and subagents of a conversation. `turn/interrupt` ends neither: both go on with their work. */
export const makeRunning = (
  server: Pick<AppServer, 'request'>,
  conversation: string,
  scope: Scope.Scope,
  /** Told of a subagent that goes on although it was to end. */
  onUnstopped: (threadId: string) => Effect.Effect<unknown>,
) => {
  /** By Codex's id. `isOld`: left running by an earlier turn. */
  const commands = new Map<string, { readonly threadId: string; readonly step: ItemId; readonly isOld: boolean }>()
  /** The turn that each subagent is at. */
  const subagents = new Map<string, string>()
  /** Those that Stop could not end. No turn waits for them. */
  const abandoned = new Set<string>()
  const ended = new Set<ItemId>()
  /** What Codex last said that runs in the background. */
  let terminals: (typeof Terminals.Type)['data'] = []

  const list = (threadId: string) =>
    Effect.map(server.request('thread/backgroundTerminals/list', { threadId }, Terminals), ({ data }) => data)
  const terminate = (threadId: string, processId: string) =>
    Effect.map(
      server.request('thread/backgroundTerminals/terminate', { threadId, processId }, Terminated),
      ({ terminated }) => terminated === true,
    )

  /** Gives the subagent that it says began a turn. */
  const hear = ({ method, params, subagent }: Incoming): string | null => {
    if (method === 'item/started' || method === 'item/completed') {
      const command = Option.getOrNull(commandIn(params))
      if (!command) return null
      const { item, threadId, turnId } = command
      if (method === 'item/completed') {
        commands.delete(item.id)
        terminals = terminals.filter((it) => it.itemId !== item.id)
      } else commands.set(item.id, { threadId, step: itemId(turnId, item.id), isOld: false })
    } else if (subagent && (method === 'turn/started' || method === 'turn/completed')) {
      const at = Option.getOrNull(turnIn(params))
      if (!at) return null
      abandoned.delete(at.threadId)
      if (method === 'turn/completed') subagents.delete(at.threadId)
      else {
        subagents.set(at.threadId, at.turn.id)
        return at.threadId
      }
    }
    return null
  }

  /** Ends what a thread began in this turn. Gives what still runs there, or null when Codex doesn't say. */
  const endIn = (threadId: string) =>
    Effect.gen(function* () {
      const turnId = subagents.get(threadId)
      // First, or it goes on with something else.
      if (turnId !== undefined)
        yield* Effect.ignore(server.request('turn/interrupt', { threadId, turnId }, Schema.Unknown))
      return yield* Effect.filter(
        yield* list(threadId),
        Effect.fnUntraced(function* ({ itemId: id, processId }) {
          if (id === undefined || commands.get(id)?.isOld) return true
          if (!(yield* terminate(threadId, processId))) return true
          const step = commands.get(id)?.step
          if (step) ended.add(step)
          terminals = terminals.filter((it) => it.itemId !== id)
          return false
        }),
        { concurrency: 'unbounded' },
      )
    }).pipe(
      Effect.timeout('5 seconds'),
      Effect.catch((error) => Effect.as(Effect.logWarning(`Codex did not end what it runs: ${error.message}`), null)),
    )

  const endSubagent = (threadId: string) =>
    Effect.suspend(() => {
      const turnId = subagents.get(threadId)
      const begun = [...commands].flatMap(([id, it]) => (it.threadId === threadId && !it.isOld ? [id] : []))
      // Codex can refuse because it was just done, so what counts is whether it then tells of the end.
      const check = Effect.suspend(() => {
        const isAtWork = turnId !== undefined && subagents.get(threadId) === turnId
        if (isAtWork) abandoned.add(threadId)
        return isAtWork || begun.some((id) => commands.has(id)) ? onUnstopped(threadId) : Effect.void
      })
      // Longer than `endIn` takes, as what Codex says meanwhile can wait for that.
      return Effect.andThen(Effect.forkIn(Effect.delay(check, '10 seconds'), scope), endIn(threadId))
    })

  /** Gives the commands that go on after it. */
  const endTurn = Effect.fnUntraced(function* (isStopped: boolean) {
    const now = [...commands].filter(([, { isOld }]) => !isOld)
    const threads = new Set([...subagents.keys(), ...now.map(([, { threadId }]) => threadId)])
    const left = new Map(
      isStopped
        ? yield* Effect.forEach(
            threads,
            (id) => Effect.map(id === conversation ? endIn(id) : endSubagent(id), (it) => [id, it] as const),
            { concurrency: 'unbounded' },
          )
        : [],
    ).get(conversation)
    const isLeft = (id: string) => !left || left.some((it) => it.itemId === undefined || it.itemId === id)
    const goesOn = [...commands].flatMap(([id, { isOld, step, threadId }]) =>
      threadId === conversation && (isOld || isLeft(id)) ? [step] : [],
    )
    for (const [id, command] of now) if (!subagents.has(command.threadId)) commands.set(id, { ...command, isOld: true })
    return goesOn
  })

  return {
    hear,
    endSubagent,
    hasSubagents: () => [...subagents.keys()].some((id) => !abandoned.has(id)),
    /** Nothing that runs now belongs to a later turn. */
    leave: () => {
      for (const [id, command] of commands) commands.set(id, { ...command, isOld: true })
    },
    endTurn,
    /** Asks for all that runs in the background, also what the turn waits for. */
    look: Effect.tap(list(conversation), (all) => Effect.sync(() => (terminals = all))),
    /** What an earlier turn left running. The step of any other command says that it runs. */
    leftBehind: (): ReadonlyArray<BackgroundTask> =>
      terminals
        .filter(({ itemId: id }) => id === undefined || commands.get(id)?.isOld !== false)
        .map(({ command, processId }) => ({ id: processId, name: bare(command) })),
    /** For the user: a command that was left running, or a subagent with the commands that it began. */
    stop: Effect.fnUntraced(function* (processId: string) {
      if (subagents.has(processId)) return yield* Effect.asVoid(endSubagent(processId))
      const id = terminals.find((it) => it.processId === processId)?.itemId
      const step = id === undefined ? undefined : commands.get(id)?.step
      // Before Codex answers, as it can tell of the end first.
      if (step) ended.add(step)
      const forget = Effect.sync(() => step && ended.delete(step))
      const isEnded = yield* Effect.tapError(terminate(conversation, processId), () => forget)
      if (!isEnded) yield* forget
    }),
    /** Whether the user ended this command, which Codex mostly tells as a failure. */
    wasEnded: (step: ItemId) => ended.has(step),
  }
}
