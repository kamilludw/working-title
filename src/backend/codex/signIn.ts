import { Effect, Schema } from 'effect'
import type { AccountStatus } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'

/** Every chat waits for this, so what only names the account is not asked to fit. */
const Account = Schema.Struct({
  account: Schema.NullOr(Schema.Unknown),
  requiresOpenaiAuth: Schema.Boolean,
})

const signedOut = () =>
  new ProviderError({ message: 'Codex is not signed in. Sign in under Settings.', isSignedOut: true })

/** Codex first asks its service about the account. What it says when that fails is about its insides. */
const inPlainWords = (error: ProviderError) => {
  if (/could not be refreshed|unauthorized \(401\)/.test(error.message)) return signedOut()
  if (error.message.includes('workspace routing discovery failed'))
    return new ProviderError({ message: 'OpenAI can’t be reached. Check your connection, then try again.' })
  return error
}

/** Fails when Codex needs a sign-in. */
const askAccount = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* server.request('account/read', { refreshToken: false }, Account).pipe(
    Effect.tapError(({ message }) => Effect.logWarning(`could not read the account: ${message}`)),
    Effect.mapError(inPlainWords),
  )
  if (account === null && requiresOpenaiAuth) return yield* signedOut()
  return { account, requiresOpenaiAuth }
})

const isPlan = Schema.is(Schema.Struct({ type: Schema.Literal('chatgpt') }))

/** Fails when Codex needs a sign-in. Gives whether a ChatGPT plan pays for it. */
export const requireSignIn = (server: AppServer) =>
  Effect.map(askAccount(server), ({ account, requiresOpenaiAuth }) => requiresOpenaiAuth && isPlan(account))

export const readStatus = (server: AppServer) =>
  askAccount(server).pipe(
    Effect.map(({ account }): AccountStatus => {
      const { email, planType, workspaceName } = Object(account) as Record<string, unknown>
      const known = [email, workspaceName, planType].filter((it) => typeof it === 'string' && it !== '')
      return { _tag: 'SignedIn', as: known.join(' · ') || null }
    }),
    Effect.catchIf(
      ({ isSignedOut }) => isSignedOut === true,
      () => Effect.succeed<AccountStatus>({ _tag: 'SignedOut', command: null }),
    ),
  )
