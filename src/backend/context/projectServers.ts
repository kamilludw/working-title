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
const Refusals = Schema.fromJsonString(
  Schema.Struct({ disabledMcpjsonServers: Schema.optionalKey(Schema.Array(Schema.String)) }),
)
const decodeFile = Schema.decodeUnknownOption(ServerFile)
const decodeRefusals = Schema.decodeUnknownOption(Refusals)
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
      return Option.isSome(settings) ? (settings.value.disabledMcpjsonServers ?? []) : []
    }),
  )
  return new Set(lists.flat())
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
  const seen = new Set(refused)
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
      if (/^[\w-]+$/.test(name) && Option.isSome(server)) servers[name] = server.value
      else
        notices.push(`MCP server "${name}" from the project’s .mcp.json skipped: its name or its entry is not valid.`)
    }
  }
  return { servers, notices }
}
