import { Effect, Schema } from 'effect'
import { ProviderError } from '../Driver.ts'
import type { AppServer } from './AppServer.ts'

const Account = Schema.Struct({ account: Schema.NullOr(Schema.Unknown), requiresOpenaiAuth: Schema.Boolean })

export const requireSignIn = Effect.fnUntraced(function* (server: AppServer) {
  const { account, requiresOpenaiAuth } = yield* server.request('account/read', { refreshToken: false }, Account)
  if (account === null && requiresOpenaiAuth)
    return yield* new ProviderError({
      message: 'Codex is not signed in. Sign in with the ChatGPT app or `codex login`.',
    })
})
