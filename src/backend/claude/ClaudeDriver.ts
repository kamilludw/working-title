import { randomUUID, type UUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  type HookInput,
  type Options,
  type PermissionMode,
  type PermissionResult,
  type PostToolUseFailureHookInput,
  type PostToolUseHookInput,
  type Query,
  query,
  type SDKMessage,
  type SDKUserMessage,
  type SessionCronSummary,
} from '@anthropic-ai/claude-agent-sdk/core'
import { Clock, Context, Effect, Queue, Schedule, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  type ApprovalId,
  type ContextFill,
  ItemId,
  isRefusal,
  isRewritten,
  type Project,
  type Timer,
  UNSET,
} from '../../shared/domain.ts'
import { refusal, refusedBy } from '../../shared/neverRun.ts'
import { isSlashCommand } from '../../shared/slashCommand.ts'
import { AgentProcesses } from '../AgentProcesses.ts'
import { pastProxies } from '../appTools/access.ts'
import { STEPS_CALL } from '../appTools/steps.ts'
import { within } from '../awakeTime.ts'
import { mayFillFile } from '../commandRules.ts'
import { claudesMessageIn, isHeldTool, partsIn } from '../connectors.ts'
import { nestedInstructions } from '../context/nestedInstructions.ts'
import {
  type AgainConfig,
  type AloneConfig,
  type AroundCommand,
  COMPACT,
  type DraftRequest,
  type EndedCall,
  type Home,
  missingFrom,
  type NeverRules,
  NO_RULES,
  orNotRead,
  type ProviderDriver,
  ProviderError,
  type ProviderEvent,
  type Session,
  type SessionConfig,
} from '../Driver.ts'
import { Exec } from '../Exec.ts'
import { isInside } from '../files/paths.ts'
import { imageTypeOf } from '../Images.ts'
import { agentEnv, type Env, type EnvChange, FolderEnv, LoginEnv, ShellAnswer } from '../LoginEnv.ts'
import { CLAUDE, locate } from '../locate.ts'
import { tellSignIn, withSignIn } from '../ownSignIn.ts'
import { runSignIn } from '../runSignIn.ts'
import * as SharedContext from '../SharedContext.ts'
import { whoseCode } from '../worktrees/heldBack.ts'
import { askClaude } from './ask.ts'
import * as History from './askHistory.ts'
import { changeAhead } from './changeAhead.ts'
import { CHROME, mayUseChrome } from './chrome.ts'
import {
  AUTO,
  aloneOptions,
  DAY,
  editsIn,
  guardedMemory,
  instructHelper,
  queryOptions,
  remind,
  resolveServers,
  settingsFor,
} from './config.ts'
import { partsOf } from './contextParts.ts'
import { writeDraft } from './draft.ts'
import { writeNames } from './ghGuard.ts'
import { heldIn, realOf } from './held.ts'
import { endOfOutput } from './longOutput.ts'
import { flagSettings, listModels } from './models.ts'
import { onceMore } from './onceMore.ts'
import { hasGuessesOff } from './ownGuesses.ts'
import { type Launcher, makeLauncher } from './process.ts'
import { makeSearch } from './search.ts'
import { writeShell } from './shell.ts'
import { answerIn, besideTurn, type SideReply } from './sideQuestion.ts'
import { readStatus, requireSignIn, signOut } from './signIn.ts'
import { askedOnlyInCodex, linkSkills } from './skills.ts'
import { ASK_PLAINLY, type Ask, callName, makeConversation, PLAN_SHOWN, proposalOf, translateAsk } from './translate.ts'
import { readUsage, usageOf } from './usage.ts'

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** Tools that make Claude start a turn by itself later, which it only does while it runs. */
const TIMERS = /^(CronCreate|ScheduleWakeup)\b/
const setsTimer = (event: ProviderEvent) =>
  event._tag === 'ItemUpdated' && event.item.content._tag === 'Tool' && TIMERS.test(event.item.content.name)

/** `next_fire_at` is missing from the SDK's types, and an older Claude may not say it. */
type Cron = SessionCronSummary & { readonly next_fire_at?: unknown }
const soonestOf = (crons: ReadonlyArray<Cron>): Timer | null => {
  const known = crons.flatMap(({ next_fire_at: at }) => (typeof at === 'number' ? [at] : []))
  return crons.length === 0 ? null : { at: known.length === 0 ? null : Math.min(...known) }
}
/** The same some time after Claude told them. Of a recurring one that has passed only Claude knows the next time. */
const soonestAfter = (crons: ReadonlyArray<Cron>, now: number): Timer | null => {
  const isPast = ({ next_fire_at: at }: Cron) => typeof at === 'number' && at <= now
  return crons.some((cron) => cron.recurring && isPast(cron))
    ? { at: null }
    : soonestOf(crons.filter((cron) => !isPast(cron)))
}

/** In the SDK, but missing from its types. */
interface Untyped {
  /** Takes back a message that Claude has yet to read. */
  readonly cancelAsyncMessage: (id: string) => Promise<boolean>
  /** The end of what a command has printed so far. No request to Claude's service. */
  readonly getTaskOutput: (id: string) => Promise<unknown>
  /** Asks beside the conversation. Without tools, and it can't see the reply that is being written. */
  readonly askSideQuestion: (
    question: string,
    options: {
      readonly history: ReadonlyArray<{ readonly question: string; readonly response: string }>
      readonly signal: AbortSignal
    },
  ) => Promise<SideReply>
}

const picturesFrom = (images: ReadonlyArray<string>) =>
  Effect.forEach(images, (path) =>
    Effect.tryPromise({
      try: () => readFile(path, 'base64'),
      catch: () => new ProviderError({ message: 'An image of this message is no longer there.' }),
    }).pipe(
      Effect.map((data) => ({
        type: 'image' as const,
        source: { type: 'base64' as const, media_type: imageTypeOf(path), data },
      })),
    ),
  )
