import { Option, Schema } from 'effect'
import {
  type Answer,
  type Approval,
  ApprovalId,
  answersIn,
  type Decision,
  type ItemContent,
  ItemId,
  type ItemStatus,
  type Obstacle,
  type TokenUse,
} from '../../shared/domain.ts'
import { judged } from '../../shared/hiddenFailure.ts'
import { SUMMARISED } from '../../shared/transcript.ts'
import { messageIn } from '../connectors.ts'
import type { EndedCall, ProviderEvent, ShellCommand, WrittenFile } from '../Driver.ts'
import { saysOf } from '../legible.ts'
import { signInNotice } from '../SharedContext.ts'
import type { Incoming, Reply } from './AppServer.ts'
import { bare } from './command.ts'
import { withoutDirectives } from './directives.ts'

// Codex adds fields, item types and enum values almost weekly. These schemas name only what we use, and anything that
// does not match is skipped instead of failing the turn.
const { String: Str, NullOr, Struct, Literal, optionalKey } = Schema
const nullable = <S extends Schema.Constraint>(schema: S) => optionalKey(NullOr(schema))

const CodexItem = Schema.Union([
  Struct({
    type: Literal('agentMessage'),
    id: Str,
    text: Str,
    questions: nullable(Schema.Array(Struct({ title: Str, options: nullable(Schema.Array(Str)) }))),
  }),
  Struct({ type: Literal('plan'), id: Str, text: Str }),
  Struct({ type: Literal('reasoning'), id: Str, summary: Schema.Array(Str) }),
  Struct({
    type: Literal('commandExecution'),
    id: Str,
    command: Str,
    cwd: nullable(Str),
    status: Str,
    aggregatedOutput: nullable(Str),
    exitCode: nullable(Schema.Number),
    durationMs: optionalKey(Schema.Unknown),
  }),
  Struct({
    type: Literal('fileChange'),
    id: Str,
    status: Str,
    changes: Schema.Array(
      Struct({
        path: Str,
        kind: Struct({ type: Schema.Literals(['add', 'delete', 'update']) }),
        diff: Str,
      }),
    ),
  }),
  Struct({
    type: Literal('mcpToolCall'),
    id: Str,
    server: Str,
    tool: Str,
    status: Str,
    arguments: Schema.Unknown,
    result: nullable(Struct({ content: Schema.Array(Schema.Unknown) })),
    error: nullable(Struct({ message: Str })),
  }),
  Struct({
    type: Literal('webSearch'),
    id: Str,
    query: Str,
    // Read apart, so that something new in them costs no more than itself.
    action: optionalKey(Schema.Unknown),
    results: optionalKey(Schema.Unknown),
  }),
  Struct({
    type: Literal('imageGeneration'),
    id: Str,
    status: Str,
    revisedPrompt: nullable(Str),
    savedPath: nullable(Str),
    /** The image itself. Not there when Codex only names a file at OpenAI. */
    result: nullable(Str),
    failure: nullable(Struct({ type: Str })),
  }),
  Struct({ type: Literal('imageView'), id: Str, path: Str }),
  Struct({
    type: Literal('sleep'),
    id: Str,
    durationMs: nullable(Schema.Number),
    startedAtMs: nullable(Schema.Number),
  }),
  Struct({ type: Literal('contextCompaction'), id: Str }),
])
type CodexItem = typeof CodexItem.Type

const ItemEvent = Struct({ turnId: Str, item: CodexItem })
const Delta = Struct({ turnId: Str, itemId: Str, delta: Str })
const SummaryPart = Struct({ turnId: Str, itemId: Str, summaryIndex: Schema.Number })
const TurnCompleted = Struct({
  turn: Struct({ status: Str, error: nullable(Struct({ message: Str, codexErrorInfo: optionalKey(Schema.Unknown) })) }),
})
/** Without `willRetry`, the end of the turn tells. */
const Retrying = Struct({
  error: Struct({ message: Str, additionalDetails: nullable(Str) }),
  willRetry: Literal(true),
})
const Resolved = Struct({ requestId: Schema.Union([Schema.Number, Str]) })
const TokenUsage = Struct({
  tokenUsage: Struct({ last: Struct({ totalTokens: Schema.Number }), modelContextWindow: nullable(Schema.Number) }),
})
const Breakdown = Struct({ inputTokens: Schema.Number, cachedInputTokens: Schema.Number, outputTokens: Schema.Number })
const TokensUsed = Struct({ threadId: Str, tokenUsage: Struct({ total: Breakdown, last: Breakdown }) })
const PlanUpdated = Struct({
  turnId: Str,
  plan: Schema.Array(Struct({ step: Str, status: Schema.Literals(['pending', 'inProgress', 'completed']) })),
})
const Rerouted = Struct({ fromModel: Str, toModel: Str })
const McpStatus = Struct({ name: Str, status: Str, error: nullable(Str) })

