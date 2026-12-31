import type {
  CanUseTool,
  PermissionResult,
  PermissionUpdate,
  SDKAssistantMessage,
  SDKMessage,
  SDKPartialAssistantMessage,
  SDKRateLimitInfo,
  SDKResultMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk/core'
import { Option, Schema } from 'effect'
import {
  type Answer,
  type Approval,
  ApprovalId,
  answersIn,
  type BackgroundTask,
  type Failure,
  type FileChange,
  type Item,
  type ItemContent,
  ItemId,
  type ItemStatus,
  isRefusal,
  isRewritten,
  isWords,
  type Obstacle,
  type Printed,
  type QueuedId,
  type Retry,
  type TokenUse,
} from '../../shared/domain.ts'
import { toFindings } from '../../shared/findings.ts'
import { judged } from '../../shared/hiddenFailure.ts'
import { newestLine, printed } from '../../shared/printed.ts'
import { commandsIn, gitIn } from '../../shared/shellLine.ts'
import { ended as endedSubagent } from '../../shared/subagent.ts'
import { clearedBy, STARTED, SUMMARISED } from '../../shared/transcript.ts'
import { ended as endedWorkflow } from '../../shared/workflow.ts'
import { STEPS_CALL } from '../appTools/steps.ts'
import { isFinal } from '../commandRules.ts'
import { claudesMessageIn } from '../connectors.ts'
import { HELD_BACK, type ProviderEvent, type ShellCommand } from '../Driver.ts'
import { isInside } from '../files/paths.ts'
import { purposeOf, saysOf } from '../legible.ts'
import { signInNotice } from '../SharedContext.ts'
import { withStep } from '../subagents.ts'
import { chromeStep, onlyUrl, SITE, siteIn } from './chrome.ts'
import { editsIn } from './config.ts'
import { isPlanTool, makePlan } from './plan.ts'
import { errorIn, phasesIn } from './workflow.ts'

// Tool inputs and results are typed as unknown and change with the user's Claude version. What doesn't match one of
// these is shown as plain JSON or text instead.
const { String: Str, Struct, optionalKey } = Schema
const decode =
  <A>(schema: Schema.Decoder<A>) =>
  (value: unknown) =>
    Schema.decodeUnknownOption(schema)(value).pipe(Option.getOrNull)

const bashInput = decode(Struct({ command: Str, description: optionalKey(Schema.Unknown) }))
export const editInput = decode(
  Struct({ file_path: Str, old_string: Str, new_string: Str, replace_all: optionalKey(Schema.Boolean) }),
)
export const writeInput = decode(Struct({ file_path: Str, content: Str }))
const Hunk = Struct({
  oldStart: Schema.Number,
  oldLines: Schema.Number,
  newStart: Schema.Number,
  newLines: Schema.Number,
  lines: Schema.Array(Str),
})
const fileResult = decode(Struct({ type: optionalKey(Str), structuredPatch: Schema.Array(Hunk) }))
const shellResult = decode(
  Struct({
    bashEditDiff: Struct({
      files: Schema.Array(Struct({ filePath: Str, hunks: Schema.Array(Hunk) })),
      changedFiles: Schema.Array(Str),
      createdFiles: optionalKey(Schema.Array(Str)),
      deletedFiles: optionalKey(Schema.Array(Str)),
    }),
  }),
)
const textBlock = decode(Struct({ type: Schema.Literal('text'), text: Str }))
/** Missing from the SDK's types: what failed in a command whose shell said that it went well. */
const noticed = decode(Struct({ hiddenRunFailure: Schema.Literals(['tests', 'other']) }))
const leftRunning = decode(Struct({ stdout: Str, backgroundTaskId: Str }))
/** The first of these is missing from the SDK's types. The file is open for as long as the command runs. */
const writing = decode(Struct({ backgroundOutputPath: Str, backgroundTaskId: Str }))
const monitoring = decode(Struct({ taskId: Str, timeoutMs: Schema.Number }))
const tooLong = decode(Struct({ stdout: Str, persistedOutputPath: Str }))
const agentInput = decode(Struct({ description: Str, prompt: Str }))
const agentResult = decode(Struct({ content: Schema.Array(Schema.Unknown) }))
/** Where Claude works from then on. A `cd` of its shell says nothing about that, though a later `init` names that folder. */
const entered = decode(Struct({ worktreePath: Str }))
const left = decode(Struct({ originalCwd: Str, restoredCwd: optionalKey(Str) }))
const movedTo = (tool: ItemContent, value: unknown) => {
  if (tool._tag !== 'Tool') return undefined
  if (tool.name === 'EnterWorktree') return entered(value)?.worktreePath
  const back = tool.name === 'ExitWorktree' ? left(value) : null
  return back?.restoredCwd ?? back?.originalCwd
}
/** The end of what a command has printed so far, up to 8 KiB. */
const taskOutput = decode(Struct({ output: Str, total_bytes: Schema.Number }))
const launched = decode(Struct({ status: Schema.Literal('async_launched') }))
const imageBlock = decode(
  Struct({ type: Schema.Literal('image'), source: Struct({ type: Schema.Literal('base64'), data: Str }) }),
)
const otherBlock = decode(Struct({ type: Str }))
/** What a hook made of a message. Missing from the SDK's types. */
const hooked = decode(
  Struct({
    prompt_submit_outcome: Struct({
      kind: Schema.Literals(['blocked_by_hook', 'stopped_by_hook']),
      reason: optionalKey(Str),
    }),
  }),
)
/** What becomes of a message with an id. Missing from the SDK's types. */
const lifecycle = decode(Struct({ type: Schema.Literal('command_lifecycle'), command_uuid: Str, state: Str }))

const narration = decode(Struct({ narration_block_indexes: Schema.Array(Schema.Number) }))
/**
 * Whether Claude wrote it for the user to follow the work: that comes as a thought too. The types don't have the mark,
 * and a conversation that Claude kept only has it in the signature.
 */
const isTold = (message: SDKAssistantMessage, index: number, signature: string | undefined) =>
  narration(message)?.narration_block_indexes.includes(index) ||
  Buffer.from((signature ?? '').slice(0, 64), 'base64').includes('narration')

const prefixed = (prefix: string, text: string) =>
  text === ''
    ? []
    : text
        .replace(/\r?\n$/, '')
        .split(/\r?\n/)
        .map((line) => prefix + line)
const editDiff = (before: string, after: string) => [...prefixed('-', before), ...prefixed('+', after)].join('\n')
const lines = (...parts: ReadonlyArray<string | null | undefined | false>) => parts.filter(Boolean).join('\n\n')

const toText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => textBlock(block)?.text ?? `[${otherBlock(block)?.type ?? 'unknown'}]`).join('\n')
}

const imagesIn = (content: unknown) =>
  Array.isArray(content) ? content.flatMap((block) => imageBlock(block)?.source.data ?? []) : []

