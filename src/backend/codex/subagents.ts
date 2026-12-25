import { Option, Schema } from 'effect'
import { ItemId, type ItemStatus } from '../../shared/domain.ts'
import type { ProviderEvent } from '../Driver.ts'
import { type Subagent, withStep } from '../subagents.ts'

const { Literal, NullOr, String: Str, Struct, optionalKey } = Schema
const decode = <A>(schema: Schema.Decoder<A>) => Schema.decodeUnknownOption(schema)

const Scoped = decode(Struct({ threadId: Str }))
const Ended = decode(Struct({ turn: Struct({ status: Str }) }))
/** Which of the two Codex has depends on the model. */
const Activity = decode(
  Struct({ item: Struct({ type: Literal('subAgentActivity'), agentThreadId: Str, agentPath: Str }) }),
)
const Spawned = decode(
  Struct({
    item: Struct({
      type: Literal('collabAgentToolCall'),
      tool: Literal('spawnAgent'),
      receiverThreadIds: Schema.Array(Str),
      prompt: optionalKey(NullOr(Str)),
    }),
  }),
)

const NEW: Subagent = { _tag: 'Subagent', name: 'Subagent', prompt: '', steps: [], result: '' }

/** Subagents run in threads of their own, next to that of the conversation. Each becomes one item in it. */
export const makeSubagents = () => {
  const known = new Map<string, { readonly status: ItemStatus; readonly content: Subagent }>()

  const show = (threadId: string, status: ItemStatus | null, patch: Partial<Subagent>): ProviderEvent => {
    const before = known.get(threadId) ?? { status: 'running', content: NEW }
    const now = { status: status ?? before.status, content: { ...before.content, ...patch } }
    known.set(threadId, now)
    return { _tag: 'ItemUpdated', item: { id: ItemId.make(threadId), ...now } }
  }

  /** Learns the name or the task of a subagent from the one that started it. */
  const named = (params: unknown): ProviderEvent | null => {
    const activity = Option.getOrNull(Activity(params))?.item
    if (activity) {
      const name = activity.agentPath.split('/').at(-1)?.replaceAll('_', ' ') || NEW.name
      if (known.get(activity.agentThreadId)?.content.name === name) return null
      return show(activity.agentThreadId, null, { name })
    }
    const spawned = Option.getOrNull(Spawned(params))?.item
    const threadId = spawned?.receiverThreadIds[0]
    return spawned && threadId !== undefined ? show(threadId, null, { prompt: spawned.prompt ?? '' }) : null
  }

  /** What a notification of the subagent itself changes in how it is shown. */
  const did = (params: unknown, event: ProviderEvent | null): ProviderEvent | null => {
    const threadId = Option.getOrNull(Scoped(params))?.threadId
    if (threadId === undefined) return null
    switch (event?._tag) {
      case 'TurnStarted':
        return show(threadId, 'running', {})
      case 'TurnEnded': {
        const isStopped = Option.getOrNull(Ended(params))?.turn.status === 'interrupted'
        if (isStopped) return show(threadId, 'interrupted', {})
        return event.failure === null
          ? show(threadId, 'completed', {})
          : show(threadId, 'failed', { result: event.failure.reason })
      }
      case 'ItemUpdated': {
        const { content, status } = event.item
        if (status !== 'running')
          return content._tag === 'AgentMessage' ? show(threadId, null, { result: content.text }) : null
        const next = withStep(known.get(threadId)?.content ?? NEW, content)
        return next && show(threadId, null, next)
      }
      default:
        return named(params)
    }
  }
  return { named, did, nameOf: (threadId: string) => known.get(threadId)?.content.name ?? NEW.name }
}