export const GOAL_CHANGED = 'thread/goal/updated'
/** What Codex starts turn after turn for, by itself, for as long as it is active. */
const Goal = Struct({ goal: Struct({ status: Str }) })
export const isActiveGoal = Schema.is(Struct({ goal: Struct({ status: Literal('active') }) }))

export const itemId = (turnId: string, id: string) => ItemId.make(`${turnId}/${id}`)
/** Undefined for an item that isn't Codex's. */
export const turnIdOf = (id: ItemId) => /^(.+?)\//.exec(id)?.[1]

const statusOf = (status: string): ItemStatus => {
  switch (status) {
    case 'inProgress':
      return 'running'
    case 'failed':
    case 'declined':
      return status
    default:
      return 'completed'
  }
}

const TextBlock = Struct({ type: Literal('text'), text: Str })
const isText = Schema.is(TextBlock)
const isImage = Schema.is(Struct({ type: Literal('image'), data: Str }))
const blocksToText = (blocks: ReadonlyArray<unknown>) =>
  blocks.map((block) => (isText(block) ? block.text : isImage(block) ? '[image]' : JSON.stringify(block))).join('\n')
const imagesOf = (item: CodexItem) => {
  if (item.type === 'mcpToolCall') return (item.result?.content ?? []).filter(isImage).map(({ data }) => data)
  // Codex's types don't say which of the two it is: base64 alone, or a `data:` URL.
  return item.type === 'imageGeneration' && item.result ? [item.result.replace(/^data:[^,]*,/, '')] : []
}
const endOf = (item: CodexItem): ItemStatus => {
  if (item.type === 'imageGeneration' && item.failure) return 'failed'
  return 'status' in item ? statusOf(item.status) : 'completed'
}

const pageIn = Schema.decodeUnknownOption(Struct({ url: Str, title: nullable(Str) }))
const actionIn = Schema.decodeUnknownOption(
  Schema.Union([
    Struct({ type: Literal('openPage'), url: Str }),
    Struct({ type: Literal('findInPage'), pattern: Str }),
  ]),
)
const searchOf = ({ action, query, results }: Extract<CodexItem, { type: 'webSearch' }>) => {
  const pages = new Map(
    (Array.isArray(results) ? results : []).flatMap((result) =>
      Option.toArray(pageIn(result)).map(({ title, url }) => [url, title ? `${title} — ${url}` : url] as const),
    ),
  )
  const did = Option.getOrNull(actionIn(action))
  const [page] = pages.values()
  const input = did?.type === 'openPage' ? did.url : did && page !== undefined ? `“${did.pattern}” in ${page}` : query
  return { input, output: [...pages.values()].join('\n') }
}

/** `90_000` is `1 minute 30 seconds`. */
const lasting = (milliseconds: number) => {
  const seconds = Math.round(milliseconds / 1000)
  const parts = [
    [Math.floor(seconds / 3600), 'hour'],
    [Math.floor(seconds / 60) % 60, 'minute'],
    [seconds % 60, 'second'],
  ] as const
  return parts.flatMap(([count, unit]) => (count > 0 ? [`${count} ${unit}${count === 1 ? '' : 's'}`] : [])).join(' ')
}

/** Above the output, in the words that Claude has. Codex says -1 when nothing could be started. */
const exitOf = ({ exitCode, status }: Extract<CodexItem, { type: 'commandExecution' }>) =>
  status === 'failed' && (exitCode ?? 0) > 0 ? `Exit code ${exitCode}` : ''
/** For one that the user stopped, which Codex tells as failed. */
export const withoutExit = (content: ItemContent): ItemContent =>
  content._tag === 'Command' ? { ...content, output: content.output.replace(/^Exit code \d+(\n|$)/, '') } : content