const MCP_TOOL = /^mcp__(.+?)__(.+)$/
const toolLabel = (name: string) => name.replace(MCP_TOOL, '$1 · $2')
/** The inputs that say most about a call, best first. */
const SUBJECTS = ['file_path', 'pattern', 'query', 'url', 'skill', 'description']
const toolName = (name: string, input: Readonly<Record<string, unknown>>) => {
  const inChrome = chromeStep(name, input)
  if (inChrome !== null) return inChrome
  const subject = MCP_TOOL.test(name) ? undefined : SUBJECTS.map((key) => input[key]).find((v) => typeof v === 'string')
  return subject ? `${toolLabel(name)} ${subject}` : toolLabel(name)
}

/** The tools that the app shows in a way of its own. */
const ASK = 'AskUserQuestion'
const PROPOSE = 'ExitPlanMode'
/** Claude loads most of its own tools only when it needs them. That says nothing about the work. */
const FIND_TOOL = 'ToolSearch'

const REPORT_TOOL = 'ReportFindings'
/** Null for any other step, and when they can't be read: then the step has them as they are. */
const findingsOf = (tool: ItemContent): ItemContent | null => {
  if (tool._tag !== 'Tool' || tool.name !== REPORT_TOOL) return null
  const findings = toFindings((JSON.parse(tool.input) as { readonly findings?: unknown }).findings)
  return findings && { _tag: 'Findings', findings }
}

export const contentOf = (name: string, raw: unknown): ItemContent => {
  const command = name === 'Bash' ? bashInput(raw) : null
  if (command) {
    const says = purposeOf(command.description)
    return { _tag: 'Command', command: command.command, ...(says && { says }), output: '' }
  }
  const edit = name === 'Edit' ? editInput(raw) : null
  const write = name === 'Write' ? writeInput(raw) : null
  // Whether a write creates the file is only known from its result.
  if (edit ?? write) {
    const path = (edit ?? write)?.file_path ?? ''
    const diff = edit ? editDiff(edit.old_string, edit.new_string) : (write?.content ?? '')
    return { _tag: 'FileChange', changes: [{ path, kind: 'update', diff }] }
  }
  // Older versions call it Task.
  const agent = name === 'Agent' || name === 'Task' ? agentInput(raw) : null
  if (agent) return { _tag: 'Subagent', name: agent.description, prompt: agent.prompt, steps: [], result: '' }
  const input = (raw ?? {}) as Readonly<Record<string, unknown>>
  return { _tag: 'Tool', name: toolName(name, input), input: JSON.stringify(input, null, 2), output: '' }
}

/** Enough for some five times the longest seen. */
const MAX_SUMMARY = 100_000
/** Without what Claude thought on the way, and what nobody sees. */
const summaryIn = (text: string) =>
  printed(text.replace(/^\s*<analysis>[\s\S]*?<\/analysis>/, ''))
    .replace(/^\s*<summary>|<\/summary>\s*$/g, '')
    .replace(/(?![\n\t])\p{Cc}/gu, '')
    .slice(0, MAX_SUMMARY)
    .toWellFormed()
    .trim()

/** Of what a command in the background printed. */
const LONGEST_LINE = 300
/**
 * A guess of one to three words: longer ones are mostly wrong. Not one that would run as a command of the user's, or has
 * characters that nobody sees.
 */
const SHORT = /^(?!!)[^\p{C}\s]+(?: [^\p{C}\s]+){0,2}$/u

export const CUT = 'Claude cut this output off here.'
/**
 * Of a command that failed, Claude keeps 30,000 characters, adds a line or two of its own, and then leaves out all but
 * the first and last 5,000. More is missing only if the user raised the limit, and then the end can be there.
 */
const lacksEnd = (output: string) => {
  const missing = Number(/\n\.\.\. \[(\d+) characters truncated\] \.\.\.\n/.exec(output)?.[1])
  return missing >= 20_000 && missing < 21_000
}

const patchOf = (hunks: ReadonlyArray<typeof Hunk.Type>) =>
  hunks
    .map((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines].join('\n'))
    .join('\n')

/** What git does that puts other files in the folder. Claude leaves some of it out by itself, but not all. */
const MOVES = /^(checkout|switch|restore|reset|pull|merge|rebase|stash|cherry-pick|revert)$/
const movesFiles = (command: string) => MOVES.test(gitIn(command) ?? '') || /^gh\s+pr\s+checkout\b/.test(command)

/** The files that a command changed. Claude gives the changes in a few of them. */
const changedBy = (command: string, value: unknown): ReadonlyArray<FileChange> => {
  const report = shellResult(value)?.bashEditDiff
  if (!report || commandsIn(command).some(movesFiles)) return []
  const hunks = new Map(report.files.map((file) => [file.filePath, file.hunks]))
  return report.changedFiles.map((path) => {
    const kind = report.createdFiles?.includes(path) ? 'add' : report.deletedFiles?.includes(path) ? 'delete' : 'update'
    const known = hunks.get(path)
    // Of a new or deleted file, none is all there is: it is empty.
    const lacksDiff = !known || (known.length === 0 && kind === 'update')
    return { path, kind, diff: patchOf(known ?? []), ...(lacksDiff && { lacksDiff }) }
  })
}

const withResult = (content: ItemContent, output: string, value: unknown, end: string | null = null): ItemContent => {
  switch (content._tag) {
    case 'Command': {
      const long = tooLong(value)
      // The output itself is only the start then, in a tag that is meant for Claude.
      if (long) return { ...content, output: end ?? `${long.stdout}\n${CUT}` }
      const left = leftRunning(value)
      if (!left && lacksEnd(output)) return { ...content, output: `${output}\n${CUT}` }
      // The rest is for Claude, and isn't true for long.
      return { ...content, output: left ? [left.stdout, STARTED].filter(Boolean).join('\n') : output }
    }
    case 'Tool':
      return { ...content, output }
    case 'Subagent':
      // The output has a preamble that is meant for Claude.
      return { ...endedSubagent(content), result: toText(agentResult(value)?.content) || output }
    case 'FileChange': {
      const result = fileResult(value)
      if (!result) return content
      const patch = patchOf(result.structuredPatch)
      const kind = result.type === 'create' ? 'add' : 'update'
      return { ...content, changes: content.changes.map((c) => ({ ...c, kind, diff: patch || c.diff })) }
    }
    default:
      return content
  }
}

/** `claude-sonnet-5-6` as people say it. Null for what isn't named like that. */
const modelName = (id: string) => {
  const [, family, major, minor] = /claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/.exec(id) ?? []
  return family
    ? `${family.charAt(0).toUpperCase()}${family.slice(1)} ${[major, minor].filter(Boolean).join('.')}`
    : null
}

/** How background work ended. A newer Claude can have more words for it. */
const ENDS: Partial<Record<string, ItemStatus>> = { completed: 'completed', failed: 'failed', stopped: 'interrupted' }

