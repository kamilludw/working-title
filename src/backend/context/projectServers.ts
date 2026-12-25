import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { Option, Schema } from 'effect'
import { foldersUpwards } from '../claude/skills.ts'
import { McpServer } from '../SharedContext.ts'
import { gitDirOf, notThere, sharedGitDir } from '../worktrees/head.ts'

const ServerFile = Schema.fromJsonString(
  Schema.Struct({ mcpServers: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)) }),
)
const Denied = Schema.Union([
  Schema.Struct({ serverName: Schema.String }),
  Schema.Struct({ serverCommand: Schema.Array(Schema.String) }),
  Schema.Struct({ serverUrl: Schema.String }),
])
type Denied = typeof Denied.Type
const Refusals = Schema.fromJsonString(
  Schema.Struct({
    disabledMcpjsonServers: Schema.optionalKey(Schema.Array(Schema.String)),
    deniedMcpServers: Schema.optionalKey(Schema.Unknown),
  }),
)
const decodeFile = Schema.decodeUnknownOption(ServerFile)
const decodeRefusals = Schema.decodeUnknownOption(Refusals)
const decodeDenied = Schema.decodeUnknownOption(Denied)
const decodeServer = Schema.decodeUnknownOption(McpServer)

/** A worktree lacks what git ignores, so Claude also takes the user's own settings from the root of the main checkout. */
const ownInMain = async (top: string) => {
  const shared = await gitDirOf(top)
    .then(sharedGitDir)
    .catch(() => null)
  return shared === null ? [] : [join(dirname(shared), '.claude/settings.local.json')]
}

/** Those that the user, or the project, told Claude not to start. In a terminal it asks about each one. */
const refusedIn = async (folders: ReadonlyArray<string>, claudeHome: string) => {
  const files = [
    join(claudeHome, 'settings.json'),
    ...folders.flatMap((dir) => ['settings.json', 'settings.local.json'].map((name) => join(dir, '.claude', name))),
    ...(await ownInMain(folders.at(-1) ?? '')),
  ]
  const lists = await Promise.all(
    files.map(async (file) => {
      const settings = decodeRefusals(await readFile(file, 'utf8').catch(() => ''))
      if (Option.isNone(settings)) return []
      const { deniedMcpServers: denied, disabledMcpjsonServers: disabled = [] } = settings.value
      // As in Claude, a wrong entry doesn't undo the others.
      const entries = Array.isArray(denied) ? denied.flatMap((entry) => Option.toArray(decodeDenied(entry))) : []
      return [...disabled.map((serverName) => ({ serverName })), ...entries]
    }),
  )
  return lists.flat()
}

/** What Claude compares of an address: not the query, a slash at the end or the capitals of the host. */
const plainUrl = (url: string) =>
  url
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/^\w+:\/\/[^/]*/, (origin) => origin.toLowerCase())

const isDenied = (name: string, server: McpServer | null, denied: Denied) => {
  if ('serverName' in denied) return denied.serverName === name
  if (server === null) return false
  if ('serverCommand' in denied)
    return (
      'command' in server &&
      JSON.stringify([server.command, ...(server.args ?? [])]) === JSON.stringify(denied.serverCommand)
    )
  if (!('url' in server)) return false
  const parts = plainUrl(denied.serverUrl).split('*').map(RegExp.escape)
  const pattern = new RegExp(`^${parts.join('.*')}$`)
  const url = plainUrl(server.url)
  return pattern.test(url) || pattern.test(`${url}/`)
}

/**
 * The servers in a project's `.mcp.json`, as Claude finds them: also in the folders above, up to the root of the repo,
 * where the nearest wins. They start programs, so never ask for a stranger's code. What is wrong with one costs only
 * that one, and is told without quoting it, as it can hold secrets.
 */
export const projectServers = async (cwd: string, claudeHome = join(homedir(), '.claude')) => {
  const folders = foldersUpwards(cwd)
  const refused = await refusedIn(folders, claudeHome)
  const servers: Record<string, McpServer> = {}
  const notices: Array<string> = []
  const seen = new Set<string>()
  for (const folder of folders) {
    const path = join(folder, '.mcp.json')
    const text = await readFile(path, 'utf8')
      .catch(notThere)
      .catch(() => '')
    if (text === null) continue
    const file = decodeFile(text)
    if (Option.isNone(file)) {
      notices.push(`MCP servers in ${path} skipped: the file is not valid.`)
      continue
    }
    for (const [name, entry] of Object.entries(file.value.mcpServers ?? {})) {
      if (seen.has(name)) continue
      seen.add(name)
      const server = decodeServer(entry)
      if (refused.some((denied) => isDenied(name, Option.getOrNull(server), denied))) continue
      if (/^[\w-]+$/.test(name) && Option.isSome(server)) servers[name] = server.value
      else
        notices.push(`MCP server "${name}" from the project’s .mcp.json skipped: its name or its entry is not valid.`)
    }
  }
  return { servers, notices }
}