const contentOf = (item: CodexItem): ItemContent => {
  switch (item.type) {
    case 'agentMessage':
      return {
        _tag: 'AgentMessage',
        text: withoutDirectives(item.text),
        ...(item.questions?.length && {
          asks: item.questions.map(({ options, title }, index) => ({
            id: String(index),
            text: title,
            options: (options ?? []).map((label) => ({ label, description: '' })),
            many: false,
            open: true,
            secret: false,
          })),
        }),
      }
    case 'plan':
      return { _tag: 'Proposal', text: item.text }
    case 'reasoning':
      return { _tag: 'Reasoning', text: item.summary.join('\n\n') }
    case 'commandExecution':
      return {
        _tag: 'Command',
        command: bare(item.command),
        output: [exitOf(item), item.aggregatedOutput].filter(Boolean).join('\n'),
      }
    case 'fileChange':
      return {
        _tag: 'FileChange',
        // For a moved file, the diff ends with where it went.
        changes: item.changes.map(({ path, kind, diff }) => ({ path, kind: kind.type, diff })),
      }
    case 'mcpToolCall':
      return {
        _tag: 'Tool',
        name: `${item.server} · ${item.tool}`,
        input: JSON.stringify(item.arguments, null, 2) ?? '',
        output: item.error?.message ?? blocksToText(item.result?.content ?? []),
      }
    case 'webSearch':
      return { _tag: 'Tool', name: 'Web search', ...searchOf(item) }
    case 'sleep':
      return { _tag: 'Tool', name: `Wait ${lasting(item.durationMs ?? 0)}`.trim(), input: '', output: '' }
    case 'imageView':
      // As Claude's own tool is shown.
      return { _tag: 'Tool', name: `Read ${item.path}`, input: '', output: '' }
    case 'imageGeneration': {
      const { failure, revisedPrompt, savedPath } = item
      const why =
        failure?.type === 'usageLimitExceeded'
          ? 'Your plan has no images left for now.'
          : failure && `Codex said: ${failure.type}`
      return { _tag: 'Tool', name: 'Make an image', input: revisedPrompt ?? '', output: why ?? savedPath ?? '' }
    }
    case 'contextCompaction':
      return { _tag: 'Notice', text: SUMMARISED.codex }
  }
}

const read = <A, B>(
  schema: Schema.Decoder<A>,
  params: unknown,
  use: (value: A) => ProviderEvent | null,
  otherwise: () => B,
) => Schema.decodeUnknownOption(schema)(params).pipe(Option.map(use), Option.getOrElse(otherwise))

/** Something that the app shows or counts, but in a shape that it doesn't know. */
export interface Unreadable {
  readonly _tag: 'Unreadable'
  /** Its names in the protocol, without what it says. */
  readonly what: string
  /** Whether the chat now lacks something. */
  readonly isMissed: boolean
}
const KNOWN_ITEMS = new Set<string>(CodexItem.members.map(({ fields }) => fields.type.literal))
/** The app shows these in another way, or on purpose not at all. */
const SKIPPED_ITEMS = new Set(['userMessage', 'hookPrompt', 'subAgentActivity', 'collabAgentToolCall'])
const MISSED = /([Dd]elta|^turn\/plan\/updated)$/
const AnyItem = Struct({ item: Struct({ type: Str }) })
const unreadable = (method: string, params: unknown): Unreadable | null => {
  const type = Schema.decodeUnknownOption(AnyItem)(params).pipe(
    Option.map(({ item }) => item.type),
    Option.getOrNull,
  )
  if (type === null) return { _tag: 'Unreadable', what: method, isMissed: MISSED.test(method) }
  if (SKIPPED_ITEMS.has(type)) return null
  // One that only began is told again when it is done.
  const isMissed = method === 'item/completed' && KNOWN_ITEMS.has(type)
  return { _tag: 'Unreadable', what: `${method} ${type}`, isMissed }
}