/** What a tool's result holds when a Stop or a "no" ended it. Its text then only tells Claude what to do next. */
const REJECTED = 'User rejected tool use'

const PERIODS: Record<string, Extract<Obstacle, { _tag: 'Limit' }>['limit']> = {
  five_hour: { period: '5 hours', model: null },
  seven_day: { period: 'Week', model: null },
  seven_day_overage_included: { period: 'Week', model: null },
  seven_day_opus: { period: 'Week', model: 'Opus' },
  seven_day_sonnet: { period: 'Week', model: 'Sonnet' },
  overage: { period: 'Extra usage', model: null },
}
const limitOf = ({ overageResetsAt, rateLimitType, resetsAt }: SDKRateLimitInfo): Obstacle => {
  const at = (rateLimitType === 'overage' ? overageResetsAt : undefined) ?? resetsAt
  // The types don't say that these are seconds, as they are elsewhere.
  return {
    _tag: 'Limit',
    limit: PERIODS[rateLimitType ?? ''] ?? null,
    resetsAt: at ? (at < 1e12 ? at * 1000 : at) : null,
  }
}

/** Whether Claude couldn't reach its service. That is missing from the SDK's types. */
const isOffline = (result: SDKResultMessage) => 'api_error' in result && result.api_error === 'connection_failed'

/** `rejected` is what Claude last said about the plan, if that was that it is used up. */
const obstacleOf = (
  error: SDKAssistantMessage['error'],
  status: number | null,
  reason: string,
  rejected: SDKRateLimitInfo | null,
  offline: boolean,
): Obstacle | null => {
  // Claude has words of its own for that, but no code.
  if (/computer (went to sleep|was asleep)/i.test(reason)) return { _tag: 'CutOff' }
  if (offline) return { _tag: 'Offline' }
  if (error === 'rate_limit' || status === 429) {
    // The service can also have too many requests by itself.
    if (/not your usage limit/i.test(reason)) return { _tag: 'Busy' }
    const limit = rejected && limitOf(rejected)
    // Then it may name neither a limit nor a time, which says nothing about the plan.
    if (limit?._tag === 'Limit' && (limit.resetsAt ?? (limit.limit ? Number.POSITIVE_INFINITY : 0)) > Date.now())
      return limit
    const isPlan = /(hit|reached) your .*limit|usage limit reached/i.test(reason)
    return isPlan ? { _tag: 'Limit', limit: null, resetsAt: null } : { _tag: 'Busy' }
  }
  if (error === 'authentication_failed') return { _tag: 'SignedOut' }
  return error === 'overloaded' || error === 'server_error' || (status ?? 0) >= 500 ? { _tag: 'Busy' } : null
}

/** Of every model, also those of subagents. Null for a result that was made up when something broke. */
const tokensOf = ({ modelUsage, total_cost_usd: cost }: SDKResultMessage): TokenUse | null => {
  const total = { input: 0, cached: 0, output: 0, cost }
  for (const use of Object.values(modelUsage ?? {})) {
    total.input += use.inputTokens + use.cacheCreationInputTokens
    total.cached += use.cacheReadInputTokens
    total.output += use.outputTokens
  }
  return total.input + total.cached + total.output > 0 ? total : null
}

export const reasonOf = (result: SDKResultMessage) => {
  // The types are those of one version. Nothing else says that the turn failed, so what is new here must not throw.
  if (!result.is_error || String(result.terminal_reason).startsWith('aborted')) return null
  const said: ReadonlyArray<unknown> = [result.subtype === 'success' ? result.result : result.errors].flat()
  return said.filter((it) => typeof it === 'string').join('\n') || 'Claude stopped without saying why. Try again.'
}

/** Text or thinking that Claude is writing. */
interface Writing {
  readonly id: ItemId
  readonly tag: 'AgentMessage' | 'Reasoning'
}

/** A call in a few words. */
export const callName = (tool: string, input: Readonly<Record<string, unknown>>) => {
  const said = [input.command, input.file_path, input.url].find((value) => typeof value === 'string')
  const name = (said ?? chromeStep(tool, input) ?? tool.replace(/^mcp__(.+?)__/, '$1 ')).replace(/\s+/g, ' ').trim()
  return name.length > 200 ? `${name.slice(0, 200).toWellFormed()}…` : name
}

