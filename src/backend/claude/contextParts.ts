import type { ContextPart } from '../../shared/domain.ts'

/** What Claude says about its context, as far as it is used here. Some of it is missing in older versions. */
interface Usage {
  readonly categories: ReadonlyArray<{
    readonly id?: string
    readonly name: string
    readonly tokens: number
    readonly kind: string
  }>
  readonly mcpTools: ReadonlyArray<{
    readonly serverName: string
    readonly tokens: number
    readonly isLoaded?: boolean
  }>
  readonly mcpInstructions?: ReadonlyArray<{ readonly serverName: string; readonly tokens: number }>
  readonly memoryFiles: ReadonlyArray<{ readonly path: string; readonly tokens: number }>
  readonly skills?: { readonly skillFrontmatter: ReadonlyArray<Named> }
  readonly messageBreakdown?: {
    readonly userMessageTokens: number
    readonly assistantMessageTokens: number
    readonly toolCallsByType: ReadonlyArray<{
      readonly name: string
      readonly callTokens: number
      readonly resultTokens: number
    }>
  }
}
type Named = ContextPart['inside'][number]

const NAMES: Readonly<Record<string, string>> = {
  system_prompt: 'System prompt',
  system_tools: 'Built-in tools',
  mcp_tools: 'MCP tools',
  mcp_instructions: 'MCP instructions',
  custom_agents: 'Subagents',
  memory_files: 'CLAUDE.md, AGENTS.md and memory',
  skills: 'Skills',
  messages: 'Conversation',
}

/** This is kept with every chat, so not all of what can be hundreds. */
const MOST = 8
const bySize = (a: { readonly tokens: number }, b: { readonly tokens: number }) => b.tokens - a.tokens
const sum = (all: ReadonlyArray<{ readonly tokens: number }>) => all.reduce((total, { tokens }) => total + tokens, 0)
const largest = (all: ReadonlyArray<Named>): ReadonlyArray<Named> => {
  const sorted = all
    .filter(({ tokens }) => tokens > 0)
    .map(({ name, tokens }) => ({ name, tokens }))
    .sort(bySize)
  if (sorted.length <= MOST) return sorted
  const others = sorted.slice(MOST - 1)
  return [...sorted.slice(0, MOST - 1), { name: `${others.length} more`, tokens: sum(others) }]
}
const perServer = (all: ReadonlyArray<{ readonly serverName: string; readonly tokens: number }>) =>
  [...Map.groupBy(all, ({ serverName }) => serverName)].map(([name, own]) => ({ name, tokens: sum(own) }))

const insideOf = (id: string | undefined, tokens: number, usage: Usage): ReadonlyArray<Named> => {
  switch (id) {
    case 'mcp_tools':
      return perServer(usage.mcpTools.filter(({ isLoaded }) => isLoaded !== false))
    case 'mcp_instructions':
      return perServer(usage.mcpInstructions ?? [])
    case 'memory_files':
      return usage.memoryFiles.map((file) => ({ name: file.path, tokens: file.tokens }))
    case 'skills':
      return usage.skills?.skillFrontmatter ?? []
    case 'messages': {
      if (!usage.messageBreakdown) return []
      const { assistantMessageTokens, toolCallsByType, userMessageTokens } = usage.messageBreakdown
      const known = [
        { name: 'Your messages', tokens: userMessageTokens },
        { name: 'Its replies', tokens: assistantMessageTokens },
        ...toolCallsByType.map(({ callTokens, name, resultTokens }) => ({ name, tokens: callTokens + resultTokens })),
      ]
      // Such as reminders and lists of what it can use.
      return [...known, { name: 'Added by Claude Code', tokens: tokens - sum(known) }]
    }
    default:
      return []
  }
}

/** What takes the space in the window, the largest first. */
export const partsOf = (usage: Usage): ReadonlyArray<ContextPart> =>
  usage.categories
    .filter(({ kind, tokens }) => kind === 'used' && tokens > 0)
    .map(({ id, name, tokens }) => ({
      name: NAMES[id ?? ''] ?? name,
      tokens,
      inside: largest(insideOf(id, tokens, usage)),
    }))
    .sort(bySize)