/** Errors of OpenAI's service, or on the way to it, that say nothing about the request. */
const TEMPORARY = new Set([
  'rateLimitExceeded',
  'serverOverloaded',
  'internalServerError',
  'httpConnectionFailed',
  'responseStreamConnectionFailed',
  'responseStreamDisconnected',
  'responseTooManyFailedAttempts',
])
/** How Codex says that a reply broke off, once it has tried often enough. Its `info` then is only “other”. */
const BROKEN_OFF = 'stream disconnected before completion'
/** `info` is a name, or an object with the name as its only key. */
const obstacleOf = (info: unknown, message = ''): Obstacle | null => {
  const name = typeof info === 'object' && info !== null ? Object.keys(info)[0] : info
  // Codex says when it resets in the text only.
  if (name === 'usageLimitExceeded') return { _tag: 'Limit', limit: null, resetsAt: null }
  if (name === 'unauthorized') return { _tag: 'SignedOut' }
  if (name === 'other' && message.startsWith(BROKEN_OFF)) return { _tag: 'Busy' }
  return typeof name === 'string' && TEMPORARY.has(name) ? { _tag: 'Busy' } : null
}

const Sentence = Str.check(Schema.isNonEmpty())
const Refusal = Schema.Union([
  Struct({ error: Struct({ message: Sentence }) }),
  Struct({ message: Sentence }),
  Struct({ detail: Sentence }),
])
const refusalIn = Schema.decodeUnknownOption(Schema.fromJsonString(Refusal))
/** Codex passes on what a service answers as it came, which is often JSON around a sentence. */
export const reasonIn = (message: string) =>
  refusalIn(message).pipe(
    Option.map((it) => ('error' in it ? it.error.message : 'message' in it ? it.message : it.detail)),
    Option.getOrElse(() => message),
  )

/** What a conversation has used so far. Without a cost: Codex doesn't tell. */
export const tokensUsed = (method: string, params: unknown, isResumed: boolean) => {
  if (method !== 'thread/tokenUsage/updated') return null
  const useOf = (it: typeof Breakdown.Type): TokenUse => ({
    // Codex counts what came from the cache as input too.
    input: it.inputTokens - it.cachedInputTokens,
    cached: it.cachedInputTokens,
    output: it.outputTokens,
    cost: null,
  })
  return read(
    TokensUsed,
    params,
    ({ threadId, tokenUsage: { last, total } }) => ({
      _tag: 'TokensUsed',
      conversation: threadId,
      total: useOf(total),
      // Not the total: a subagent can start with a copy of the conversation.
      first: isResumed ? null : useOf(last),
    }),
    () => unreadable(method, params),
  )
}

const speechIn = Schema.decodeUnknownOption(
  Struct({
    turnId: Str,
    item: Struct({ type: Schema.Literals(['agentMessage', 'reasoning']), id: Str, text: optionalKey(Str) }),
  }),
)
interface Writing {
  readonly id: ItemId
  readonly turnId: string
  readonly tag: 'AgentMessage' | 'Reasoning'
}
/**
 * Empties what the model had begun to say when its connection broke, once something is in its place: Codex never says
 * that the first half is void. It has only one such item at a time, so another that starts tells. A thought replaces a
 * message only when it is whole: until then the turn may well end without another.
 */
export const makeHalves = () => {
  let begun: Writing | null = null
  let halves: ReadonlyArray<Writing> = []
  return (method: string, params: unknown): ReadonlyArray<ProviderEvent> => {
    if (method !== 'item/started' && method !== 'item/completed') return []
    const said = Option.getOrNull(speechIn(params))
    if (!said) return []
    const { item, turnId } = said
    const id = itemId(turnId, item.id)
    const tag = item.type === 'reasoning' ? 'Reasoning' : 'AgentMessage'
    const isWhole = method === 'item/completed'
    if (isWhole) {
      if (begun?.id === id) begun = null
      if (tag === 'AgentMessage') return []
    } else {
      // A question, which comes whole and can wait for its answer while the model goes on.
      if (item.text) return []
      halves = [...halves, ...(begun ? [begun] : [])].filter((half) => half.id !== id && half.turnId === turnId)
      begun = { id, turnId, tag }
    }
    const isGone = (half: Writing) => isWhole || tag === 'AgentMessage' || half.tag === tag
    const gone = halves.filter(isGone)
    halves = halves.filter((half) => !isGone(half))
    return gone.map((half) => ({
      _tag: 'ItemUpdated',
      item: { id: half.id, status: 'completed', content: { _tag: half.tag, text: '' } },
    }))
  }
}

