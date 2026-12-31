import { realpath } from 'node:fs/promises'
import { type HookInput, type HookJSONOutput, type Options, query } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import type { ItemContent } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'
import { isInside } from '../files/paths.ts'
import { NO_STEP } from './askHistory.ts'
import type { queryOptions } from './config.ts'
import type { Launcher } from './process.ts'
import { requireSignIn } from './signIn.ts'
import { contentOf, reasonOf } from './translate.ts'

/** Enough to look into some memories first. */
const MOST_REQUESTS = 8
const NOT_RUN = 'Only asked for. Nothing ran.'

/** Whether it opens a memory, as what is in one may be what decides. */
const readsMemory = async (folder: string, { tool_input, tool_name }: { tool_name: string; tool_input: unknown }) => {
  const path = tool_name === 'Read' ? Object(tool_input).file_path : null
  if (typeof path !== 'string') return false
  const [inside, file] = await Promise.all([folder, path].map((path) => realpath(path).catch(() => null)))
  return typeof inside === 'string' && typeof file === 'string' && isInside(inside, file)
}

/** Without what Claude says a command is for: whether it is the right one, only the command itself shows. */
const inFull = (content: ItemContent): ItemContent =>
  content._tag === 'Command' ? { _tag: 'Command', command: content.command, output: '' } : content

/**
 * The first thing that Claude does from an entry of a conversation on, in a copy that is kept nowhere. Everything is
 * refused, twice: by the hook, and where that failed by the answer to its question.
 */
export const onceMore = Effect.fnUntraced(function* (
  options: Omit<Options, 'settings' | 'systemPrompt'> &
    Pick<ReturnType<typeof queryOptions>, 'settings' | 'systemPrompt'> & {
      readonly resume: string
      readonly resumeSessionAt: string
    },
  launcher: Launcher,
) {
  let did: ItemContent | null = null
  const refuse = async (told: HookInput): Promise<HookJSONOutput> => {
    if (told.hook_event_name !== 'PreToolUse') return {}
    const answer = (permissionDecision: 'allow' | 'deny') => ({
      hookSpecificOutput: {
        hookEventName: told.hook_event_name,
        permissionDecision,
        permissionDecisionReason: NOT_RUN,
      },
    })
    // Finding a tool is no step either: Claude loads most of them only then.
    if (
      did === null &&
      (told.tool_name === 'ToolSearch' || (await readsMemory(options.settings.autoMemoryDirectory, told)))
    )
      return answer('allow')
    did ??= inFull(contentOf(told.tool_name, told.tool_input))
    return { ...answer('deny'), continue: false, stopReason: NOT_RUN }
  }
  const claude = query({
    // Without a message Claude goes on from where it was, as if it had never stopped.
    prompt: '',
    options: {
      ...options,
      forkSession: true,
      persistSession: false,
      maxTurns: MOST_REQUESTS,
      // Otherwise it has the instructions of when the chat began, and today's memory only as a message before the step.
      systemPrompt: { ...options.systemPrompt, snapshot: false },
      // The user's own hooks are commands, and would run.
      settings: { ...options.settings, disableAllHooks: true },
      // As in a chat, or it has other tools.
      env: { ...options.env, CLAUDE_CODE_REPORT_FINDINGS: '1' },
      canUseTool: async () => ({ behavior: 'deny', message: NOT_RUN }),
      // Without the second a call goes ahead when the hook fails.
      hooks: { PreToolUse: [{ hooks: [refuse], onFailure: 'block' }] },
      spawnClaudeCodeProcess: launcher.spawn,
    },
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => claude.close()))
  yield* launcher.track
  const failed = (error: unknown) => {
    const why = error instanceof Error ? error.message : String(error)
    // Such as one from before a summary.
    const isGone = why.includes('No message found')
    return new ProviderError({
      message: isGone ? NO_STEP : `Claude could not be asked again. ${launcher.lastError() || why}`,
    })
  }
  return yield* Effect.tryPromise({ try: () => claude.initializationResult(), catch: failed }).pipe(
    Effect.tap(({ account }) => requireSignIn(account)),
    Effect.andThen(
      Effect.tryPromise({
        try: async (): Promise<ItemContent> => {
          for await (const message of claude) {
            if (message.type !== 'result') continue
            if (did !== null) return did
            const failure = reasonOf(message)
            if (failure !== null || message.subtype !== 'success') throw new Error(failure ?? 'It stopped early.')
            return { _tag: 'AgentMessage', text: message.result }
          }
          throw new Error('It stopped early.')
        },
        catch: failed,
      }),
    ),
    Effect.timeoutOrElse({
      duration: '3 minutes',
      orElse: () => new ProviderError({ message: 'Claude took too long.' }),
    }),
  )
})
