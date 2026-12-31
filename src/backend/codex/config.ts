import { randomUUID } from 'node:crypto'
import type { Grant, Permission } from '../../shared/domain.ts'
import { APP_INTRO, APP_SERVER, type AppAccess, EARLIER_INTRO } from '../appTools/access.ts'
import type { AloneConfig } from '../Driver.ts'
import { isBasic } from '../LoginEnv.ts'
import { REPLIES_INTRO } from '../replies.ts'
import { type McpServer, type SharedContext, withMemory } from '../SharedContext.ts'
import { type Runtime, runtimeConfig } from './localModels.ts'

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
 * The same for the servers of a project. They get none of the user's variables, as with Claude, whose environment has
 * none, and every tool asks: by itself Codex believes a server that calls its tools harmless.
 */
export const translateProjectServers = (servers: SharedContext['mcpServers']) => {
  const config: Record<string, unknown> = {}
  const notices: Array<string> = []
  for (const [name, server] of Object.entries(servers)) {
    const result = translateServer(server)
    const skipped = (why: string) => notices.push(`MCP server "${name}" from the project’s .mcp.json skipped: ${why}.`)
    if (typeof result === 'string') skipped(result)
    else if (!result.needs.every(isBasic))
      skipped('it wants a variable of yours. To give it that, add the server under Settings → Shared context')
    else config[name] = { ...result.config, default_tools_approval_mode: 'prompt' }
  }
  return { config, notices }
}

/** The variable that Codex finds the token of the app's own server in. */
export const APP_TOKEN = 'HEARTHSIDE_TOKEN'
/** Adds that server to the user's. */
export const withAppTools = <Servers extends Translated>(servers: Servers, tools: AppAccess | null) => ({
  ...servers,
  ...(tools && {
    config: {
      ...servers.config,
      // In seconds: the user may take long to answer.
      [APP_SERVER]: { url: tools.url, bearer_token_env_var: APP_TOKEN, tool_timeout_sec: 86_400 },
    },
    needs: [...servers.needs, APP_TOKEN],
  }),
  env: tools ? { [APP_TOKEN]: tools.token } : {},
})

/**
 * Codex needs the MCP secrets in its environment, but the commands it runs don't. This replaces any `exclude` list in
 * the user's own Codex config.
 */
const hideFromShell = (needs: ReadonlyArray<string>) => {
  const exclude = needs.filter((name) => !isBasic(name))
  return exclude.length === 0 ? {} : { shell_environment_policy: { exclude } }
}

const PERMISSIONS = {
  ask: { sandbox: 'read-only', approvalPolicy: 'on-request' },
  edit: { sandbox: 'workspace-write', approvalPolicy: 'on-request' },
  full: { sandbox: 'danger-full-access', approvalPolicy: 'never' },
} as const

/**
 * Codex's own `read-only`, except for the shared memory. It takes this instead of a sandbox mode. The name can't be
 * guessed, because Codex merges a profile of the same name from the project's own config into it.
 */
const memoryOnly = (memoryDir: string) => {
  const name = `memory-only-${randomUUID()}`
  return {
    default_permissions: name,
    permissions: { [name]: { extends: ':read-only', filesystem: { [memoryDir]: 'write' } } },
  }
}

/** The other modes let it write there already. */
export const canWriteOnlyMemory = (permission: Permission, grants: ReadonlyArray<Grant>) =>
  permission === 'ask' && grants.includes('memory')

/**
 * What Codex has to be told when a session starts. Its model sometimes gives up on a folder that is read-only, instead of
 * asking. With `memoryOnly` it always did, as Codex then says that the project can be changed too. Not in the
 * instructions: those only reach new conversations.
 */
export const introFor = (
  memoryDir: string,
  permission: Permission,
  grants: ReadonlyArray<Grant>,
  tools: AppAccess | null,
) => [
  `<app>\n${[tools && APP_INTRO, tools?.looksBack && EARLIER_INTRO, REPLIES_INTRO].filter(Boolean).join('\n\n')}\n</app>`,
  ...(permission === 'ask'
    ? [
        `<permissions>\n${canWriteOnlyMemory(permission, grants) ? `Only the shared memory in ${memoryDir} can be changed without approval. ` : ''}The current folder is read-only: to change anything in it, request approval, as with any other folder. Commands have no network: when you need it, request approval too.\n</permissions>`,
      ]
    : []),
]