export const REROUTED = 'model/rerouted'
export const MCP_STATUS = 'mcpServer/startupStatus/updated'
/** Part of its error when an MCP server needs a sign-in. */
export const SIGNED_OUT = 'not logged in'

/** A wait from this on is a rest. */
const A_WHILE = 60_000

/** Where a file went, at the end of its diff. */
const MOVED = /\nMoved to: (.+)\s*$/
/** A command that ran, or an edit or a connector's tool that went well, once it is over. */
export const endedCall = (params: unknown, isSubagent: boolean): EndedCall | null => {
  const event = Option.getOrNull(Schema.decodeUnknownOption(ItemEvent)(params))
  if (!event) return null
  const { item, turnId } = event
  const step = isSubagent ? null : itemId(turnId, item.id)
  if (item.type === 'commandExecution' && item.status !== 'declined') {
    const took = typeof item.durationMs === 'number' ? item.durationMs : 0
    const line = bare(item.command)
    return { _tag: 'Command', line, output: item.aggregatedOutput ?? '', since: Date.now() - took, step }
  }
  if (item.type === 'fileChange' && item.status === 'completed') {
    const files = item.changes.flatMap(({ diff, kind, path }): ReadonlyArray<WrittenFile> => {
      const to = kind.type === 'update' ? MOVED.exec(diff)?.[1] : undefined
      if (to !== undefined) return [{ path, deleted: true }, { path: to }]
      return [{ path, ...(kind.type === 'delete' && { deleted: true }) }]
    })
    return { _tag: 'Edit', files, step }
  }
  if (item.type !== 'mcpToolCall' || item.status !== 'completed' || item.error) return null
  return { _tag: 'Tool', tool: item.tool, input: item.arguments, output: blocksToText(item.result?.content ?? []) }
}