/** Follows one conversation and turns what Claude says into events. */
export const makeConversation = (
  initialSessionId: string,
  ourServers: ReadonlyArray<string>,
  /** Where Claude keeps a copy of what it proposes. */
  plansDir: string,
  isResumed = false,
) => {
  let sessionId = initialSessionId
  let open = false
  let turns = 0
  let isBusy = false
  /** Whether it says what becomes of messages. An older Claude doesn't. */
  let tellsOfMessages = false
  /** Messages for the running turn that Claude has yet to read. It does so even if it is idle first. */
  const steered = new Set<QueuedId>()
  let failure: Failure | null = null
  /** Whether Claude said last that its work in this turn is done. */
  let isDone = false
  /** Whether the user stopped this turn. Claude says nothing of it when only background work was still going on. */
  let isStopped = false
  /** What was wrong with the newest message of this turn. */
  let error: SDKAssistantMessage['error']
  /** Only told when it changes, so it stays for later turns. */
  let rejected: SDKRateLimitInfo | null = null
  /** Why a hook refused the newest message or stopped Claude. The turn ends with it, unless Claude goes on after it. */
  let refusal: string | null = null
  /** What Claude warned of in this turn. */
  const warned = new Set<string>()
  const declined = new Set<string>()
  /** Commands that a rule of the user's stopped, with what to say of it. */
  const refused = new Map<string, string>()
  /** Calls that wait for the user, who wasn't there, with what to call them. */
  const held = new Map<string, string>()
  const failedServers = new Set<string>()
  /** What each subagent was given to do. Kept, as one may ask in a later turn. */
  const subagents = new Map<string, string>()
  const tools = new Map<string, ItemContent>()
  const plan = makePlan()
  /** Calls that change the plan, or only look for a tool. They are only shown by themselves when they fail. */
  const quiet = new Map<string, { readonly name: string; readonly input: unknown }>()
  /** The plan as shown for this turn. */
  let planId: string | null = null
  /** Background subagents and workflows that are still working. */
  const reporting = new Set<string>()
  /** Workflows by the call that started them. */
  const workflows = new Map<string, { readonly name: string; readonly task: string }>()
  let background: ReadonlyArray<BackgroundTask> = []
  /** Commands that run, by Claude's id: what waits for each, how much of its output was read, and its newest line. */
  const readable = new Map<
    string,
    { readonly step: ItemId | null; readonly bytes: number; readonly printed: Printed | null }
  >()
  const forgetSteps = (isOver: (step: ItemId) => boolean) => {
    for (const [id, { step }] of readable) if (step !== null && isOver(step)) readable.delete(id)
  }
  /** By task, the file that a command in the background writes to. Null for a monitor, which has none. */
  const outputs = new Map<string, string | null>()
  /** The text or thinking block that is streaming now. Finished blocks arrive without their index. */
  let block: Writing | null = null
  /** Blocks that the connection broke in. Claude says them anew, but goes on from those that it had finished. */
  let halves: ReadonlyArray<Writing> = []
  let messageId = ''
  /** The model as Claude names it when it reports usage, and how much fits in it. */
  let model = ''
  let size: number | null = null
  /** It goes back to the worktree that the conversation was in, whatever folder it is started in. */
  let isWhereUnknown = isResumed
  /** Where commands began that didn't in Claude's folder. */
  const startedIn = new Map<string, string>()
  let isPlanning = false
  /** The other model that Claude planned with, as the user was told. */
  let planner: string | null = null
  /** What Claude goes on with, until it says that it does. Empty when it didn't tell. */
  let summary = ''
  /** Everything the newest request and its answer had in them. */
  let used: number | null = null
  /** Another one each time that `used` is final for a request, so that what is asked about it can come too late. */
  let filled: object | null = null
  /** Until a request gets through. */
  let isRetrying = false

  /** Claude is only idle once its background subagents and its own follow-up to them are done. */
  const onState = (busy: boolean): ReadonlyArray<ProviderEvent> => {
    isBusy = busy
    const active = busy || (open && steered.size > 0)
    if (active === open) return []
    open = active
    if (open) turns++
    if (active) {
      plan.forgetFinished()
      planId = null
      isDone = isStopped = false
      return [{ _tag: 'TurnStarted' }]
    }
    const endedWell = isDone && !isStopped && refusal === null
    const ticked = endedWell && planId !== null && plan.finish() ? [planned(planId)] : []
    const end: ProviderEvent = { _tag: 'TurnEnded', failure: refusal === null ? failure : { reason: refusal } }
    const waits = [...new Set(held.values())]
    refusal = failure = null
    error = undefined
    tools.clear()
    forgetSteps(() => true)
    quiet.clear()
    reporting.clear()
    workflows.clear()
    startedIn.clear()
    declined.clear()
    refused.clear()
    held.clear()
    warned.clear()
    return [...ticked, ...(waits.length > 0 ? [notice(`${HELD_BACK}${waits.join('; ')}`)] : []), end]
  }

  /** Claude does more in this turn, so the refusal is only news. */
  const pastRefusal = (): ReadonlyArray<ProviderEvent> => {
    const text = refusal
    refusal = null
    return text === null ? [] : [notice(text)]
  }

  /** The same for a request that failed: the report of a background subagent can have it go on. */
  const pastFailure = (): ReadonlyArray<ProviderEvent> => {
    const text = failure?.reason
    failure = null
    return text === undefined ? [] : [notice(text)]
  }

  const onLifecycle = (id: QueuedId, state: string): ReadonlyArray<ProviderEvent> => {
    if (!steered.has(id) || state === 'queued') return []
    steered.delete(id)
    // Taken back before it was read.
    if (state === 'cancelled') return onState(isBusy)
    // What ended for it, or just before it, says nothing about how this turn ends.
    failure = null
    error = undefined
    return [...pastRefusal(), { _tag: 'Steered', id }]
  }

  const updated = (id: string, status: ItemStatus, content: ItemContent) => {
    const item: Item = { id: ItemId.make(id), status, content }
    return { _tag: 'ItemUpdated', item } satisfies ProviderEvent
  }
  const planned = (id: string) => updated(id, 'running', { _tag: 'Plan', steps: plan.steps() })
  const notice = (text: string) => ({ _tag: 'Notice', text }) satisfies ProviderEvent
  const STARTED_OVER = { _tag: 'StartedOver', readsMemory: true } as const

  const contextUsed = (): ReadonlyArray<ProviderEvent> => {
    if (used === null) return []
    filled = {}
    return size === null ? [] : [{ _tag: 'ContextUsed', context: { used, size } }]
  }
  const contextUnknown = (): ProviderEvent => {
    filled = null
    return { _tag: 'ContextUsed', context: null }
  }

  /** For planning, Claude may pick a dearer model than the user did. */
  const plansWith = (id: string): ReadonlyArray<ProviderEvent> => {
    const [chosen, actual] = [modelName(model), modelName(id)]
    if (!isPlanning || !chosen || !actual || actual === chosen || actual === planner) return []
    planner = actual
    return [notice(`Claude plans with ${actual}, not ${chosen}.`)]
  }

  /** Empties what has something in its place now. A thought alone doesn't replace text: Claude may never get to that. */
  const replaced = (by: Writing['tag']) => {
    const isGone = ({ tag }: Writing) => by === 'AgentMessage' || tag === by
    const gone = halves.filter(isGone)
    halves = halves.filter((half) => !isGone(half))
    return gone.map(({ id, tag }) => updated(id, 'completed', { _tag: tag, text: '' }))
  }

  const onStream = ({ event }: SDKPartialAssistantMessage): ReadonlyArray<ProviderEvent> => {
    switch (event.type) {
      case 'message_start': {
        if (block) halves = [...halves, block]
        block = null
        messageId = event.message.id
        const { usage } = event.message
        used = usage
          ? usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
          : null
        const news = [...pastRefusal(), ...pastFailure(), ...plansWith(event.message.model ?? '')]
        if (!isRetrying) return news
        isRetrying = false
        return [{ _tag: 'Retrying', retry: null }, ...news]
      }
      case 'message_delta':
        if (used !== null) used += event.usage.output_tokens
        // Only a whole reply has this. Claude ends one that broke with `message_stop` too.
        return [...replaced('AgentMessage'), ...contextUsed()]
      case 'content_block_start': {
        const { type } = event.content_block
        const tag = type === 'text' ? 'AgentMessage' : type === 'thinking' ? 'Reasoning' : null
        block = tag && { id: ItemId.make(`${messageId}/${event.index}`), tag }
        return block ? [...replaced(block.tag), updated(block.id, 'running', { _tag: block.tag, text: '' })] : []
      }
      case 'content_block_delta': {
        const { delta } = event
        const text = delta.type === 'text_delta' ? delta.text : delta.type === 'thinking_delta' ? delta.thinking : ''
        return block && text ? [{ _tag: 'ItemDelta', itemId: block.id, text }] : []
      }
      default:
        return []
    }
  }

  /** `tag` is what it was while Claude wrote it. */
  const finishBlock = (tag: Writing['tag'], content: Extract<ItemContent, { _tag: Writing['tag'] }>, other: string) => {
    const id = block?.tag === tag ? block.id : other
    block = null
    return updated(id, 'completed', content)
  }

  const onAssistant = (message: SDKAssistantMessage): ReadonlyArray<ProviderEvent> => {
    // The result repeats this text as the reason of the failure.
    error = message.error
    if (error) return []
    return message.message.content.flatMap((part, index): ReadonlyArray<ProviderEvent> => {
      switch (part.type) {
        case 'text':
          return [finishBlock('AgentMessage', { _tag: 'AgentMessage', text: part.text }, `${message.uuid}/${index}`)]
        case 'thinking': {
          const content = isTold(message, index, part.signature)
            ? { _tag: 'AgentMessage' as const, text: part.thinking.trimEnd() }
            : { _tag: 'Reasoning' as const, text: part.thinking }
          return [finishBlock('Reasoning', content, `${message.uuid}/${index}`)]
        }
        case 'tool_use': {
          if (part.name === ASK || part.name === PROPOSE) return []
          const content = contentOf(part.name, part.input)
          if (content._tag === 'FileChange' && content.changes.every(({ path }) => isInside(plansDir, path))) return []
          tools.set(part.id, content)
          if (isPlanTool(part.name) || part.name === FIND_TOOL) {
            quiet.set(part.id, part)
            return []
          }
          return [updated(part.id, 'running', content)]
        }
        default:
          return []
      }
    })
  }

  /** Of a subagent's own work, the user only sees the steps, and its model if that is another one. */
  const onSubagent = (id: string, message: SDKMessage): ReadonlyArray<ProviderEvent> => {
    const before = tools.get(id)
    if (message.type !== 'assistant' || before?._tag !== 'Subagent') return []
    const its = modelName(message.message.model ?? '')
    let next = its === null || its === modelName(model) || its === before.model ? before : { ...before, model: its }
    for (const part of message.message.content)
      if (part.type === 'tool_use' && part.name !== FIND_TOOL && part.name !== STEPS_CALL)
        next = withStep(next, contentOf(part.name, part.input)) ?? next
    if (next === before) return []
    tools.set(id, next)
    return [updated(id, 'running', next)]
  }

  const onUser = (message: SDKUserMessage, end: string | null): ReadonlyArray<ProviderEvent> => {
    const { content } = message.message
    if (typeof content === 'string') return []
    return content.flatMap((part) => {
      if (part.type === 'tool_result') forgetSteps((step) => step === part.tool_use_id)
      const tool = part.type === 'tool_result' ? tools.get(part.tool_use_id) : undefined
      // For background work this only says that it was started.
      if (part.type !== 'tool_result' || !tool || reporting.has(part.tool_use_id)) return []
      // Also a subagent that Claude waited for, until a message moved it to the background.
      if (launched(message.tool_use_result)) {
        reporting.add(part.tool_use_id)
        return []
      }
      const call = quiet.get(part.tool_use_id)
      if (call?.name === FIND_TOOL && !part.is_error) return []
      // Such as after a Stop. It says nothing about the work.
      if (call?.name === STEPS_CALL && part.is_error) return []
      if (call && !part.is_error && plan.read(call.name, call.input, message.tool_use_result)) {
        // Also when it is empty now: what was shown before must go.
        if (plan.steps().length === 0 && planId === null) return []
        planId ??= `${part.tool_use_id}/plan`
        return [planned(planId)]
      }
      const why = refused.get(part.tool_use_id)
      if (part.is_error && why !== undefined)
        return [updated(part.tool_use_id, 'declined', withResult(tool, why, undefined))]
      if (part.is_error && declined.has(part.tool_use_id)) return [updated(part.tool_use_id, 'declined', tool)]
      if (part.is_error && message.tool_use_result === REJECTED)
        return [updated(part.tool_use_id, 'interrupted', tool._tag === 'Subagent' ? endedSubagent(tool) : tool)]
      const found = part.is_error ? null : findingsOf(tool)
      if (found) return [updated(part.tool_use_id, 'completed', found)]
      const result = withResult(tool, toText(part.content), message.tool_use_result, end)
      const isOver = !part.is_error && !leftRunning(message.tool_use_result)
      const failure = noticed(message.tool_use_result)?.hiddenRunFailure
      const ended = isOver
        ? judged(result, failure === 'other' ? 'errors' : failure)
        : { status: part.is_error ? ('failed' as const) : ('completed' as const), content: result }
      const cwd = startedIn.get(part.tool_use_id)
      const content = cwd !== undefined && ended.content._tag === 'Command' ? { ...ended.content, cwd } : ended.content
      const event = updated(part.tool_use_id, ended.status, content)
      const seen = imagesIn(part.content)
      const path = part.is_error ? undefined : movedTo(tool, message.tool_use_result)
      const changes = isOver && tool._tag === 'Command' ? changedBy(tool.command, message.tool_use_result) : []
      return [
        seen.length > 0 ? { ...event, seen } : event,
        ...(changes.length > 0 ? [{ _tag: 'CommandChanged', command: event.item.id, changes } as const] : []),
        ...(path ? [{ _tag: 'Moved', path } as const] : []),
      ]
    })
  }

  const onSystem = (message: Extract<SDKMessage, { type: 'system' }>): ReadonlyArray<ProviderEvent> => {
    switch (message.subtype) {
      case 'init': {
        sessionId = message.session_id
        tellsOfMessages = message.capabilities?.includes('msg_lifecycle_v1') ?? false
        const switched = model !== '' && model !== message.model
        model = message.model
        isPlanning = message.permissionMode === 'plan'
        // How much fits in the new one is not known yet.
        if (switched) size = null
        const failed = message.mcp_servers.filter(
          ({ name, source, status }) =>
            !failedServers.has(name) &&
            // Those of plugins and of the account say nothing about the project, and fail in every chat.
            ((status === 'failed' && (source === 'project' || ourServers.includes(name))) ||
              // The advice on a sign-in is only right for ours.
              (status === 'needs-auth' && ourServers.includes(name))),
        )
        for (const { name } of failed) failedServers.add(name)
        const path = isWhereUnknown ? message.cwd : undefined
        isWhereUnknown = false
        return [
          ...(path ? [{ _tag: 'Moved', path } as const] : []),
          ...(switched ? [contextUnknown()] : []),
          ...failed.map(({ name, status }) =>
            notice(status === 'failed' ? `MCP server "${name}" failed to start.` : signInNotice(name)),
          ),
        ]
      }
      case 'permission_denied':
        declined.add(message.tool_use_id)
        return []
      case 'session_state_changed':
        return onState(message.state !== 'idle')
      case 'task_started': {
        if (message.task_type === 'local_agent') subagents.set(message.task_id, message.description)
        // Claude says this of a command that takes longer than some 3 seconds. A subagent's isn't in `tools`.
        if (
          message.task_type === 'local_bash' &&
          !message.is_backgrounded &&
          message.tool_use_id &&
          tools.has(message.tool_use_id) &&
          !readable.has(message.task_id)
        )
          readable.set(message.task_id, { step: ItemId.make(message.tool_use_id), bytes: 0, printed: null })
        // These report back when they are done. A workflow always runs in the background, and doesn't say so.
        if (
          message.tool_use_id &&
          (message.task_type === 'local_workflow' || (message.task_type === 'local_agent' && message.is_backgrounded))
        )
          reporting.add(message.tool_use_id)
        if (message.tool_use_id && message.task_type === 'local_workflow')
          workflows.set(message.tool_use_id, {
            name: message.workflow_name ?? message.description,
            task: message.task_id,
          })
        const tool = tools.get(message.tool_use_id ?? '')
        if (!message.tool_use_id || message.task_type !== 'local_agent' || tool?._tag !== 'Subagent') return []
        const next = { ...tool, task: message.task_id }
        tools.set(message.tool_use_id, next)
        return [updated(message.tool_use_id, 'running', next)]
      }
      case 'task_progress': {
        const id = message.tool_use_id ?? ''
        const [tool, workflow, phases] = [tools.get(id), workflows.get(id), phasesIn(message)]
        if (!tool || !workflow || !phases || !reporting.has(id)) return []
        // Most of what else Claude tells of them isn't shown.
        if (tool._tag === 'Workflow' && JSON.stringify(tool.phases) === JSON.stringify(phases)) return []
        const next = { _tag: 'Workflow', ...workflow, phases } as const
        tools.set(id, next)
        return [updated(id, 'running', next)]
      }
      case 'background_tasks_changed': {
        // Subagents and workflows are in the transcript, and the turn goes on until they are done.
        background = message.tasks.flatMap(({ ambient, description, task_id, task_type }) =>
          ambient || task_type === 'local_agent' || task_type === 'local_workflow'
            ? []
            : [{ id: task_id, name: description }],
        )
        for (const [id, { step }] of readable)
          if (step === null && !background.some((task) => task.id === id)) readable.delete(id)
        const moved = background.flatMap(({ id }) => {
          const known = readable.get(id)
          if (known?.step === null) return []
          readable.set(id, { bytes: 0, printed: null, ...known, step: null })
          return known?.printed ? [{ _tag: 'TaskPrinted', printed: known.printed } as const] : []
        })
        return [{ _tag: 'BackgroundChanged', tasks: background }, ...moved]
      }
      case 'task_notification': {
        const id = message.tool_use_id
        if (id === undefined) return []
        const status = ENDS[message.status] ?? 'interrupted'
        const tool = tools.get(id)
        if (tool?._tag === 'Workflow' && reporting.delete(id)) {
          const error = status === 'failed' && errorIn(message.summary)
          return [updated(id, status, { ...endedWorkflow(tool), ...(error && { error }) })]
        }
        // For one that was stopped, the summary is only its description, unless Claude's time limit did it.
        const isBare = message.status === 'stopped' && !message.summary.includes('background time limit')
        if (tool?._tag === 'Subagent' && isBare) {
          reporting.delete(id)
          // If Claude waited for it, a result follows that calls this an error.
          tools.delete(id)
          return [updated(id, status, endedSubagent(tool))]
        }
        if (tool && reporting.delete(id)) return [updated(id, status, withResult(tool, message.summary, undefined))]
        const said = isBare ? '' : message.summary
        return [{ _tag: 'CommandEnded', itemId: ItemId.make(id), status, said }]
      }
      case 'status':
        if (message.status === 'compacting') return [{ _tag: 'Retrying', retry: { _tag: 'Shortening' } }]
        return message.compact_result === undefined ? [] : [{ _tag: 'Retrying', retry: null }]
      case 'compact_boundary': {
        used = message.compact_metadata.post_tokens ?? null
        const keptLast = (message.compact_metadata.preserved_messages?.uuids.length ?? 0) > 0
        const told = { ...notice(SUMMARISED.claude), ...(summary !== '' && { summary: { text: summary, keptLast } }) }
        summary = ''
        return [told, STARTED_OVER, ...(used === null ? [contextUnknown()] : contextUsed())]
      }
      case 'api_retry': {
        const { attempt, error_status, max_retries: of, no_response, retry_delay_ms, usage_limit } = message
        const retrying = (retry: Retry) => {
          isRetrying = true
          return [{ _tag: 'Retrying', retry } as const]
        }
        if (usage_limit) return retrying({ _tag: 'Limit', resetsAt: usage_limit.resets_at * 1000 })
        // Over before anybody has read it.
        if (attempt === 1 && retry_delay_ms < 2_000 && !no_response) return []
        return retrying(error_status === null && !no_response ? { _tag: 'Offline' } : { _tag: 'Busy', attempt, of })
      }
      case 'informational': {
        const outcome = hooked(message)?.prompt_submit_outcome
        if (outcome) {
          const what =
            outcome.kind === 'blocked_by_hook'
              ? 'A hook refused this message, so Claude hasn’t seen it'
              : 'A hook stopped Claude'
          const reason = outcome.reason ? `${what}: ${outcome.reason}` : `${what}.`
          // Claude goes on once its subagents are done, which can take long.
          if (reporting.size > 0) return [notice(reason)]
          refusal = reason
          return []
        }
        if (message.level !== 'warning' || warned.has(message.content)) return []
        warned.add(message.content)
        return [notice(message.content)]
      }
      case 'model_refusal_fallback':
        return message.scope === 'local' ? [] : [notice(message.content)]
      case 'local_command_output':
        return [updated(message.uuid, 'completed', { _tag: 'AgentMessage', text: message.content })]
      default:
        return []
    }
  }

  /** What is new in Claude's answer to what a command has printed. That can come after the command has ended. */
  const read = (id: string, answer: unknown, at: number): ReadonlyArray<ProviderEvent> => {
    const known = readable.get(id)
    const told = taskOutput(answer)
    // What ends in half a character can wait for the rest.
    if (!known || !told || told.total_bytes <= known.bytes || told.output.endsWith('\ufffd')) return []
    const { output, total_bytes: bytes } = told
    const line = newestLine(output)
    const printed = line === '' ? null : { id, line: line.slice(0, LONGEST_LINE), at }
    readable.set(id, { ...known, bytes, printed: printed ?? known.printed })
    if (known.step === null) return printed ? [{ _tag: 'TaskPrinted', printed }] : []
    const end = Buffer.from(output)
    const added = bytes - known.bytes
    const text =
      added > end.length
        ? // The first line is only the end of one.
          `[…]\n${output.slice(output.indexOf('\n') + 1)}`
        : end.toString('utf8', end.length - added)
    return [{ _tag: 'ItemDelta', itemId: known.step, text }]
  }

  /** `end` is that of output which was too long for Claude to pass on. */
  const receive = (message: SDKMessage, end: string | null = null): ReadonlyArray<ProviderEvent> => {
    if (message.type === 'user') {
      const [command, monitor] = [writing(message.tool_use_result), monitoring(message.tool_use_result)]
      if (command) outputs.set(command.backgroundTaskId, command.backgroundOutputPath)
      if (monitor) outputs.set(monitor.taskId, null)
    }
    if ('parent_tool_use_id' in message && message.parent_tool_use_id !== null)
      return onSubagent(message.parent_tool_use_id, message)
    const told = lifecycle(message)
    if (told) return onLifecycle(told.command_uuid as QueuedId, told.state)
    switch (message.type) {
      case 'system':
        return onSystem(message)
      case 'stream_event':
        return onStream(message)
      case 'assistant':
        return onAssistant(message)
      case 'user':
        return onUser(message, end)
      case 'conversation_reset':
        used = null
        return [notice(clearedBy('claude')), STARTED_OVER, contextUnknown()]
      case 'rate_limit_event': {
        const { isUsingOverage, status } = message.rate_limit_info
        // With extra usage, Claude goes on after the plan is used up.
        rejected = status === 'rejected' && !isUsingOverage ? message.rate_limit_info : null
        return []
      }
      case 'result': {
        // Nobody says anew what is only half there now.
        block = null
        halves = []
        let past: ReadonlyArray<ProviderEvent> = []
        const reason = reasonOf(message)
        if (reason !== null) {
          const status = message.subtype === 'success' ? (message.api_error_status ?? null) : null
          const obstacle = obstacleOf(error, status, reason, rejected, isOffline(message))
          failure = { reason, ...(obstacle && { obstacle }) }
        }
        // For Claude that is no error, but the work isn't done.
        else if (message.terminal_reason === 'hook_stopped') failure = { reason: 'A hook stopped Claude.' }
        // How the newest one ended counts.
        else past = pastFailure()
        isDone = failure === null && (message.terminal_reason ?? 'completed') === 'completed'
        // This is all the model could take. Claude may shorten earlier, which only `sized` hears of.
        size ??= message.modelUsage?.[model]?.contextWindow ?? null
        const total = tokensOf(message)
        if (!total) return [...past, ...contextUsed()]
        const isOld = isResumed && sessionId === initialSessionId
        return [
          ...past,
          ...contextUsed(),
          { _tag: 'TokensUsed', conversation: sessionId, total, first: isOld ? null : total },
        ]
      }
      case 'prompt_suggestion': {
        const guess = message.suggestion.trim()
        return SHORT.test(guess) ? [{ _tag: 'Guessed', text: guess }] : []
      }
      default:
        return []
    }
  }

  return {
    /** Changes when the user clears the conversation. */
    sessionId: () => sessionId,
    isOpen: () => open,
    filled: () => filled,
    /** Takes how much Claude says that fits, and gives what is known then. An older one may not say. */
    sized: (tokens: number | undefined) => {
      size = tokens || size
      return size
    },
    hasBackground: () => background.length > 0,
    /** The commands to `read`, by Claude's id. */
    readable: () => [...readable.keys()],
    read,
    /** Of what runs in the background and could wake it: the file it writes to, or null for a monitor. */
    outputs: () =>
      background.flatMap(({ id }) => {
        const file = outputs.get(id)
        return file === undefined ? [] : [file]
      }),
    /** The turn that can be given a message. */
    steerable: () => (open && tellsOfMessages ? turns : null),
    steer: (id: QueuedId) => void steered.add(id),
    /** What it was given with `steer` and has yet to read. */
    unread: (): ReadonlyArray<QueuedId> => [...steered],
    receive,
    stopped: () => {
      isStopped = true
    },
    subagent: (id: string | undefined) => (id === undefined ? undefined : subagents.get(id)),
    /** So that a declined tool isn't shown as failed. */
    declined: (id: ApprovalId) => void declined.add(id),
    /** The same for one that never came to a question. */
    summarised: (text: string) => {
      summary = summaryIn(text)
    },
    refused: (id: string, why: string) => void refused.set(id, why),
    held: (id: string, what: string) => {
      // One that a rule refused doesn't wait for anybody.
      if (!refused.has(id)) held.set(id, what)
    },
    startedIn: (id: string, cwd: string) => void startedIn.set(id, cwd),
    /** What a call was given in the end, as Claude only tells what it had asked for. */
    given: (id: string, input: unknown): ReadonlyArray<ProviderEvent> => {
      const tool = tools.get(id)
      if (tool?._tag !== 'Tool') return []
      const next = { ...tool, input: JSON.stringify(input, null, 2) }
      tools.set(id, next)
      return [updated(id, 'running', next)]
    },
  }
}

