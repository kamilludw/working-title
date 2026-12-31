import type { HookInput, HookJSONOutput, McpServerConfig, Options } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect } from 'effect'
import type { Grant, Permission } from '../../shared/domain.ts'
import { APP_INTRO, APP_SERVER, type AppAccess, EARLIER_INTRO } from '../appTools/access.ts'
import { STEPS_INTRO } from '../appTools/steps.ts'
import type { Env } from '../LoginEnv.ts'
import { REPLIES_INTRO } from '../replies.ts'
import { RULE_IN_INDEX, readInstructions, type SharedContext } from '../SharedContext.ts'
import type { Whose } from '../worktrees/heldBack.ts'
import { mayUseChrome, TABS } from './chrome.ts'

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

/**
 * What a rule names to allow every tool that edits files in a folder, and no command. Null when the folder can't be
 * written as a pattern: these can't be escaped in it. A second slash marks an absolute path.
 */
export const editsIn = (folder: string) =>
  /\?| (\/|$)/.test(folder) ? null : `/${folder.replace(/[\\*[\]]/g, '\\$&')}/**`

/** The same for the shared memory, for every tool that writes files. */
const memoryRule = (memoryDir: string) => `Edit(/${memoryDir}/**)`
/**
 * The memory's folder, if Claude has to ask before it writes there. By itself it never does. A rule to ask couldn't be
 * taken back while nobody is there, where it only refuses.
 */
export const guardedMemory = ({ permissionMode, settings }: Pick<Options, 'permissionMode' | 'settings'>) => {
  const { autoMemoryDirectory: folder, permissions } = typeof settings === 'object' ? settings : {}
  const isFree = permissionMode === 'bypassPermissions' || !folder || permissions?.allow?.includes(memoryRule(folder))
  return isFree ? null : folder
}

/** What Claude's own judge is told beside its built-in rules while nobody is there, also of what a script does. */
export const AUTO = {
  hard_deny: [
    '$defaults',
    'Pushing, merging, publishing, releasing or deploying anything, also through a script or a request, even if the message asks for it',
    'Deleting anything outside the project folder',
    'Sending a message, a mail or a comment to other people, also through a script or a request, even if the message asks for it',
  ],
}

export const DAY = 24 * 60 * 60_000

/** Like all of these, it reaches Claude over stdin. */
const appServer = ({ token, url }: AppAccess): McpServerConfig => ({
  type: 'http',
  url,
  headers: { Authorization: `Bearer ${token}` },
  // The user may take long to answer.
  timeout: DAY,
  // Or Claude would have to look for the tool that tells its steps, and doesn't.
  alwaysLoad: true,
})

/** Claude's helpers don't get what is appended to the system prompt. These two leave out a project's CLAUDE.md too. */
const LOOKS_AROUND = ['Explore', 'Plan']
/** Of more than 10,000 characters from one hook, a helper only gets the beginning. */
const PART = /[\s\S]{1,9500}(?:\n|$)|[\s\S]{1,9500}/g
const MOST_PARTS = 10
/** Each hook gives one part of the instructions. They may arrive in any order. */
export const instructHelper = Array.from(
  { length: MOST_PARTS },
  (_, at) =>
    async (told: HookInput): Promise<HookJSONOutput> => {
      if (told.hook_event_name !== 'SubagentStart' || LOOKS_AROUND.includes(told.agent_type)) return {}
      // As they are now: the chat was told of changes too.
      const parts = (await readInstructions()).match(PART) ?? []
      const part = parts[at]
      if (part === undefined) return {}
      const which = parts.length > 1 ? `, part ${at + 1} of ${parts.length} of ~/.agents/AGENTS.md` : ''
      const additionalContext = `The user’s instructions for all agents${which}:\n${part}`
      return { hookSpecificOutput: { hookEventName: told.hook_event_name, additionalContext } }
    },
)

/** Answers on cards are results of a tool to Claude, so its summary of a chat can leave them out. */
export const remind =
  (reminder: Effect.Effect<string>) =>
  async (told: HookInput): Promise<HookJSONOutput> => {
    if (told.hook_event_name !== 'SessionStart' || told.source !== 'compact' || told.agent_id !== undefined) return {}
    const additionalContext = await Effect.runPromise(reminder)
    return additionalContext === '' ? {} : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext } }
  }

/** Otherwise what others' code brings would start with Claude, without a question: hooks, MCP servers, `apiKeyHelper`. */
export const settingsFor = (whose: Whose) => (whose === 'own' ? {} : { settingSources: ['user' as const] })

/** Issue 15 measured it: with this Opus 5.6 wrote 6 of 6 long commands so that they print as they go, without it none. */
const OUTPUT_IS_SEEN =
  'The user sees the newest line that a running command prints. So a loop that waits prints what it sees each round, and a long command in the background is not cut with tail, head or grep: its output does not reach you anyway.'