/** Null for anything this app has no use for. `folder`: where Codex works. */
export const translateNotification = (
  method: string,
  params: unknown,
  ourServers: ReadonlyArray<string> = [],
  folder: string | null = null,
): ProviderEvent | Unreadable | null => {
  const when = <A>(schema: Schema.Decoder<A>, use: (value: A) => ProviderEvent | null) =>
    read(schema, params, use, () => unreadable(method, params))
  switch (method) {
    case 'turn/started':
      return { _tag: 'TurnStarted' }
    case 'turn/completed':
      return read(
        TurnCompleted,
        params,
        ({ turn: { error, status } }) => {
          if (status !== 'failed') return { _tag: 'TurnEnded', failure: null }
          const obstacle = obstacleOf(error?.codexErrorInfo, error?.message)
          return {
            _tag: 'TurnEnded',
            failure: {
              reason: error ? reasonIn(error.message) : 'Codex stopped without saying why. Try again.',
              ...(obstacle && { obstacle }),
            },
          }
        },
        // Skipped, it would leave the chat working for ever.
        () => ({ _tag: 'TurnEnded', failure: { reason: 'The turn ended, but Hearthside could not read how.' } }),
      )
    case 'item/started':
    case 'item/completed':
      return when(ItemEvent, ({ item, turnId }) => {
        const isStarted = method === 'item/started'
        // It says that it is done, and the user may still stop it.
        if (isStarted && item.type === 'contextCompaction') return { _tag: 'Retrying', retry: { _tag: 'Shortening' } }
        const seen = imagesOf(item)
        const cwd = item.type === 'commandExecution' && folder !== null && item.cwd !== folder ? item.cwd : null
        const content = { ...contentOf(item), ...(cwd && { cwd }) }
        const status = isStarted ? 'running' : endOf(item)
        return {
          _tag: 'ItemUpdated',
          item: {
            id: itemId(turnId, item.id),
            ...(status === 'completed' ? judged(content) : { status, content }),
          },
          ...(seen.length > 0 && { seen }),
          ...(isStarted &&
            item.type === 'sleep' &&
            (item.durationMs ?? 0) >= A_WHILE && {
              restsUntil: (item.startedAtMs ?? Date.now()) + (item.durationMs ?? 0),
            }),
        }
      })
    case 'item/agentMessage/delta':
    case 'item/plan/delta':
    case 'item/reasoning/summaryTextDelta':
    case 'item/commandExecution/outputDelta':
      return when(Delta, (d) => ({ _tag: 'ItemDelta', itemId: itemId(d.turnId, d.itemId), text: d.delta }))
    case 'item/reasoning/summaryPartAdded':
      return when(SummaryPart, (part) =>
        part.summaryIndex === 0 ? null : { _tag: 'ItemDelta', itemId: itemId(part.turnId, part.itemId), text: '\n\n' },
      )
    case 'turn/plan/updated':
      return when(PlanUpdated, ({ plan, turnId }) => ({
        _tag: 'ItemUpdated',
        item: {
          id: itemId(turnId, 'plan'),
          status: 'running',
          content: {
            _tag: 'Plan',
            steps: plan.map(({ status, step }) => ({
              text: step,
              status: status === 'inProgress' ? 'running' : status,
            })),
          },
        },
      }))
    case 'serverRequest/resolved':
      return when(Resolved, ({ requestId }) => ({
        _tag: 'ApprovalResolved',
        id: ApprovalId.make(String(requestId)),
      }))
    case 'thread/tokenUsage/updated':
      return when(TokenUsage, ({ tokenUsage: { last, modelContextWindow: size } }) =>
        // `last` is the newest request, which had the whole conversation in it.
        size ? { _tag: 'ContextUsed', context: { used: last.totalTokens, size } } : null,
      )
    case 'error':
      return read(
        Retrying,
        params,
        ({ error: { additionalDetails, message } }) => {
          // Only these words tell: a service that was reached often has no status either.
          if (message.endsWith('waiting for network') || additionalDetails?.startsWith('Connection failed'))
            return { _tag: 'Retrying', retry: { _tag: 'Offline' } }
          // Only the text has the numbers. The first try is over before anybody has read it.
          const [, attempt, of] = /(\d+)\/(\d+)$/.exec(message) ?? []
          return Number(attempt) > 1
            ? { _tag: 'Retrying', retry: { _tag: 'Busy', attempt: Number(attempt), of: Number(of) } }
            : null
        },
        () => null,
      )
    case GOAL_CHANGED:
      return when(Goal, () => null)
    case REROUTED:
      return when(Rerouted, ({ fromModel, toModel }) => ({
        _tag: 'Notice',
        text: `Codex answers with ${toModel}, not ${fromModel}.`,
      }))
    case MCP_STATUS:
      return when(McpStatus, ({ error, name, status }) => {
        // Codex starts one of its own with every login. Nobody added it, and it fails whenever its service does.
        if (status !== 'failed' || name === 'codex_apps') return null
        if (ourServers.includes(name) && error?.includes(SIGNED_OUT))
          return { _tag: 'Notice', text: signInNotice(name) }
        return { _tag: 'Notice', text: `MCP server "${name}" failed to start. ${error ?? ''}`.trim() }
      })
    default:
      return null
  }
}