/** What a session has to know about its own parameters. */
export interface ThreadParams {
  readonly cwd: string
  readonly ephemeral?: boolean
  readonly config: { readonly mcp_servers: Readonly<Record<string, unknown>>; readonly [key: string]: unknown }
}
export const threadParams = (
  cwd: string,
  context: SharedContext,
  mcp: Translated,
  permission: Permission,
  grants: ReadonlyArray<Grant>,
  runtime: Runtime | null = null,
  leavesOut = false,
) => {
  const { approvalPolicy, sandbox } = PERMISSIONS[permission]
  const profile = canWriteOnlyMemory(permission, grants) ? memoryOnly(context.memoryDir) : null
  return {
    approvalPolicy,
    ...(profile === null && { sandbox }),
    cwd,
    ...(runtime && { model: runtime.models[0]?.id }),
    // A project's own config could otherwise hand approvals to a model.
    approvalsReviewer: 'user',
    developerInstructions: withMemory(context),
    config: {
      project_doc_fallback_filenames: ['CLAUDE.md'],
      mcp_servers: mcp.config,
      ...hideFromShell(mcp.needs),
      // Codex 0.176+ hides skill descriptions, which stops it picking skills by itself.
      features: { omit_skill_descriptions: false },
      ...profile,
      // All folders share this from the root down. With Codex's own 32 KiB the nearest one, which counts most, would be
      // the first to be left out. A local model may have too little room for more.
      ...(runtime ? runtimeConfig(runtime) : { project_doc_max_bytes: 1_000_000 }),
      sandbox_workspace_write: { writable_roots: [context.memoryDir] },
      // The user trusted the folder when adding it, but not what somebody else brought since. Saying so here keeps Codex from writing
      // it to config.toml.
      projects: { [cwd]: { trust_level: leavesOut ? 'untrusted' : 'trusted' } },
    },
  }
}

/** Of a thread that only writes. `ownServers` are the MCP servers in the user's own Codex config. */
export const draftParams = (
  cwd: string,
  instructions: string,
  ownServers: ReadonlyArray<string>,
  runtime: Runtime | null,
) => ({
  approvalPolicy: 'never',
  sandbox: 'read-only',
  cwd,
  ephemeral: true,
  // In the place of Codex's own, which are for work in a project and longer than most of what is asked here.
  baseInstructions: instructions,
  config: {
    mcp_servers: Object.fromEntries(ownServers.map((name) => [name, { enabled: false }])),
    features: { shell_tool: false, unified_exec: false },
    skills: { include_instructions: false },
    include_permissions_instructions: false,
    web_search: 'disabled',
    ...(runtime && runtimeConfig(runtime)),
    projects: { [cwd]: { trust_level: 'trusted' } },
  },
})

/** For `startAlone`. `ownServers` as above. The user's own config could open the network to the sandbox. */
export const aloneParams = (
  { cwd, env, scratch }: Pick<AloneConfig, 'cwd' | 'env' | 'scratch'>,
  instructions: string,
  ownServers: ReadonlyArray<string>,
) => ({
  approvalPolicy: 'never',
  sandbox: 'workspace-write',
  cwd,
  ephemeral: true,
  developerInstructions: instructions,
  config: {
    project_doc_fallback_filenames: ['CLAUDE.md'],
    project_doc_max_bytes: 1_000_000,
    mcp_servers: Object.fromEntries(ownServers.map((name) => [name, { enabled: false }])),
    // The last two bring servers too: the user's connectors and those of plugins.
    features: { multi_agent: false, apps: false, plugins: false },
    skills: { include_instructions: false },
    web_search: 'disabled',
    // Without the last two it could write in all of `/tmp`.
    sandbox_workspace_write: {
      writable_roots: [scratch],
      network_access: false,
      exclude_slash_tmp: true,
      exclude_tmpdir_env_var: true,
    },
    // zsh keeps the text after `<<` by its own variable.
    shell_environment_policy: { set: { ...env, TMPDIR: scratch, TMPPREFIX: `${scratch}/zsh` } },
    // So that nothing of the project's own config starts.
    projects: { [cwd]: { trust_level: 'untrusted' } },
  },
})
