import { Effect, Schema } from 'effect'
import type { AccountStatus } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'

/** Every chat waits for this, so what only names the account is not asked to fit. */
const Account = Schema.Struct({
  account: Schema.NullOr(Schema.Unknown),
  requiresOpenaiAuth: Schema.Boolean,
})
const readAccount = (server: AppServer) => server.request('account/read', { refreshToken: false }, Account)

const isPlan = Schema.is(Schema.Struct({ type: Schema.Literal('chatgpt') }))

/** Gives whether a ChatGPT plan pays for it. */
export const requireSignIn = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* readAccount(server)
  if (account === null && requiresOpenaiAuth)
    return yield* new ProviderError({ message: 'Codex is not signed in. Sign in under Settings.', isSignedOut: true })
  return requiresOpenaiAuth && isPlan(account)
})

export const readStatus = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* readAccount(server)
  if (account === null && requiresOpenaiAuth) return { _tag: 'SignedOut', command: null } satisfies AccountStatus
  const { email, planType, workspaceName } = Object(account) as Record<string, unknown>
  const as = [email, workspaceName, planType].filter((it) => typeof it === 'string' && it !== '').join(' · ') || null
  return { _tag: 'SignedIn', as } satisfies AccountStatus
})
