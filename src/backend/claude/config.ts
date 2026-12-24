import type { McpServerConfig, Options } from '@anthropic-ai/claude-agent-sdk/core'
import type { Grant, Permission } from '../../shared/domain.ts'
import { PREVIEW_INTRO, PREVIEW_SERVER, type PreviewAccess } from '../agentPreview/access.ts'
import type { Env } from '../LoginEnv.ts'
import type { SharedContext } from '../SharedContext.ts'

const REFERENCE = /\$\{(\w+)\}/g

/**
 * Fills in `${NAME}`. The values reach Claude over stdin, so unlike with Codex they never enter its environment, where
 * the commands it runs could read them.
 */
export const resolveServers = (servers: SharedContext['mcpServers'], env: Env) => {
  const resolved: Record<string, McpServerConfig> = {}
  const notices: Array<string> = []
  for (const [name, server] of Object.entries(servers)) {
    const missing = new Set<string>()
    const fill = (text: string) =>
      text.replace(REFERENCE, (_, variable: string) => {
        if (!env[variable]) missing.add(variable)
        return env[variable] ?? ''
      })
    const fillAll = (values: Readonly<Record<string, string>> = {}) =>
      Object.fromEntries(Object.entries(values).map(([key, value]) => [key, fill(value)]))
    const config: McpServerConfig =
      'command' in server
        ? { command: fill(server.command), args: (server.args ?? []).map(fill), env: fillAll(server.env) }
        : { type: 'http', url: fill(server.url), headers: fillAll(server.headers) }
    if (missing.size > 0)
      notices.push(`MCP server "${name}" skipped: ${[...missing].join(', ')} not set in your shell.`)
    else resolved[name] = config
  }
  return { servers: resolved, notices }
}

const DAY = 24 * 60 * 60_000

const MODES = { ask: 'default', edit: 'acceptEdits', full: 'bypassPermissions' } as const

/** Like all of these, it reaches Claude over stdin. */
const previewServer = ({ token, url }: PreviewAccess): McpServerConfig => ({
  type: 'http',
  url,
  headers: { Authorization: `Bearer ${token}` },
  // The user may take long to answer.
  timeout: DAY,
})

export const queryOptions = (input: {
  readonly cwd: string
  readonly context: SharedContext
  /** Folder whose `.claude/skills` links to the shared skills. */
  readonly bridge: string
  readonly mcpServers: Record<string, McpServerConfig>
  readonly permission: Permission
  readonly grants: ReadonlyArray<Grant>
  readonly isFork?: boolean
  readonly preview?: PreviewAccess
}) =>
  ({
    cwd: input.cwd,
    // Otherwise the hooks and MCP servers in a stranger's code would start with Claude, without a question.
    ...(input.isFork && { settingSources: ['user' as const] }),
    // Without this, the user's or the project's own settings could start in a mode that doesn't ask.
    permissionMode: MODES[input.permission],
    // Only then: a project's subagents could otherwise ask for that mode too.
    ...(input.permission === 'full' && { allowDangerouslySkipPermissions: true }),
    // Whether to plan first is the user's choice.
    disallowedTools: ['EnterPlanMode'],
    includePartialMessages: true,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: [input.context.instructions, input.preview && PREVIEW_INTRO].filter(Boolean).join('\n\n'),
    },
    additionalDirectories: [input.bridge],
    mcpServers: { ...input.mcpServers, ...(input.preview && { [PREVIEW_SERVER]: previewServer(input.preview) }) },
    // The default puts settings on the command line, which other users of the machine can read.
    settingsDelivery: 'initialize',
    settings: {
      autoMemoryDirectory: input.context.memoryDir,
      pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } },
      // Claude checks both the link and what it points to. A second slash marks an absolute path.
      permissions: {
        allow: [
          ...[input.context.skillsDir, input.bridge].map((path) => `Read(/${path}/**)`),
          // The app asks for these itself, as only it knows what an element is called.
          ...(input.preview ? [`mcp__${PREVIEW_SERVER}`] : []),
          // For every tool that writes files.
          ...(input.grants.includes('memory') ? [`Edit(/${input.context.memoryDir}/**)`] : []),
        ],
      },
    },
  }) satisfies Options