type AskOptions = Pick<
  Parameters<CanUseTool>[2],
  'toolUseID' | 'suggestions' | 'blockedPath' | 'suppressAlwaysAllowRule' | 'decisionReason' | 'description'
> & {
  /** Sent by the SDK, but missing from its types. */
  readonly decisionReasonType?: string
}

/**
 * What "Allow for this session" grants, and how the card puts it. Claude would save rules to the repo's settings file.
 * For edits it suggests a mode that also lets it delete files without asking, so this allows only the edits.
 */
const sessionGrant = (cwd: string, content: ItemContent, options: AskOptions) => {
  if (options.suppressAlwaysAllowRule) return null
  const rules = (options.suggestions ?? []).flatMap((update) => {
    if (update.type !== 'addRules') return []
    // A yes to a commit and its push would otherwise hold for every later push, `--force` too.
    const kept = update.rules.filter((rule) => rule.toolName !== 'Bash' || !isFinal(rule.ruleContent ?? '*'))
    return kept.length > 0 ? [{ ...update, rules: kept }] : []
  })
  if (rules.length > 0) {
    const names = rules.flatMap((update) =>
      update.rules.map((r) => {
        if (!r.ruleContent) return toolLabel(r.toolName)
        return r.toolName === SITE ? `everything on ${r.ruleContent}` : `${r.toolName}(${r.ruleContent})`
      }),
    )
    return {
      covers: names.join(', '),
      updates: rules.map((update): PermissionUpdate => ({ ...update, destination: 'session' })),
    }
  }
  if (content._tag !== 'FileChange' || !options.suggestions?.some((update) => update.type === 'setMode')) return null
  // Of these, such as `.git` and `.claude`, it asks for each whatever the rule.
  if (options.decisionReasonType === 'safetyCheck') return null
  if (!content.changes.every(({ path }) => isInside(cwd, path))) return null
  const ruleContent = editsIn(cwd)
  if (ruleContent === null) return null
  const edits: PermissionUpdate = {
    type: 'addRules',
    behavior: 'allow',
    destination: 'session',
    rules: [{ toolName: 'Edit', ruleContent }],
  }
  return { covers: 'edits to files in the project, except sensitive ones', updates: [edits] }
}

