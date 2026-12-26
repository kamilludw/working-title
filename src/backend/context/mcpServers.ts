import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect, Option, Semaphore } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { McpServerInfo } from '../../shared/rpc/context.ts'
import type { Env } from '../LoginEnv.ts'
import { decodeServer } from '../SharedContext.ts'
import { agentsDir, replaceFile } from './sharedDocs.ts'

type Json = Readonly<Record<string, unknown>>
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)

/** Splits a command line the way a shell does, without doing anything else a shell does. */
export const words = (line: string) =>
  [...line.matchAll(/(?:"((?:\\.|[^"\\])*)"|'([^']*)'|\\(.)|([^\s"'\\]+))(\s*)/g)].reduce<{
    readonly done: ReadonlyArray<string>
    readonly open: string | null
  }>(
    ({ done, open }, [, double, single, escaped, plain, space]) => {
      const word = (open ?? '') + (double?.replace(/\\(.)/g, '$1') ?? single ?? escaped ?? plain ?? '')
      return space ? { done: [...done, word], open: null } : { done, open: word }
    },
    { done: [], open: null },
  )

const quote = (word: string) => (/^[\w@%+=:,./${}-]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`)

const describe = (name: string, server: unknown, env: Env): McpServerInfo => {
  const { args, command, env: given, headers, url } = isObject(server) ? server : {}
  const line = [command, ...(Array.isArray(args) ? args : [])].filter((word) => typeof word === 'string')
  const values = [given, headers].flatMap((all) => (isObject(all) ? Object.values(all) : []))
  const needs = values.flatMap((value) => [...String(value).matchAll(/\$\{(\w+)/g)].map(([, name]) => name ?? ''))
  return {
    name,
    runs: typeof url === 'string' ? url : line.map(quote).join(' '),
    isValid: Option.isSome(decodeServer(server)),
    needs: [...new Set(needs)].map((name) => ({ name, isSet: Boolean(env[name]) })),
  }
}

const file = () => join(agentsDir(), 'mcp.json')
const invalid = new Rejected({ message: '~/.agents/mcp.json is not valid. Fix it, then try again.' })

/** With everything that others put in the file, so that changing one server keeps the rest. */
const load = Effect.tryPromise({
  try: async () => {
    const text = await readFile(file(), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '{}'
      throw error
    })
    const all: unknown = JSON.parse(text)
    if (!isObject(all) || !isObject(all.mcpServers ?? {})) throw new Error()
    return { all, servers: (all.mcpServers ?? {}) as Json }
  },
  // The error may quote the file, which can hold secrets.
  catch: () => invalid,
})
const changing = Semaphore.makeUnsafe(1)
const change = (edit: (servers: Json) => Effect.Effect<Json, Rejected>) =>
  Effect.gen(function* () {
    const { all, servers } = yield* load
    const mcpServers = yield* edit(servers)
    yield* Effect.tryPromise({
      try: () => replaceFile(file(), `${JSON.stringify({ ...all, mcpServers }, null, 2)}\n`),
      catch: (error) =>
        error instanceof Rejected ? error : new Rejected({ message: 'Could not write ~/.agents/mcp.json.' }),
    })
  }).pipe(changing.withPermit)

/** Why what somebody pasted can't start a server. It would be saved, with any secret in it, and fail in every chat. */
const whyNoCommand = (line: string) => {
  if (/^(\{|"[^"]*"\s*:)/.test(line)) return 'Give only the command and its arguments, without the JSON around it.'
  if (/^(claude|codex)\s+mcp\s+add/.test(line)) return 'Give only the command or address at the end of that line.'
  const variable = /^([A-Za-z_]\w*)=/.exec(line)?.[1]
  return variable ? `Put ${variable} under Variables, and set its value in your shell.` : null
}

export const listMcpServers = (env: Env) =>
  Effect.map(load, ({ servers }) => Object.entries(servers).map(([name, server]) => describe(name, server, env)))

export const addMcpServer = ({
  name,
  needs,
  runs,
}: {
  readonly name: string
  readonly runs: string
  readonly needs: ReadonlyArray<string>
}) =>
  change((servers) => {
    if (!/^[\w-]+$/.test(name))
      return new Rejected({ message: 'A name can have letters, digits, dashes and underscores.' })
    if (name in servers) return new Rejected({ message: `There is a server called ${name} already.` })
    const wrong = needs.find((need) => !/^[A-Za-z_]\w*$/.test(need))
    if (wrong !== undefined)
      return new Rejected({
        message: `“${wrong}” is not the name of a variable. Give the name, not the secret itself.`,
      })
    if (/^https?:\/\/\S+$/.test(runs.trim())) {
      const [token, ...others] = needs
      if (others.length > 0) return new Rejected({ message: 'An address takes one variable, sent as a bearer token.' })
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the agent fills it in.
      const headers = token && { headers: { Authorization: 'Bearer ${NAME}'.replace('NAME', token) } }
      return Effect.succeed({ ...servers, [name]: { url: runs.trim(), ...headers } })
    }
    const why = whyNoCommand(runs.trim())
    if (why !== null) return new Rejected({ message: why })
    const { done, open } = words(runs.trim())
    const [command, ...args] = open === null ? done : [...done, open]
    if (!command) return new Rejected({ message: 'Give a command or an address.' })
    const env = needs.length > 0 && { env: Object.fromEntries(needs.map((need) => [need, `\${${need}}`])) }
    return Effect.succeed({ ...servers, [name]: { command, args, ...env } })
  })

export const removeMcpServer = (name: string) =>
  change((servers) => Effect.succeed(Object.fromEntries(Object.entries(servers).filter(([other]) => other !== name))))
