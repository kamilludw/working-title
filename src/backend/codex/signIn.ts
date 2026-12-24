import { Effect, Schema } from 'effect'
import type { AccountStatus } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'

const Optional = Schema.optionalKey(Schema.NullOr(Schema.String))
const Account = Schema.Struct({
  account: Schema.NullOr(Schema.Struct({ email: Optional, workspaceName: Optional, planType: Optional })),
  requiresOpenaiAuth: Schema.Boolean,
})
const readAccount = (server: AppServer) => server.request('account/read', { refreshToken: false }, Account)

export const requireSignIn = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* readAccount(server)
  if (account === null && requiresOpenaiAuth)
    return yield* new ProviderError({ message: 'Codex is not signed in. Sign in under Settings.', isSignedOut: true })
})

export const readStatus = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* readAccount(server)
  if (account === null && requiresOpenaiAuth) return { _tag: 'SignedOut', command: null } satisfies AccountStatus
  const as = [account?.email, account?.workspaceName, account?.planType].filter(Boolean).join(' · ') || null
  return { _tag: 'SignedIn', as } satisfies AccountStatus
})