export interface Ask {
  /** Set when nothing but the command itself needs a yes. */
  readonly command?: ShellCommand | null
  readonly approval: Approval
  readonly answer: (answer: Answer) => PermissionResult
}

const askInput = decode(
  Struct({
    questions: Schema.Array(
      Struct({
        question: Str,
        multiSelect: optionalKey(Schema.Boolean),
        options: Schema.Array(Struct({ label: Str, description: optionalKey(Str), preview: optionalKey(Str) })),
      }),
    ),
  }),
)
const proposal = decode(Struct({ plan: Str }))

/** The plan that Claude wants to carry out, if that is what it asks. */
export const proposalOf = (name: string, input: unknown, id: string): ProviderEvent | null => {
  const text = name === PROPOSE ? proposal(input)?.plan : undefined
  if (text === undefined) return null
  return {
    _tag: 'ItemUpdated',
    item: { id: ItemId.make(id), status: 'completed', content: { _tag: 'Proposal', text } },
  }
}
/** Ends the turn, as Codex does by itself, so that the user can take the time to read, also until after a restart. */
export const PLAN_SHOWN: PermissionResult = {
  behavior: 'deny',
  message:
    'The user is reading the plan and will reply in their next message. End your turn now, without repeating the plan.',
}

/** For a question in a shape that the app doesn't know: a yes to it would be no answer. */
export const ASK_PLAINLY: PermissionResult = {
  behavior: 'deny',
  message: 'This question can’t be shown here. Ask it in plain text, and end your turn to wait for the answer.',
}

