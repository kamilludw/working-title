import { type ModelInfo, type Options, type Query, query } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import { ProviderError } from '../Driver.ts'
import type { Launcher } from './process.ts'
import { requireSignIn } from './signIn.ts'

/**
 * Asks a Claude that is started just for this. It never gets a message, so it costs nothing. `what` completes "Claude
 * did not".
 */
export const askClaude = Effect.fnUntraced(function* <A>(
  options: Options,
  launcher: Launcher,
  what: string,
  ask: (claude: Query, models: ReadonlyArray<ModelInfo>) => Promise<A>,
) {
  const claude = query({
    // Never says anything, and ends with the process.
    prompt: (async function* () {
      await new Promise(() => {})
    })(),
    options: {
      ...options,
      persistSession: false,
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
      duration: '30 seconds',
      orElse: () => new ProviderError({ message: `Claude did not ${what} in time.` }),
    }),
  )
})
