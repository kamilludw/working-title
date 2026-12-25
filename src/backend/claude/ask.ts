import { type ModelInfo, type Options, type Query, query } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import { ProviderError } from '../Driver.ts'
import type { Launcher } from './process.ts'
import { requireSignIn } from './signIn.ts'

/** Never says anything, and ends with the process. */
const silence = async function* () {
  await new Promise(() => {})
}

/**
 * Asks a Claude that is started just for this. Without a `message` it costs nothing. `what` completes "Claude did not".
 */
export const askClaude = Effect.fnUntraced(function* <A>(
  options: Options,
  launcher: Launcher,
  what: string,
  ask: (claude: Query, models: ReadonlyArray<ModelInfo>) => Promise<A>,
  message: string | null = null,
) {
  const claude = query({
    prompt: message ?? silence(),
    options: {
      ...options,
      persistSession: false,
      // Or Claude has another model name it, with all of the message once more.
      title: 'Hearthside',
      mcpServers: {},
      strictMcpConfig: true,
      settingsDelivery: 'initialize',
      settings: { disableAllHooks: true },
      spawnClaudeCodeProcess: launcher.spawn,
    },
  })
  yield* Effect.addFinalizer(() => Effect.sync(() => claude.close()))
  yield* launcher.track
  const failed = (error: unknown) =>
    new ProviderError({
      message: `Claude did not ${what}. ${launcher.lastError() || (error instanceof Error ? error.message : error)}`,
    })
  return yield* Effect.tryPromise({ try: () => claude.initializationResult(), catch: failed }).pipe(
    Effect.tap(({ account }) => requireSignIn(account)),
    Effect.andThen(({ models }) => Effect.tryPromise({ try: () => ask(claude, models), catch: failed })),
    Effect.timeoutOrElse({
      duration: message === null ? '30 seconds' : '2 minutes',
      orElse: () => new ProviderError({ message: `Claude did not ${what} in time.` }),
    }),
  )
})
