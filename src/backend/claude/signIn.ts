import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { AccountStatus } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'
import type { Env } from '../LoginEnv.ts'

export const requireSignIn = (account: AccountInfo) =>
  account.tokenSource === 'none' && !account.apiKeySource
    ? new ProviderError({ message: 'Claude is not signed in. Sign in under Settings.', isSignedOut: true })
    : Effect.void

const Optional = Schema.optionalKey(Schema.NullOr(Schema.String))
const Status = Schema.fromJsonString(
  Schema.Struct({
    loggedIn: Schema.Boolean,
    ...{ email: Optional, orgName: Optional, subscriptionType: Optional },
    /** Since 2.1.318, and only for a login of claude.ai. */
    loginExpiresAt: Schema.optionalKey(Schema.Unknown),
  }),
)

export const readStatus = Effect.fnUntraced(
  function* (binary: string, env: Env) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    // Also prints this when it exits with an error, as it does when signed out.
    const output = yield* spawner.string(
      ChildProcess.make(binary, ['auth', 'status', '--json'], { env, forceKillAfter: '3 seconds' }),
    )
    const { email, loggedIn, loginExpiresAt, orgName, subscriptionType } =
      yield* Schema.decodeUnknownEffect(Status)(output)
    if (!loggedIn) return { _tag: 'SignedOut', command: null } satisfies AccountStatus
    const as = [email, orgName, subscriptionType].filter(Boolean).join(' · ') || null
    const endsAt = typeof loginExpiresAt === 'string' ? Date.parse(loginExpiresAt) : NaN
    return { _tag: 'SignedIn', as, ...(!Number.isNaN(endsAt) && { endsAt }) } satisfies AccountStatus
  },
  Effect.timeout('20 seconds'),
  Effect.mapError(() => new ProviderError({ message: 'Claude did not say whether it is signed in.' })),
)

export const signOut = Effect.fnUntraced(
  function* (binary: string, env: Env) {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* spawner.exitCode(ChildProcess.make(binary, ['auth', 'logout'], { env, forceKillAfter: '3 seconds' }))
  },
  Effect.timeout('30 seconds'),
  Effect.catch(() => Effect.succeed(1)),
  Effect.flatMap((code) =>
    code === 0 ? Effect.void : new ProviderError({ message: 'Claude could not sign out, so the account stays.' }),
  ),
)
