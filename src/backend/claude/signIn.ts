import type { AccountInfo } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import { ProviderError } from '../Driver.ts'

export const requireSignIn = (account: AccountInfo) =>
  account.tokenSource === 'none' && !account.apiKeySource
    ? new ProviderError({
        message: 'Claude is not signed in. Sign in with the Claude desktop app or `claude auth login`.',
      })
    : Effect.void
