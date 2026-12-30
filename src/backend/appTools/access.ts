import { Context, Effect, type Scope } from 'effect'
import type { Provider, ThreadId } from '../../shared/domain.ts'
import type { Env } from '../LoginEnv.ts'
import type { Client } from './mcpServer.ts'

/** What agents call the app's own MCP server. */
export const APP_SERVER = 'hearthside'

export const APP_INTRO = `When something can only be checked later, such as a nightly run, offer to come back to it and use the ${APP_SERVER} tool follow_up. The user is asked each time, by the tool.

When only the user can run a command, such as a sign-in or one that asks for a secret, write it as inline code that starts with \`! \`, for example \`! gh auth login\`. A click and Enter run it in the terminal of this chat, and you get how it ended and the end of its output, but never what was typed at a hidden prompt.`

/** What one session of an agent needs to use the app's tools. */
export interface AppAccess {
  readonly url: string
  /** Proves which chat it is. Only the agent itself may have it, not the commands that it runs. */
  readonly token: string
  readonly hook: {
    /** Where Codex asks, with the same token, before it runs a command. */
    readonly url: string
    /** Decides what it is told from now on. */
    readonly answerWith: (answer: Hook) => void
  }
}
/** Takes what the agent says of the command, and gives what it wants to hear, both in its own form. */
export type Hook = (input: unknown) => Promise<object>

/** Or the user's proxy would get what agents ask this computer, with the token in it. */
export const pastProxies = (env: Env): Env => {
  const names = ['NO_PROXY', 'no_proxy']
  if (!Object.keys(env).some((name) => /^(?:https?|all)_proxy$/i.test(name))) return {}
  const known = names.map((name) => env[name]).find((value) => value)
  const all = known ? `${known},127.0.0.1` : '127.0.0.1'
  return known === '*' ? {} : Object.fromEntries(names.map((name) => [name, all]))
}

/** What the tools do needs the chats, which need this. So that is told later, with `serve`. */
export const AppTools = Context.Reference<{
  /** For as long as the session lasts. Null when the app has no tools, as in most tests, or can't offer them. */
  readonly admit: (thread: ThreadId, provider: Provider) => Effect.Effect<AppAccess | null, never, Scope.Scope>
  /** `call` is made anew for each session. */
  readonly serve: (tools: (provider: Provider) => Client['tools'], call: (thread: ThreadId) => Client['call']) => void
}>('hearthside/backend/AppTools', {
  defaultValue: () => ({ admit: () => Effect.succeed(null), serve: () => {} }),
})