type Action = Extract<Approval, { _tag: 'Action' }>

/** What Claude asks before it uses a tool. */
export const translateAction = (
  name: string,
  input: Record<string, unknown>,
  options: AskOptions,
  cwd: string,
  shellAt: string | null = null,
  /** What it does to the file as that is now. Null when nobody knows. */
  ahead: FileChange | null = null,
) => {
  const content = contentOf(name, input)
  const message = claudesMessageIn(name, input)
  const grant = sessionGrant(cwd, content, options)
  const site = siteIn(options.suggestions)
  const ask = (title: string, ...detail: ReadonlyArray<string | undefined | false>): Action => ({
    _tag: 'Action',
    id: ApprovalId.make(options.toolUseID),
    item: ItemId.make(options.toolUseID),
    title,
    detail: lines(...detail),
    ...(grant && { covers: grant.covers }),
    reason:
      options.decisionReasonType === 'sandboxOverride'
        ? 'This runs outside the sandbox.'
        : // Claude's words for no reason in particular.
          options.decisionReason === 'This command requires approval' ||
            // The title has the site.
            (site !== null && options.decisionReason?.startsWith('Claude in Chrome action on '))
          ? null
          : (options.decisionReason ?? null),
    options: grant ? ['accept', 'acceptForSession', 'decline'] : ['accept', 'decline'],
  })
  const describe = (): Action => {
    if (message) {
      const { about, text, title } = message
      return { ...ask(title, about, text), message: { about, text, canChange: true } }
    }
    if (site !== null)
      return {
        ...ask(`Use ${site} in your Chrome?`, onlyUrl(input) ?? JSON.stringify(input, null, 2)),
        ...saysOf('Claude', input.action_summary),
      }
    switch (content._tag) {
      case 'Command':
        return {
          ...ask(
            'Run this command?',
            content.command,
            shellAt !== null && shellAt !== cwd && `in ${shellAt}`,
            input.dangerouslyDisableSandbox === true &&
              options.decisionReasonType !== 'sandboxOverride' &&
              'Claude asked to run this outside the sandbox, if one is on.',
          ),
          ...saysOf('Claude', input.description),
        }
      case 'FileChange':
        if (ahead?.diff === '' && ahead.kind === 'update') return ask('Write this file?', ahead.path, 'No change')
        return name === 'Write'
          ? {
              ...ask('Write this file?', !ahead && 'This replaces anything already in the file.'),
              // Unless it is known what was there, all of it counts as new.
              changes: ahead ? [ahead] : content.changes.map((change) => ({ ...change, kind: 'add' })),
            }
          : {
              ...ask('Apply this change?', Boolean(input.replace_all) && 'This changes every match in the file.'),
              changes: ahead ? [ahead] : content.changes,
            }
      default:
        return ask(
          `Allow ${toolLabel(name)}?`,
          JSON.stringify(input, null, 2),
          // Claude lets a skill bring its own permissions, and embedded commands that run as soon as it loads.
          name === 'Skill' && options.description,
          name === 'Skill' && 'A skill may run commands and use tools without asking.',
        )
    }
  }
  // Claude has other reasons too: a rule or hook of the user, a path outside the project, the sandbox.
  // Of a line with several commands it doesn't name them, but then it has one to tell, or no rule to suggest.
  const isUnasked =
    options.decisionReasonType === 'subcommandResults'
      ? !options.decisionReason && options.suggestions?.some(({ type }) => type === 'addRules')
      : options.decisionReasonType === 'other'
  const isOrdinary =
    isUnasked &&
    options.blockedPath === undefined &&
    !options.suppressAlwaysAllowRule &&
    input.dangerouslyDisableSandbox !== true
  return {
    command: content._tag === 'Command' && isOrdinary ? { line: content.command, cwd: shellAt } : null,
    approval: describe(),
    answer: (answer: Answer): PermissionResult => {
      if (message && isRewritten(answer)) return { behavior: 'allow', updatedInput: message.withText(answer.text) }
      return answer !== 'accept' && answer !== 'acceptForSession'
        ? {
            behavior: 'deny',
            message: isRefusal(answer)
              ? `The user declined this and said: ${answer.because}`
              : 'The user declined this.',
          }
        : { behavior: 'allow', ...(answer === 'acceptForSession' && grant && { updatedPermissions: grant.updates }) }
    },
  }
}