/** Issue 84 measured it: without this a subagent's review stays a long text, also with `CLAUDE_CODE_REPORT_FINDINGS`. */
const FINDINGS_ARE_SHOWN =
  'When you give the user the findings of a code review, also those that a subagent or a workflow brought back, hand them over with the ReportFindings tool instead of listing them in your reply.'

export const queryOptions = (input: {
  readonly cwd: string
  readonly context: SharedContext
  /** Which folders below have instructions of their own. */
  readonly nested?: string
  /** Folder whose `.claude/skills` links to the shared skills. */
  readonly bridge: string
  /** Skills that Claude may only use when the user names them, and doesn't know that of. */
  readonly askedOnly?: ReadonlyArray<string>
  readonly mcpServers: Record<string, McpServerConfig>
  readonly permission: Permission
  readonly grants: ReadonlyArray<Grant>
  readonly whose?: Whose
  readonly tools: AppAccess | null
}) => {
  const edits = input.permission === 'edit' ? editsIn(input.cwd) : null
  return {
    cwd: input.cwd,
    ...settingsFor(input.whose ?? 'own'),
    // Without this, the user's or the project's own settings could start in a mode that doesn't ask.
    // Nor `acceptEdits`: with that Claude also deletes and overwrites by command without a question.
    permissionMode: input.permission === 'full' ? 'bypassPermissions' : 'default',
    // Only then: a project's subagents could otherwise ask for that mode too.
    ...(input.permission === 'full' && { allowDangerouslySkipPermissions: true }),
    // Whether to plan first is the user's choice.
    disallowedTools: ['EnterPlanMode'],
    includePartialMessages: true,
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: [
        input.context.instructions,
        input.nested,
        input.tools && APP_INTRO,
        input.tools?.looksBack && EARLIER_INTRO,
        input.tools && STEPS_INTRO,
        REPLIES_INTRO,
        RULE_IN_INDEX,
        OUTPUT_IS_SEEN,
        FINDINGS_ARE_SHOWN,
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    additionalDirectories: [input.bridge],
    mcpServers: { ...input.mcpServers, ...(input.tools && { [APP_SERVER]: appServer(input.tools) }) },
    // The default puts settings on the command line, which other users of the machine can read.
    settingsDelivery: 'initialize',
    settings: {
      autoMemoryDirectory: input.context.memoryDir,
      // By default a model, not the user, says yes to commands and web requests while Claude plans.
      useAutoModeDuringPlan: false,
      // Otherwise Claude's thinking arrives as empty blocks.
      showThinkingSummaries: true,
      // By default only some models tell which files a command changed, and only with full access.
      bashEditDiffEnabled: true,
      ...(input.askedOnly?.length && {
        skillOverrides: Object.fromEntries(input.askedOnly.map((name) => [name, 'user-invocable-only' as const])),
      }),
      pluginConfigs: { 'cc-plugin-agents-md@builtin': { options: { instructionFiles: 'claude-md-and-agents-md' } } },
      // Claude checks both the link and what it points to. A second slash marks an absolute path.
      permissions: {
        allow: [
          // The app asks for these itself.
          ...(input.tools ? [`mcp__${APP_SERVER}`] : []),
          ...[input.context.skillsDir, input.bridge].map((path) => `Read(/${path}/**)`),
          ...(edits === null ? [] : [`Edit(${edits})`]),
          ...(mayUseChrome(input.grants, input.whose === 'strange') ? TABS : []),
          ...(input.grants.includes('memory') ? [memoryRule(input.context.memoryDir)] : []),
        ],
      },
    },
  } satisfies Options
}

/** More steps than a search for a bug takes in its quarter of an hour. */
const MOST_STEPS = 150

/**
 * For `startAlone`. Its own sandbox lets every command run without a question, so nothing has to be judged. No settings are
 * read: the user's could let commands out of the sandbox or give them hosts, and a project's start hooks.
 */
export const aloneOptions = (cwd: string, instructions: string) => {
  const edits = editsIn(cwd)
  return {
    cwd,
    settingSources: [],
    mcpServers: {},
    strictMcpConfig: true,
    persistSession: false,
    permissionMode: 'default',
    tools: ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write'],
    maxTurns: MOST_STEPS,
    systemPrompt: { type: 'preset', preset: 'claude_code', append: instructions },
    settingsDelivery: 'initialize',
    settings: {
      autoMemoryEnabled: false,
      sandbox: {
        enabled: true,
        failIfUnavailable: true,
        autoAllowBashIfSandboxed: true,
        allowUnsandboxedCommands: false,
        network: { allowedDomains: [], strictAllowlist: true },
      },
      permissions: { allow: edits === null ? [] : [`Edit(${edits})`] },
    },
  } satisfies Options
}