/** The text apart from the rest, because Claude only runs a `/command` at the start of a block. A blank block is an error. */
const messageFrom = (
  pictures: Effect.Success<ReturnType<typeof picturesFrom>>,
  before: ReadonlyArray<string>,
  text: string,
  after: ReadonlyArray<string> = [],
) => {
  const texts = [...before, text, ...after]
    .filter((text) => text.trim() !== '')
    .map((text) => ({ type: 'text' as const, text }))
  const isAlone = before.length + pictures.length + after.length === 0
  return { role: 'user', content: isAlone ? text : [...pictures, ...texts] } as const
}

/**
 * Claude 2.1.358 takes any message whose last text begins with a slash, or spaces and a slash, for a command, and
 * holds it back until all that runs is done.
 */
const afterPath = (text: string) => (/^\s*\//.test(text) ? ['(This begins with a path, not a command.)'] : [])

/** What only a hook tells of a workflow's agents. Of a tool that failed, nothing reached anybody. */
const EDITS = /^(Edit|Write|NotebookEdit)$/
const callIn = (told: PostToolUseHookInput | PostToolUseFailureHookInput): EndedCall | null => {
  const answer = told.hook_event_name === 'PostToolUse' ? told.tool_response : null
  const step = told.agent_id === undefined ? ItemId.make(told.tool_use_id) : null
  const { command = '', file_path, notebook_path = file_path } = Object(told.tool_input)
  if (told.tool_name === 'Bash') {
    const { stderr = '', stdout = '' } = Object(answer)
    const output = told.hook_event_name === 'PostToolUse' ? `${stdout}\n${stderr}` : told.error
    return { _tag: 'Command', line: String(command), output, since: Date.now() - (told.duration_ms ?? 0), step }
  }
  if (EDITS.test(told.tool_name))
    return answer === null || typeof notebook_path !== 'string'
      ? null
      : { _tag: 'Edit', files: [{ path: notebook_path }], step }
  const tool = partsIn(told.tool_name)?.tool
  if (tool === undefined || answer === null) return null
  const blocks = Array.isArray(answer) ? answer.map((block) => Object(block).text ?? '') : [answer]
  const output = blocks.map((it) => (typeof it === 'string' ? it : JSON.stringify(it))).join('\n')
  return { _tag: 'Tool', tool, input: told.tool_input, output }
}

/** Before the tool's own answer: told beside it, Haiku wasn't sure which text had gone out. */
const tellRewritten = (told: PostToolUseHookInput | PostToolUseFailureHookInput, text: string) => {
  const { hook_event_name: hookEventName } = told
  if (hookEventName === 'PostToolUseFailure') {
    const additionalContext = `The user had replaced your text on the approval card, and the call failed with theirs: ${text}`
    return { hookSpecificOutput: { hookEventName, additionalContext } }
  }
  const { tool_response: answer } = told
  const note = `Before it went out, the user replaced your text on the approval card. The tool sent this, and your version was never sent: ${text}`
  const updatedToolOutput = Array.isArray(answer)
    ? [{ type: 'text', text: note }, ...answer]
    : [note, typeof answer === 'string' ? answer : JSON.stringify(answer)].join('\n\n')
  return { hookSpecificOutput: { hookEventName, updatedToolOutput } }
}

const askForMemory = {
  permissionDecision: 'ask' as const,
  permissionDecisionReason: 'This is the memory of the project, which all later chats read.',
}

/** Opens one conversation, which has a Claude process of its own. */
export const openSession = Effect.fnUntraced(function* (
  options: Options & { readonly cwd: string },
  launcher: Launcher,
  resume: string | null,
  notices: ReadonlyArray<string>,
  neverRules: NeverRules = NO_RULES,
  aroundCommand?: AroundCommand,
  isStrange = false,
  isFromElsewhere = false,
  mayGuess: Effect.Effect<boolean> = Effect.succeed(true),
  where: Effect.Effect<string> = Effect.succeed(options.cwd),
) {
  const scope = yield* Effect.scope
  // As a copy: Claude looks for a conversation in its folder, and would go back to the worktree that it was in.
  const copies = resume !== null && isFromElsewhere
  const sessionId = resume === null || copies ? randomUUID() : resume
  const memoryDir = guardedMemory(options)
  const plansDir = join(options.env?.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'plans')
  const conversation = makeConversation(sessionId, Object.keys(options.mcpServers ?? {}), plansDir, resume !== null)
  const failed = (error: unknown) => {
    const message = messageOf(error).replace(/^Claude Code returned an error result: /, '')
    // By itself an exit code says nothing.
    return new ProviderError({ message: /exited with code/.test(message) ? launcher.lastError() || message : message })
  }
  const events = yield* Queue.make<ProviderEvent, ProviderError>()
  const emit = (all: ReadonlyArray<ProviderEvent>) => void Queue.offerAllUnsafe(events, all)
  emit(notices.map((text) => ({ _tag: 'Notice', text })))

  /** What Claude said at the end of a turn is the truth, but for a timer that it has set since. */
  let crons: ReadonlyArray<Cron> = []
  let hasSetOne = false
  let timer: Timer | null = null
  const tellTimer = (next: Timer | null) => {
    if (next?.at !== timer?.at) emit([{ _tag: 'TimerChanged', timer: next }])
    timer = next
  }
  /** Where its shell is, which stays in the folder of an earlier `cd`. By call, as only the hook before it tells. */
  const folders = new Map<string, string>()
  /** What is to be done once a command is over, by call. */
  const afters = new Map<string, Effect.Effect<void>>()
  const finish = (id: string) => {
    const after = afters.get(id) ?? Effect.void
    afters.delete(id)
    return after
  }
  /** Claude goes on once this is done, so that the next command changes nothing before. */
  const onOver = {
    matcher: 'Bash|Monitor',
    hooks: [
      async (told: HookInput) => {
        if ('tool_use_id' in told && told.tool_use_id !== undefined) await Effect.runPromise(finish(told.tool_use_id))
        return {}
      },
    ],
  }
  /** `auto` and `edits` are for when nobody is there. Null while it changes, or when that failed. */
  let way: 'own' | 'plan' | 'auto' | 'edits' | null = 'own'
  const isUnwatched = () => way !== 'own' && way !== 'plan'
  /** Where Claude itself went in this turn, such as to a worktree. The chat follows a moment later. */
  let entered: string | null = null
  const folderNow = Effect.suspend(() => (entered === null ? where : Effect.succeed(entered)))
  /** Has a call wait for the user, who may not be there to ask. */
  const hold = (id: string, what: string, mayAsk = true) => {
    if (mayAsk && way === 'edits') {
      const permissionDecisionReason = 'It reaches others or deletes outside the folder.'
      return { permissionDecision: 'ask' as const, permissionDecisionReason }
    }
    conversation.held(id, callName('', { command: what }))
    conversation.refused(id, 'Held back until you say so. Nothing in this line ran.')
    const permissionDecisionReason = `The user isn’t there, and this waits for them: ${what}. The app tells them. Nothing in this call ran, so run the rest of it without that part, and finish what else there is to do. Don’t try to do this in another way.`
    return { permissionDecision: 'deny' as const, permissionDecisionReason }
  }
  /** Calls whose message the user changed on the card. Claude has to hear of that, or it says that its own was sent. */
  const rewritten = new Set<string>()
  const onCalled = {
    matcher: '^(Bash|Edit|Write|NotebookEdit|mcp__.*)$',
    hooks: [
      async (told: HookInput) => {
        if (told.hook_event_name !== 'PostToolUse' && told.hook_event_name !== 'PostToolUseFailure') return {}
        const call = callIn(told)
        // Its plans are its own.
        const isPlan = call?._tag === 'Edit' && call.files.some(({ path }) => isInside(plansDir, path))
        if (call && !isPlan) emit([{ _tag: 'CallEnded', call }])
        if (!rewritten.delete(told.tool_use_id)) return {}
        emit(conversation.given(told.tool_use_id, told.tool_input))
        return tellRewritten(told, claudesMessageIn(told.tool_name, told.tool_input)?.text ?? '')
      },
    ],
  }
  const asks = new Map<ApprovalId, { readonly ask: Ask; readonly resolve: (result: PermissionResult) => void }>()
  const input = yield* Queue.make<SDKUserMessage>()
  const promptSuggestions = yield* mayGuess
  const claude = query({
    prompt: Stream.toAsyncIterable(Stream.fromQueue(input)),
    options: {
      ...options,
      // What the user may write next: one small request after a turn, unless their own settings say otherwise.
      promptSuggestions,
      env: {
        ...options.env,
        // Makes Claude say when it is busy and idle.
        CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
        // Makes its own `/code-review` hand over what it found with a tool. It isn't documented.
        CLAUDE_CODE_REPORT_FINDINGS: '1',
        // The most it takes. Without a network that is some 6 minutes, not 3.
        CLAUDE_CODE_MAX_RETRIES: '15',
        // Otherwise it ends a dev server after 30 minutes. Without the second it cuts the first to two hours.
        BASH_DEFAULT_BACKGROUND_TIMEOUT_MS: `${DAY}`,
        BASH_MAX_TIMEOUT_MS: `${DAY}`,
      },
      ...(resume === null ? { sessionId } : copies ? { resume, sessionId, forkSession: true } : { resume }),
      spawnClaudeCodeProcess: launcher.spawn,
      hooks: {
        ...options.hooks,
        PreToolUse: [
          {
            matcher: `Bash|Monitor|${STEPS_CALL}`,
            hooks: [
              async (told) => {
                if (told.hook_event_name !== 'PreToolUse') return {}
                const { hook_event_name: hookEventName } = told
                if (told.tool_name === STEPS_CALL) {
                  // A subagent has the same token, so the tool can't tell it from the agent whose list it is.
                  if (told.agent_id === undefined) return {}
                  const permissionDecisionReason = 'Only the main agent tells its steps. Go on without this.'
                  return { hookSpecificOutput: { hookEventName, permissionDecision: 'deny', permissionDecisionReason } }
                }
                folders.set(told.tool_use_id, told.cwd)
                if (told.cwd !== options.cwd) conversation.startedIn(told.tool_use_id, told.cwd)
                const command = String(Object(told.tool_input).command)
                const rule = refusedBy(await Effect.runPromise(neverRules), command)
                if (rule !== null) {
                  conversation.refused(told.tool_use_id, refusal(rule, 'Your'))
                  const permissionDecisionReason = refusal(rule, 'The user’s')
                  return { hookSpecificOutput: { hookEventName, permissionDecision: 'deny', permissionDecisionReason } }
                }
                const what = isUnwatched() ? await heldIn(command, told.cwd, await Effect.runPromise(folderNow)) : null
                const held = what === null ? null : hold(told.tool_use_id, what)
                if (held?.permissionDecision === 'deny') return { hookSpecificOutput: { hookEventName, ...held } }
                const after = aroundCommand && (await Effect.runPromise(aroundCommand(command)))
                if (after) afters.set(told.tool_use_id, after)
                if (held) return { hookSpecificOutput: { hookEventName, ...held } }
                // Claude lets this through too, but only with the folder's name as it knows it.
                if (memoryDir !== null && !isUnwatched() && mayFillFile(command) && command.includes(memoryDir))
                  return { hookSpecificOutput: { hookEventName, ...askForMemory } }
                // To Claude that is an edit, so a yes to those would cover it, although a plan changes nothing yet.
                if (way !== 'plan' || told.tool_name !== 'Bash' || !mayFillFile(command)) return {}
                const permissionDecisionReason = 'It may write to a file, although Claude is only planning.'
                return { hookSpecificOutput: { hookEventName, permissionDecision: 'ask', permissionDecisionReason } }
              },
            ],
          },
          {
            matcher: 'mcp__.*',
            hooks: [
              async (told) => {
                if (told.hook_event_name !== 'PreToolUse' || !isUnwatched() || !isHeldTool(told.tool_name)) return {}
                const { hook_event_name: hookEventName } = told
                // Each look at a page would be a card, and a yes to one doesn't cover the next.
                const mayAsk = partsIn(told.tool_name)?.server !== CHROME
                const held = hold(told.tool_use_id, callName(told.tool_name, {}), mayAsk)
                return { hookSpecificOutput: { hookEventName, ...held } }
              },
            ],
          },
          {
            matcher: EDITS.source,
            hooks: [
              async (told) => {
                if (told.hook_event_name !== 'PreToolUse' || memoryDir === null || isUnwatched()) return {}
                const { file_path, notebook_path = file_path } = Object(told.tool_input)
                if (typeof notebook_path !== 'string' || !isInside(memoryDir, await realOf(notebook_path))) return {}
                const { hook_event_name: hookEventName } = told
                return { hookSpecificOutput: { hookEventName, ...askForMemory } }
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              async (told) => {
                // An older Claude doesn't say.
                if (!('session_crons' in told && told.session_crons)) return {}
                crons = told.session_crons
                hasSetOne = false
                tellTimer(soonestOf(crons))
                return {}
              },
            ],
          },
        ],
        PostToolUse: [...(aroundCommand ? [onOver] : []), onCalled],
        PostToolUseFailure: [...(aroundCommand ? [onOver] : []), onCalled],
        PostCompact: [
          {
            hooks: [
              async (told) => {
                // After that of a subagent no line follows.
                if (told.hook_event_name === 'PostCompact' && told.agent_id === undefined)
                  conversation.summarised(told.compact_summary)
                return {}
              },
            ],
          },
        ],
      },
      onElicitation: async ({ message, serverName }) => {
        const asked = message.replace(/\s+/g, ' ').trim()
        const short = asked.length > 200 ? `${asked.slice(0, 200).toWellFormed()}…` : asked
        const text = `${serverName} asked “${short}”. Hearthside can’t show that, so it got no answer.`
        emit([{ _tag: 'Notice', text }])
        // Not `decline`, which tells the server that the user said no.
        return { action: 'cancel' }
      },
      canUseTool: async (name, toolInput, details) => {
        const proposal = proposalOf(name, toolInput, details.toolUseID)
        if (proposal) {
          emit([proposal])
          return PLAN_SHOWN
        }
        const ahead = await changeAhead(name, toolInput)
        const ask = translateAsk(name, toolInput, details, options.cwd, folders.get(details.toolUseID), ahead)
        if (!ask) {
          const text = 'Claude asked something that Hearthside can’t show. It was told to ask in plain text.'
          emit([{ _tag: 'Notice', text }])
          return ASK_PLAINLY
        }
        // Stopped while the file was read.
        if (details.signal.aborted) return ask.answer('decline')
        const by = conversation.subagent(details.agentID)
        const { id } = ask.approval
        return new Promise((resolve) => {
          asks.set(id, { ask, resolve })
          details.signal.addEventListener('abort', () => {
            if (!asks.delete(id)) return
            resolve(ask.answer('decline'))
            emit([{ _tag: 'ApprovalResolved', id }])
          })
          emit([
            {
              _tag: 'ApprovalRequested',
              approval: { ...ask.approval, ...(by && { by }) },
              command: ask.command ?? null,
            },
          ])
        })
      },
    },
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => claude.close()))
  yield* launcher.track

  /** From sending a message until its turn ends. */
  let sent = false
  /**
   * Of a message, as Claude 2.1.358 takes the option above only when it starts, and a changed setting not at all. It isn't
   * in the SDK's types.
   */
  const orNoGuess = Effect.map(mayGuess, (may) => (may ? {} : { skip_prompt_suggestion: true }))
  let stopWanted = false
  let applied = JSON.stringify(flagSettings(UNSET))
  const stop = Effect.tryPromise(async () => {
    conversation.stopped()
    // Or it would go on with these.
    for (const id of conversation.unread()) await (claude as Query & Untyped).cancelAsyncMessage(id)
    // Its turn may have ended meanwhile, and the next one begun.
    if (stopWanted) await claude.interrupt()
  }).pipe(
    // A Claude that is gone has nothing left to stop, and the event stream reports it.
    Effect.ignore,
    // One that can't even answer this is stuck, and killing it is the only way to stop the turn.
    Effect.timeoutOrElse({ duration: '5 seconds', orElse: () => launcher.kill }),
  )

  const setMode = (mode: PermissionMode) =>
    within(
      Effect.tryPromise({ try: () => claude.setPermissionMode(mode), catch: failed }),
      10_000,
      () => new ProviderError({ message: 'Claude didn’t switch what it may do in time. Try again.' }),
    )
  const applyFlags = (flags: Parameters<Query['applyFlagSettings']>[0]) =>
    within(
      Effect.tryPromise({ try: () => claude.applyFlagSettings(flags), catch: failed }),
      10_000,
      () => new ProviderError({ message: 'Claude didn’t take the new settings in time. Try again.' }),
    )
  /** These replace all of the earlier ones. */
  const { permissions = {} } = typeof options.settings === 'object' ? options.settings : {}
  const judgeItself = Effect.gen(function* () {
    const wasAuto = way === 'auto'
    way = null
    // Its judge would go by what a stranger’s files say. The answer is the mode that it is in now.
    if (isStrange || (yield* setMode('auto'))?.mode !== 'auto')
      return yield* new ProviderError({ message: 'Claude has no auto mode here.' })
    if (!wasAuto) yield* applyFlags({ permissions: { ...permissions, denyInsteadOfPrompting: true }, autoMode: AUTO })
    way = 'auto'
  })
  /** Where it may edit without asking, while `way` is `edits`. */
  let editable = ''
  const editOnly = Effect.gen(function* () {
    const isTold = way === 'edits'
    way = null
    editable = yield* folderNow
    const edits = editsIn(editable)
    const allow = [...(permissions.allow ?? []), ...(edits === null ? [] : [`Edit(${edits})`])]
    yield* applyFlags({ permissions: { ...permissions, allow }, autoMode: null })
    yield* setMode('default')
    way = 'edits'
    if (isTold) return
    emit([
      { _tag: 'Notice', text: 'Claude can’t judge commands by itself here. It edits files, and asks for the rest.' },
    ])
  })
  const goTo = Effect.fnUntraced(function* (next: 'own' | 'plan' | 'alone') {
    // Each time, as a change of the model can take it away.
    if (next === 'alone') {
      if (way !== 'edits') return yield* Effect.catch(judgeItself, () => editOnly)
      // The chat may have moved since.
      return (yield* folderNow) === editable ? undefined : yield* editOnly
    }
    if (next === way) return
    const wasAlone = isUnwatched()
    way = null
    if (wasAlone) yield* applyFlags({ permissions, autoMode: null })
    yield* setMode(next === 'plan' ? 'plan' : (options.permissionMode ?? 'default'))
    way = next
  })

  let parts: ContextFill['parts']
  /** Keeps the last known ones until Claude tells the new, or the list would go away and come back at every step. */
  const withParts = (event: ProviderEvent): ProviderEvent => {
    if (event._tag !== 'ContextUsed') return event
    if (event.context === null) parts = undefined
    return event.context && parts ? { ...event, context: { ...event.context, parts } } : event
  }
  /**
   * How much fits and what takes it. Without this the first is only known when a turn ends. Claude tells it from what it
   * has at hand, without a request to its service.
   */
  const tellContext = (asked: object) =>
    Effect.tryPromise(() => claude.getContextUsage({ detail: 'summary' })).pipe(
      Effect.timeout('5 seconds'),
      Effect.tap((usage) =>
        Effect.sync(() => {
          // Cleared or used further meanwhile.
          if (conversation.filled() !== asked) return
          const size = conversation.sized(usage.rawMaxTokens)
          if (size === null) return
          parts = partsOf(usage)
          emit([{ _tag: 'ContextUsed', context: { used: usage.totalTokens, size, parts } }])
        }),
      ),
      Effect.ignore,
    )

  let isGapTold = false
  /** Claude changes under us. One message in a new shape must not cost the rest, least of all the end of the turn. */
  const receive = (message: SDKMessage, end: string | null) =>
    Effect.try({ try: () => conversation.receive(message, end).map(withParts), catch: (error) => error }).pipe(
      Effect.catch((error) => {
        const gap = isGapTold ? [] : [{ _tag: 'Notice', text: missingFrom(CLAUDE.name) } as const]
        isGapTold = true
        return Effect.as(Effect.logWarning('skipped a message from Claude', error), gap)
      }),
    )

  yield* Stream.fromAsyncIterable(claude, failed).pipe(
    Stream.runForEach((message) =>
      Effect.gen(function* () {
        // The old ones don't fit into what is left.
        if (message.type === 'system' && message.subtype === 'compact_boundary') parts = undefined
        // By a rule or a hook of the user's own: such a command never ran.
        if (message.type === 'result')
          for (const denied of message.permission_denials ?? []) afters.delete(denied.tool_use_id)
        // Those of a user who is there are their own.
        if (message.type === 'result' && way === 'auto')
          for (const { tool_input, tool_name, tool_use_id } of message.permission_denials ?? [])
            if (tool_name !== STEPS_CALL) conversation.held(tool_use_id, callName(tool_name, tool_input))
        const before = conversation.filled()
        const received: ReadonlyArray<ProviderEvent> = yield* receive(message, yield* endOfOutput(message))
        hasSetOne ||= received.some(setsTimer)
        emit(received)
        for (const event of received) if (event._tag === 'Moved') entered = event.path
        const filled = conversation.filled()
        if (filled !== null && filled !== before) yield* Effect.forkIn(tellContext(filled), scope)
        if (received.some((event) => event._tag === 'TurnEnded')) {
          sent = stopWanted = false
          entered = null
          folders.clear()
          // Of a command that was stopped Claude may not say that it is over.
          for (const id of [...afters.keys()]) yield* Effect.forkIn(finish(id), scope)
          // Claude tells nothing at the end of a turn that was stopped or failed.
          tellTimer(soonestAfter(crons, yield* Clock.currentTimeMillis))
        }
        // Again: Claude accepts an interrupt before this message, but then runs the turn anyway.
        else if (stopWanted && message.type === 'system' && message.subtype === 'init')
          yield* Effect.forkIn(stop, scope)
      }),
    ),
    Effect.andThen(new ProviderError({ message: 'Claude stopped.' })),
    Effect.catchTag('ProviderError', (error) => Queue.fail(events, error)),
    Effect.forkScoped,
  )

  // By itself Claude passes output on only once a command is over, and never that of one in the background.
  const readOutput = (id: string) =>
    Effect.tryPromise(() => (claude as Query & Untyped).getTaskOutput(id)).pipe(
      Effect.timeout('5 seconds'),
      Effect.tap((answer) => Effect.map(Clock.currentTimeMillis, (now) => emit(conversation.read(id, answer, now)))),
      Effect.ignore,
    )
  yield* Effect.suspend(() =>
    Effect.forEach(conversation.readable(), readOutput, { concurrency: 'unbounded', discard: true }),
  ).pipe(Effect.repeat(Schedule.spaced('2 seconds')), Effect.forkScoped)

  const { account } = yield* within(
    Effect.tryPromise({ try: () => claude.initializationResult(), catch: failed }),
    60_000,
    () => new ProviderError({ message: 'Claude didn’t start in time. Try again.' }),
  )
  yield* requireSignIn(account)

  return {
    get providerThreadId() {
      return conversation.sessionId()
    },
    events: Stream.fromQueue(events),
    sendTurn: (text, settings, before, images = [], planning = false, id?: ItemId, isOwn = false, isAlone = false) =>
      Effect.gen(function* () {
        const flags = flagSettings(settings)
        if (JSON.stringify(flags) !== applied) {
          yield* applyFlags(flags)
          applied = JSON.stringify(flags)
        }
        yield* goTo(planning ? 'plan' : isAlone ? 'alone' : 'own')
        // The user may have installed the skill after this session started.
        if (text.startsWith('/'))
          yield* Effect.tryPromise(() => claude.reloadSkills()).pipe(Effect.timeout('5 seconds'), Effect.ignore)
        const pictures = yield* picturesFrom(images)
        sent = true
        stopWanted = false
        yield* Queue.offer(input, {
          type: 'user',
          message: messageFrom(pictures, before, text),
          parent_tool_use_id: null,
          ...(id && { uuid: id as string as UUID }),
          // Only then does “ultracode” in it start a workflow.
          ...(isOwn && { origin: { kind: 'human' } }),
          ...(yield* orNoGuess),
        })
      }),
    steer: (id, text, images) =>
      Effect.gen(function* () {
        const turn = conversation.steerable()
        const pictures = yield* picturesFrom(images)
        // The next turn may have begun with this very message. A command waits until all that runs is done.
        if (turn === null || turn !== conversation.steerable() || isSlashCommand(text) || stopWanted || asks.size > 0)
          return yield* new ProviderError({ message: 'Claude can’t take a message now.' })
        conversation.steer(id)
        yield* Queue.offer(input, {
          type: 'user',
          message: messageFrom(pictures, [], text, afterPath(text)),
          parent_tool_use_id: null,
          uuid: id as string as UUID,
          // Moves what runs to the background, or stops the reply that is being written, and goes on in the same turn.
          priority: 'now',
          origin: { kind: 'human' },
          ...(yield* orNoGuess),
        })
      }),
    interrupt: Effect.suspend(() => {
      // The turn can end just before Stop arrives. Kept, it would stop whatever Claude starts next by itself.
      stopWanted = sent || conversation.isOpen()
      if (conversation.isOpen()) return stop
      // One that doesn't even begin is stuck too.
      const isStuck = () => stopWanted && !conversation.isOpen()
      const giveUp = Effect.suspend(() => (isStuck() ? launcher.kill : Effect.void))
      return Effect.asVoid(Effect.forkIn(Effect.delay(giveUp, '5 seconds'), scope))
    }),
    respond: (id, answer) =>
      Effect.sync(() => {
        const waiting = asks.get(id)
        if (!waiting) return
        asks.delete(id)
        const isNo = answer === 'decline' || isRefusal(answer) || answer === 'unanswered'
        if (isNo) afters.delete(id)
        if (isRewritten(answer)) rewritten.add(id)
        waiting.resolve(waiting.ask.answer(answer))
        if (isNo) conversation.declined(id)
        emit([{ _tag: 'ApprovalResolved', id }])
      }),
    stopTask: (id) => Effect.tryPromise({ try: () => claude.stopTask(id), catch: failed }),
    askSide: (question, earlier) => {
      const history = earlier.map(({ answer, question }) => ({ question, response: answer }))
      const asked = sent || conversation.isOpen() ? besideTurn(question) : question
      return within(
        Effect.tryPromise({
          try: (signal) => (claude as Query & Untyped).askSideQuestion(asked, { history, signal }),
          catch: failed,
        }),
        60_000,
        () => new ProviderError({ message: 'Claude didn’t answer within a minute.' }),
      ).pipe(
        Effect.flatMap((reply) => {
          const answer = answerIn(reply)
          return typeof answer === 'string' ? Effect.succeed(answer) : answer
        }),
      )
    },
    isNeeded: Effect.sync(() => hasSetOne || timer !== null || conversation.hasBackground()),
    isAwaiting: Effect.suspend(() => {
      const outputs = conversation.outputs()
      const files = outputs.filter((file) => file !== null)
      // A monitor ends by itself.
      if (files.length < outputs.length) return Effect.succeed(true)
      return Effect.map(Effect.forEach(files, launcher.isPending), (pending) => pending.includes(true))
    }),
    usage: within(
      Effect.tryPromise({ try: () => usageOf(claude), catch: failed }),
      5_000,
      () => new ProviderError({ message: 'Claude didn’t tell its usage in time.' }),
    ),
  } satisfies Session
})

/**
 * `folder` is the app's own: for the links that show Claude the shared skills, and for what its shell reads. `mayGuess`:
 * whether the user wants guesses of the next message, asked before each. `projects`: those that `gh` keeps to itself.
 */
export const make = (
  folder: string,
  mayGuess: Effect.Effect<boolean> = Effect.succeed(true),
  projects: Effect.Effect<ReadonlyArray<Project>> = Effect.succeed([]),
) =>
  Effect.gen(function* () {
    const shell = yield* writeShell(join(folder, 'shell'))
    const login = yield* LoginEnv
    const shellAnswer = yield* ShellAnswer
    const folderEnv = yield* FolderEnv
    // Not the scope this is made in, or every process would live as long as the app.
    const services = Context.pick(
      ChildProcessSpawner.ChildProcessSpawner,
      AgentProcesses,
      Exec,
    )(yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | AgentProcesses | Exec>()).pipe(
      Context.add(ShellAnswer, shellAnswer),
    )

    const envOf = (env: Env, home: Home) => ({
      ...agentEnv(env, []),
      // Never the user's own folder: Claude looks for another login as soon as the first of these is set. The second
      // holds logins that all accounts would share.
      ...(home !== null && { CLAUDE_CONFIG_DIR: home, ANTHROPIC_CONFIG_DIR: join(home, 'anthropic') }),
    })

    const homeOf = (env: Env, home: Home) => home ?? env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')

    /** Where this Claude finds the shared skills, and what the user should know about them. */
    const shareSkills = Effect.fnUntraced(function* (env: Env, cwd: string, home: Home) {
      const bridge = join(folder, 'bridge', SharedContext.memoryKey(cwd) + (home === null ? '' : `-${basename(home)}`))
      const claudeHome = homeOf(env, home)
      const folders = { bridge, cwd, home: homedir(), claudeHome }
      const skipped = yield* Effect.tryPromise({
        try: () => linkSkills(folders),
        catch: (error) => new ProviderError({ message: `Could not link the shared skills: ${messageOf(error)}` }),
      })
      return { bridge, skipped, folders }
    })

    /** How a Claude in a project's folder is started. */
    const optionsFor = Effect.fnUntraced(function* ({
      cwd,
      env: extra,
      grants,
      home,
      permission,
      resume,
      title,
      tools,
      whose,
    }: Omit<SessionConfig, 'isFromElsewhere'>) {
      const isStrange = whose === 'strange'
      const env = yield* login
      const binary = yield* locate(CLAUDE, env)
      const context = yield* SharedContext.load(cwd, resume === null)
      const mcp = resolveServers(context.mcpServers, env)
      const { bridge, folders, skipped } = yield* shareSkills(env, cwd, home)
      // The project may choose the Node, a stranger may not.
      const { PATH: path }: EnvChange = isStrange ? {} : yield* folderEnv(cwd)
      const options = {
        ...queryOptions({
          cwd,
          context,
          nested: whose !== 'own' ? '' : yield* nestedInstructions(cwd),
          bridge,
          askedOnly: yield* Effect.promise(() => askedOnlyInCodex(folders)),
          mcpServers: mcp.servers,
          permission,
          grants,
          whose,
          tools,
        }),
        env: {
          ...envOf(env, home),
          ...extra,
          ...(shell !== null && { CLAUDE_ENV_FILE: shell }),
          // Not as its own, or its MCP servers would get it too.
          ...(path !== undefined && { HEARTHSIDE_PATH: path }),
          ...(tools && pastProxies(env)),
          // Also when not: they may have it on for their terminal.
          CLAUDE_CODE_ENABLE_CFC: mayUseChrome(grants, isStrange) ? '1' : '0',
        },
        pathToClaudeCodeExecutable: binary,
        title,
      }
      return { options, notices: [...context.notices, ...mcp.notices, ...skipped] }
    })
    const start = Effect.fn('ClaudeDriver.start')(function* (config: SessionConfig) {
      const { aroundCommand, isFromElsewhere, neverRules, reminder, resume, where, whose } = config
      // Claude needs longer to get to its first command.
      if (shell !== null) yield* Effect.forkScoped(writeNames(dirname(shell), projects))
      const { notices, options } = yield* optionsFor(config)
      const hooks = {
        SubagentStart: [{ hooks: instructHelper }],
        ...(reminder && { SessionStart: [{ matcher: 'compact', hooks: [remind(reminder)] }] }),
      }
      return yield* openSession(
        { ...options, hooks },
        yield* makeLauncher,
        resume,
        notices,
        neverRules,
        aroundCommand,
        whose === 'strange',
        isFromElsewhere,
        mayGuess,
        where,
      ).pipe(
        Effect.mapError((error) =>
          resume !== null && error.message.startsWith('No conversation found')
            ? new ProviderError({ message: error.message, isLost: true })
            : error,
        ),
      )
    })
    const askAgain = Effect.fn('ClaudeDriver.askAgain')(function* (config: AgainConfig) {
      const { home, providerThreadId: resume, settings, step } = config
      const resumeSessionAt = yield* History.entryBefore(resume, step, envOf(yield* login, home))
      const { options } = yield* optionsFor({ ...config, resume, permission: 'ask' })
      const { effortLevel, model } = flagSettings(settings)
      const at = {
        ...options,
        ...(model && { model }),
        ...(effortLevel && { effort: effortLevel }),
        resume,
        resumeSessionAt,
      }
      const once = Effect.scoped(Effect.flatMap(makeLauncher, (launcher) => onceMore(at, launcher)))
      // The first reads the whole chat, the others what the service then still has of it.
      const first = yield* once
      return [first, ...(yield* Effect.all([once, once, once], { concurrency: 3 }))]
    })
    const startAlone = Effect.fn('ClaudeDriver.startAlone')(function* ({
      cwd,
      env: extra,
      home,
      neverRules,
      project,
    }: AloneConfig) {
      const env = yield* login
      const { PATH: path }: EnvChange = yield* folderEnv(project)
      const options = {
        ...aloneOptions(cwd, yield* Effect.promise(SharedContext.readInstructions)),
        env: {
          ...envOf(env, home),
          ...extra,
          // A `pkill` of its own ends what has this mark.
          HEARTHSIDE_CHAT: randomUUID(),
          ...(shell !== null && { CLAUDE_ENV_FILE: shell }),
          ...(path !== undefined && { HEARTHSIDE_PATH: path }),
          CLAUDE_CODE_ENABLE_CFC: '0',
        },
        pathToClaudeCodeExecutable: yield* locate(CLAUDE, env),
        // Or it has another model make one.
        title: 'Hearthside',
      }
      const noGuess = Effect.succeed(false)
      const launcher = yield* makeLauncher
      return yield* openSession(options, launcher, null, [], neverRules, undefined, false, false, noGuess)
    })
    const models = Effect.fn('ClaudeDriver.models')(function* (cwd: string, home: Home) {
      const env = yield* login
      const binary = yield* locate(CLAUDE, env)
      const launcher = yield* makeLauncher
      const settings = settingsFor(yield* whoseCode(cwd))
      return yield* listModels(
        { cwd, env: envOf(env, home), pathToClaudeCodeExecutable: binary, ...settings },
        launcher,
      )
    }, Effect.scoped)
    const skills = Effect.fn('ClaudeDriver.skills')(function* (cwd: string, home: Home) {
      const env = yield* login
      const pathToClaudeCodeExecutable = yield* locate(CLAUDE, env)
      const { bridge } = yield* shareSkills(env, cwd, home)
      const options = {
        ...{ cwd, additionalDirectories: [bridge], env: envOf(env, home), pathToClaudeCodeExecutable },
        ...settingsFor(yield* whoseCode(cwd)),
      }
      const commands = yield* askClaude(options, yield* makeLauncher, 'list its skills', (claude) =>
        claude.supportedCommands(),
      )
      const skills = commands.filter(({ builtin }) => !builtin)
      return [...skills.map(({ description, name }) => ({ name, description })), COMPACT]
    }, Effect.scoped)
    const usage = Effect.fn('ClaudeDriver.usage')(function* (home: Home) {
      const env = yield* login
      const binary = yield* locate(CLAUDE, env)
      const launcher = yield* makeLauncher
      return yield* readUsage({ cwd: tmpdir(), env: envOf(env, home), pathToClaudeCodeExecutable: binary }, launcher)
    }, Effect.scoped)
    const draft = Effect.fn('ClaudeDriver.draft')(function* (request: DraftRequest, home: Home) {
      const env = yield* login
      const pathToClaudeCodeExecutable = yield* locate(CLAUDE, env)
      const options = { cwd: tmpdir(), env: envOf(env, home), pathToClaudeCodeExecutable }
      return yield* writeDraft(options, yield* makeLauncher, request)
    }, Effect.scoped)
    const orSignIn = (home: Home) => tellSignIn(CLAUDE, login, home)
    const search = yield* makeSearch()
    return {
      start: (config) =>
        start(config).pipe(orNotRead(login, shellAnswer), orSignIn(config.home), Effect.provideContext(services)),
      startAlone: (config) => startAlone(config).pipe(orSignIn(config.home), Effect.provideContext(services)),
      askAgain: (config) =>
        askAgain(config).pipe(orNotRead(login, shellAnswer), orSignIn(config.home), Effect.provideContext(services)),
      draft: (request, home) => draft(request, home).pipe(orSignIn(home), Effect.provideContext(services)),
      models: (cwd, home) => models(cwd, home).pipe(orSignIn(home), Effect.provideContext(services)),
      skills: (cwd, home) => skills(cwd, home).pipe(orSignIn(home), Effect.provideContext(services)),
      usage: (home) => usage(home).pipe(orSignIn(home), Effect.provideContext(services)),
      status: (home) =>
        Effect.gen(function* () {
          const env = yield* login
          const status = yield* readStatus(yield* locate(CLAUDE, env), envOf(env, home))
          const noGuesses = yield* Effect.promise(() => hasGuessesOff(homeOf(env, home), env))
          return yield* withSignIn(CLAUDE, login, home, { ...status, ...(noGuesses && { noGuesses }) })
        }).pipe(Effect.provideContext(services)),
      conversations: (home) => Effect.flatMap(login, (env) => History.listConversations(envOf(env, home))),
      search: (words, among, home) =>
        Stream.unwrap(Effect.map(login, (env) => search(words, among, home ?? '', envOf(env, home)))),
      adopt: (id, places, home) => Effect.flatMap(login, (env) => History.adopt(id, places, envOf(env, home))),
      copyUpTo: (cut, _cwd, home) => Effect.flatMap(login, (env) => History.copyUpTo(cut, envOf(env, home))),
      forget: (id, home) => Effect.flatMap(login, (env) => History.forget(id, envOf(env, home))),
      keep: (ids, quietSince, home) => Effect.flatMap(login, (env) => History.keep(ids, quietSince, envOf(env, home))),
      signIn: (home, codes) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const env = yield* login
            const binary = yield* locate(CLAUDE, env)
            const args = ['auth', 'login', '--claudeai']
            return runSignIn(CLAUDE.name, { binary, args, cwd: home, env: envOf(env, home) }, codes)
          }),
        ).pipe(Stream.provideContext(services)),
      signOut: (home) =>
        Effect.gen(function* () {
          const env = yield* login
          yield* signOut(yield* locate(CLAUDE, env), envOf(env, home))
        }).pipe(Effect.provideContext(services)),
    } satisfies ProviderDriver
  })
