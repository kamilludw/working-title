import { Context, Effect, type Scope } from 'effect'
import type { ProjectId, Thread } from '../../shared/domain.ts'
import type { Env } from '../LoginEnv.ts'

/** What agents call the app's own MCP server. */
export const PREVIEW_SERVER = 'hearthside_preview'

/** What one session of an agent needs to use its page. */
export interface PreviewAccess {
  readonly url: string
  /** Proves which chat it is. Only the agent itself may have it, not the commands that it runs. */
  readonly token: string
}

export const PREVIEW_INTRO = `You can see and use web pages that this computer serves, with the ${PREVIEW_SERVER} tools: open, look, read, click, type, press and console. After you change something that shows in a page, check it there.`

/** Or the user's proxy would get what agents ask this computer, with the token in it. */
export const pastProxies = (env: Env): Env => {
  const names = ['NO_PROXY', 'no_proxy']
  if (!Object.keys(env).some((name) => /^(?:https?|all)_proxy$/i.test(name))) return {}
  const known = names.map((name) => env[name]).find((value) => value)
  const all = known ? `${known},127.0.0.1` : '127.0.0.1'
  return known === '*' ? {} : Object.fromEntries(names.map((name) => [name, all]))
}

/**
 * Lets agents use a preview. Without the app's main process there is none, as in most tests. The tools themselves are in
 * `tools.ts`: they need the threads, which need this.
 */
export const AgentPreview = Context.Reference<{
  /** Whether the user lets agents do so in a project. */
  readonly isOn: (project: ProjectId) => Effect.Effect<boolean>
  /** For as long as the session lasts. */
  readonly admit: (thread: Pick<Thread, 'id' | 'projectId'>) => Effect.Effect<PreviewAccess, never, Scope.Scope>
}>('hearthside/backend/AgentPreview', {
  defaultValue: () => ({ isOn: () => Effect.succeed(false), admit: () => Effect.die('no preview') }),
})