const CommandApproval = Struct({
  /** An older Codex only asks for commands, and doesn't say so. */
  kind: optionalKey(Schema.Unknown),
  turnId: Str,
  itemId: Str,
  command: nullable(Str),
  cwd: nullable(Str),
  reason: nullable(Str),
  networkApprovalContext: nullable(Struct({ host: Str })),
  additionalPermissions: optionalKey(Schema.Unknown),
})
const Paths = nullable(Schema.Array(Str))
const Extra = Struct({
  network: nullable(Struct({ enabled: nullable(Schema.Boolean) })),
  fileSystem: nullable(
    Struct({
      read: Paths,
      write: Paths,
      entries: nullable(
        Schema.Array(
          Struct({ path: Struct({ type: Literal('path'), path: Str }), access: Schema.Literals(['read', 'write']) }),
        ),
      ),
    }),
  ),
})
/** What a command may do besides, in words. As it came when there is anything in it that has none. */
const describeExtra = (raw: unknown) => {
  const extra = Schema.decodeUnknownOption(NullOr(Extra), { onExcessProperty: 'error' })(raw ?? null)
  if (Option.isNone(extra)) return JSON.stringify(raw)
  const { fileSystem, network } = extra.value ?? {}
  const entries = fileSystem?.entries ?? []
  // Codex tells the same paths in both ways.
  const pathsFor = (access: 'read' | 'write') =>
    new Set([...(fileSystem?.[access] ?? []), ...entries.flatMap((it) => (it.access === access ? it.path.path : []))])
  return [
    ...(network?.enabled ? ['network'] : []),
    ...[...pathsFor('read')].map((path) => `reading ${path}`),
    ...[...pathsFor('write')].map((path) => `writing to ${path}`),
  ].join(', ')
}
const FileApproval = Struct({ turnId: Str, itemId: Str, reason: nullable(Str), grantRoot: nullable(Str) })
/** Without fields to fill in, this is a yes/no question: how Codex asks before running an MCP tool. */
const Elicitation = Struct({
  mode: Schema.Literals(['form', 'openai/form', 'openaiForm']),
  serverName: Str,
  message: Str,
  requestedSchema: Struct({ properties: Schema.Record(Str, Schema.Unknown) }),
  _meta: optionalKey(Schema.Unknown),
})
const ToolCall = Struct({
  codex_approval_kind: Literal('mcp_tool_call'),
  tool_params: Schema.Unknown,
  tool_name: optionalKey(Schema.Unknown),
  /** How long Codex can remember a yes, in one word or several. `always` would save it outside the app. */
  persist: optionalKey(Schema.Unknown),
})
const isToolCall = Schema.is(ToolCall)
/** Not every Codex names the tool apart from its question. */
const toolOf = ({ tool_name: name }: typeof ToolCall.Type, question: string) =>
  typeof name === 'string' ? name : (/ to run tool "([^"]+)"\?$/.exec(question)?.[1] ?? '')

const UserInput = Struct({
  questions: Schema.Array(
    Struct({
      id: Str,
      question: Str,
      isOther: Schema.Boolean,
      isSecret: Schema.Boolean,
      options: nullable(Schema.Array(Struct({ label: Str, description: Str }))),
    }),
  ),
})

type Action = Extract<Approval, { _tag: 'Action' }>
export type FileChanges = Extract<ItemContent, { _tag: 'FileChange' }>['changes']

export interface Ask {
  readonly _tag: 'Ask'
  readonly approval: Approval
  /** Set when it asks to run a command. */
  readonly command?: ShellCommand
  readonly answer: (answer: Answer) => Reply
}
/** Codex waits for an answer to every request, so one we can't show gets a safe refusal right away. */
export interface Refuse {
  readonly _tag: 'Refuse'
  readonly reply: Reply
  readonly notice: string
}

const refuse = (
  notice: string,
  reply: Reply = { error: { code: -32601, message: 'Not supported by this client' } },
): Refuse => ({
  _tag: 'Refuse',
  reply,
  notice,
})

const lines = (...parts: ReadonlyArray<string | null | undefined | false>) => parts.filter(Boolean).join('\n\n')

