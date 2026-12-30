import { Effect, Option, Schema } from 'effect'
import type { AppAccess } from '../appTools/access.ts'
import type { AppServer } from './AppServer.ts'
import { APP_TOKEN } from './config.ts'

/**
 * Codex runs this before each command and does as it says. The token is in no argument, which other users of the
 * computer could read. An answer that doesn't come lets the command run, as does one that says nothing.
 */
const hooksOf = ({ hook }: AppAccess) => ({
  PreToolUse: [
    {
      matcher: 'Bash',
      hooks: [
        {
          type: 'command',
          command: `/usr/bin/curl -qs --variable %${APP_TOKEN} --expand-header 'Authorization: Bearer {{${APP_TOKEN}}}' --json @- ${hook.url}`,
          timeout: 10,
        },
      ],
    },
  ],
})

/** The same for the command line of Codex. What JSON calls a text is one in TOML too. */
export const hookArgs = (tools: AppAccess) =>
  hooksOf(tools).PreToolUse.flatMap(({ hooks: [hook], matcher }) => {
    const fields = Object.entries(hook ?? {}).map(([name, value]) => `${name}=${JSON.stringify(value)}`)
    return ['-c', `hooks.PreToolUse=[{matcher=${JSON.stringify(matcher)},hooks=[{${fields.join(',')}}]}]`]
  })

const Listed = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      hooks: Schema.Array(Schema.Struct({ key: Schema.String, source: Schema.String, currentHash: Schema.String })),
    }),
  ),
})

/**
 * What a thread needs for the hook to run, or null when Codex doesn't know it. It leaves out one that isn't trusted
 * without a word, and only tells what to trust once it has it from `hookArgs`.
 */
export const trustedHooks = (server: AppServer, cwd: string, tools: AppAccess) =>
  server.request('hooks/list', { cwds: [cwd] }, Listed).pipe(
    Effect.map(({ data }) => {
      const found = data.flatMap(({ hooks }) => hooks).find(({ source }) => source === 'sessionFlags')
      return found ? { ...hooksOf(tools), state: { [found.key]: { trusted_hash: found.currentHash } } } : null
    }),
    Effect.orElseSucceed(() => null),
  )

/** What Codex tells the hook. */
export const commandAhead = (input: unknown) => Option.getOrNull(decode(input))
const decode = Schema.decodeUnknownOption(
  Schema.Struct({
    turn_id: Schema.String,
    tool_use_id: Schema.String,
    /** The thread of the subagent that is about to run it. */
    agent_id: Schema.optionalKey(Schema.String),
    tool_input: Schema.Struct({ command: Schema.String }),
  }),
)

export const refuse = (permissionDecisionReason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason },
})
