import { isBasic } from '../LoginEnv.ts'
import { type McpServer, type SharedContext, withMemory } from '../SharedContext.ts'

const REFERENCE = /^\$\{(\w+)\}$/
const BEARER = /^Bearer \$\{(\w+)\}$/

interface Translated {
  readonly config: Readonly<Record<string, unknown>>
  /** Names of variables Codex must find in its own environment. */
  readonly needs: ReadonlyArray<string>
}

/**
 * Translates one `mcp.json` entry. `${NAME}` stays a reference: Codex reads the value from its environment, so secrets
 * never enter the thread config. Returns a reason when Codex has no equivalent.
 */
export const translateServer = (server: McpServer): Translated | string => {
  const needs: Array<string> = []
  const plain = 'command' in server ? [server.command, ...(server.args ?? [])] : [server.url]
  if (plain.some((value) => value.includes('${'))) return '${NAME} only works in env and headers'
  if ('command' in server) {
    const env: Record<string, string> = {}
    for (const [name, value] of Object.entries(server.env ?? {})) {
      const reference = REFERENCE.exec(value)?.[1]
      if (reference === name) needs.push(name)
      else if (value.includes('${')) return `env ${name} must be a plain value or \${${name}}`
      else env[name] = value
    }
    return { needs, config: { command: server.command, args: server.args ?? [], env, env_vars: [...needs] } }
  }
  const http_headers: Record<string, string> = {}
  const env_http_headers: Record<string, string> = {}
  let bearer: string | undefined
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    const token = name.toLowerCase() === 'authorization' ? BEARER.exec(value)?.[1] : undefined
    const reference = REFERENCE.exec(value)?.[1]
    if (token) bearer = token
    else if (reference) env_http_headers[name] = reference
    else if (value.includes('${')) return `header ${name} must be a plain value, \${NAME} or Bearer \${NAME}`
    else http_headers[name] = value
    const needed = token ?? reference
    if (needed) needs.push(needed)
  }
  return {
    needs,
    config: { url: server.url, http_headers, env_http_headers, ...(bearer && { bearer_token_env_var: bearer }) },
  }
}

export const translateServers = (servers: SharedContext['mcpServers'], env: Readonly<Record<string, string>>) => {
  const config: Record<string, unknown> = {}
  const needs: Array<string> = []
  const notices: Array<string> = []
  for (const [name, server] of Object.entries(servers)) {
    const result = translateServer(server)
    const missing = typeof result === 'string' ? [] : result.needs.filter((variable) => !env[variable])
    if (typeof result === 'string') notices.push(`MCP server "${name}" skipped: ${result}.`)
    else if (missing.length > 0)
      notices.push(`MCP server "${name}" skipped: ${missing.join(', ')} not set in your shell.`)
    else {
      config[name] = result.config
      needs.push(...result.needs)
    }
  }
  return { config, needs, notices }
}

/**
 * Codex needs the MCP secrets in its environment, but the commands it runs don't. This replaces any `exclude` list in
 * the user's own Codex config.
 */
const hideFromShell = (needs: ReadonlyArray<string>) => {
  const exclude = needs.filter((name) => !isBasic(name))
  return exclude.length === 0 ? {} : { shell_environment_policy: { exclude } }
}

export type ThreadParams = ReturnType<typeof threadParams>
export const threadParams = (cwd: string, context: SharedContext, mcp: Translated) => ({
  cwd,
  sandbox: 'workspace-write',
  approvalPolicy: 'on-request',
  // A project's own config could otherwise hand approvals to a model.
  approvalsReviewer: 'user',
  developerInstructions: withMemory(context),
  config: {
    project_doc_fallback_filenames: ['CLAUDE.md'],
    mcp_servers: mcp.config,
    ...hideFromShell(mcp.needs),
    // Codex 0.176+ hides skill descriptions, which stops it picking skills by itself.
    features: { omit_skill_descriptions: false },
    sandbox_workspace_write: { writable_roots: [context.memoryDir] },
    // The user trusted the folder when adding it. Saying so here keeps Codex from writing it to config.toml.
    projects: { [cwd]: { trust_level: 'trusted' } },
  },
})