/** `changes` has the file changes seen so far, because the request for one names only its item. */
export const translateRequest = (
  { id, method, params }: Extract<Incoming, { _tag: 'Request' }>,
  changes: ReadonlyMap<ItemId, FileChanges>,
): Ask | Refuse => {
  const ask = (
    approval: Pick<Action, 'title' | 'detail' | 'changes' | 'message' | 'covers' | 'says' | 'item'>,
    answer: (decision: Decision) => Reply,
    options: Action['options'] = ['accept', 'acceptForSession', 'decline'],
  ): Ask => ({
    _tag: 'Ask',
    approval: { _tag: 'Action', id: ApprovalId.make(String(id)), reason: null, options, ...approval },
    answer: (given) => answer(typeof given === 'string' && given !== 'unanswered' ? given : 'decline'),
  })

  switch (method) {
    case 'item/commandExecution/requestApproval':
      return Schema.decodeUnknownOption(CommandApproval)(params).pipe(
        Option.map(
          ({ command, cwd, itemId: item, kind = 'command', networkApprovalContext: network, ...rest }): Ask => {
            const says = saysOf('Codex', rest.reason)
            const extra = describeExtra(rest.additionalPermissions)
            const also = extra && `Also allows: ${extra}`
            const reply = (decision: Decision): Reply => ({ result: { decision } })
            // Without the step: that may be running already.
            if (network)
              return ask({ title: 'Allow network access?', detail: lines(network.host, also), ...says }, reply)
            const isTyping = kind === 'writeStdin'
            const what = command && (isTyping ? command : bare(command))
            const detail = lines(what || 'Codex didn’t say which command.', cwd && `in ${cwd}`, also)
            const step = { item: itemId(rest.turnId, item) }
            if (kind === 'command' && !extra) {
              // As tried with 0.171.0: it asks again for the same with one more word, or in another folder.
              const covers = 'exactly this command, in this folder'
              return {
                ...ask({ title: 'Run this command?', detail, covers, ...says, ...step }, reply),
                ...(command && { command: { line: bare(command), cwd: cwd ?? null } }),
              }
            }
            // More than a command, so no rule of the project may answer it.
            const title = isTyping
              ? 'Type into a running terminal?'
              : kind === 'command'
                ? 'Run this command?'
                : 'Allow this?'
            return ask({ title, detail, ...says, ...(!isTyping && step) }, reply, ['accept', 'decline'])
          },
        ),
        Option.getOrElse(() =>
          refuse('Declined a command request this app could not read.', { result: { decision: 'decline' } }),
        ),
      )
    case 'item/fileChange/requestApproval':
      return Schema.decodeUnknownOption(FileApproval)(params).pipe(
        Option.map(({ grantRoot, itemId: item, reason, turnId }) => {
          const asked = changes.get(itemId(turnId, item)) ?? []
          return ask(
            {
              title: 'Apply these file changes?',
              detail: lines(
                asked.length === 0 && 'Codex didn’t say what changes.',
                grantRoot && `Allows writing to ${grantRoot}`,
              ),
              changes: asked,
              ...saysOf('Codex', reason),
              item: itemId(turnId, item),
            },
            (decision) => ({ result: { decision } }),
          )
        }),
        Option.getOrElse(() =>
          refuse('Declined a file change this app could not read.', { result: { decision: 'decline' } }),
        ),
      )
    case 'mcpServer/elicitation/request': {
      const decline: Reply = { result: { action: 'decline', content: null, _meta: null } }
      return Schema.decodeUnknownOption(Elicitation)(params).pipe(
        Option.filter((e) => Object.keys(e.requestedSchema.properties).length === 0),
        Option.map((e) => {
          const call = isToolCall(e._meta) ? e._meta : null
          const canLast = [call?.persist].flat().includes('session')
          const message = call && messageIn(toolOf(call, e.message), call.tool_params)
          const about = message && lines(e.message, message.about)
          return ask(
            {
              ...(message && about !== null
                ? { title: message.title, detail: lines(about, message.text), message: { about, text: message.text } }
                : {
                    title: `Allow ${e.serverName}?`,
                    detail: lines(e.message, call && JSON.stringify(call.tool_params, null, 2)),
                  }),
              ...(canLast && { covers: `this tool of ${e.serverName}, whatever it is given` }),
            },
            (decision) => {
              if (decision === 'decline') return decline
              const _meta = decision === 'acceptForSession' ? { persist: 'session' } : null
              return { result: { action: 'accept', content: {}, _meta } }
            },
            canLast ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline'],
          )
        }),
        Option.getOrElse(() =>
          refuse(
            'An MCP server asked for something that Hearthside can’t show, such as a form. It was declined.',
            decline,
          ),
        ),
      )
    }
    case 'item/permissions/requestApproval':
      return refuse('Declined a request for extra permissions: not supported yet.', {
        result: { permissions: {}, scope: 'turn' },
      })
    case 'item/tool/requestUserInput':
      return Schema.decodeUnknownOption(UserInput)(params).pipe(
        Option.map(
          ({ questions }): Ask => ({
            _tag: 'Ask',
            approval: {
              _tag: 'Questions',
              id: ApprovalId.make(String(id)),
              questions: questions.map(({ id, isOther, isSecret: secret, options, question: text }) => ({
                id,
                text,
                options: options ?? [],
                many: false,
                open: isOther || !options?.length,
                secret,
              })),
            },
            answer: (given) => ({
              result: {
                answers: Object.fromEntries(
                  Object.entries(answersIn(given) ?? {}).map(([id, answers]) => [id, { answers }]),
                ),
              },
            }),
          }),
        ),
        Option.getOrElse(() => refuse('Skipped a question this app could not read.', { result: { answers: {} } })),
      )
    default:
      return refuse(`Declined an unsupported request (${method}).`)
  }
}