const GO_ON_ALONE =
  'The user is away and hasn’t answered. Take what you would recommend or, if you have no favourite, what is easiest to change later. Leave out what can’t be undone. Say in your reply what you took, and go on. The answer may still come as a message.'

/** Null for a question that can't be read. */
export const translateAsk = (
  name: string,
  input: Record<string, unknown>,
  options: AskOptions,
  cwd: string,
  shellAt?: string,
  ahead?: FileChange | null,
): Ask | null => {
  if (name !== ASK) return translateAction(name, input, options, cwd, shellAt, ahead)
  const asked = askInput(input)
  if (!asked) return null
  return {
    approval: {
      _tag: 'Questions',
      id: ApprovalId.make(options.toolUseID),
      questions: asked.questions.map(({ multiSelect: many = false, options, question }) => {
        // Claude finds an answer by the text of its question.
        const choices = options.map(({ description = '', ...option }) => ({ ...option, description }))
        return { id: question, text: question, options: choices, many, open: true, secret: false }
      }),
    },
    answer: (answer) => {
      // It takes the place of the answers, so Claude would see nothing of those.
      if (isWords(answer)) return { behavior: 'allow', updatedInput: { ...input, answers: {}, response: answer.text } }
      if (answer === 'unanswered') return { behavior: 'deny', message: GO_ON_ALONE }
      const given = answersIn(answer)
      if (given === null)
        return { behavior: 'deny', message: 'The user skipped these questions. Use your own judgement.' }
      const answers = Object.fromEntries(Object.entries(given).map(([id, given]) => [id, given.join(', ')]))
      return { behavior: 'allow', updatedInput: { ...input, answers } }
    },
  }
}
