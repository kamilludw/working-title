import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Hook } from './access.ts'

export interface Tool {
  readonly name: string
  readonly description: string
  /** JSON Schema. */
  readonly inputSchema: object
  readonly annotations: {
    readonly readOnlyHint: boolean
    readonly destructiveHint: boolean
    readonly openWorldHint: boolean
  }
}
export interface ToolResult {
  readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>
  readonly isError: boolean
}
/** Whoever has a token. */
export interface Client {
  readonly tools: ReadonlyArray<Tool>
  /** Never rejects. `stopped` is aborted when nobody waits for the answer any more. */
  readonly call: (name: string, input: unknown, stopped: AbortSignal) => Promise<ToolResult>
}

type Id = string | number
interface Admitted extends Client {
  readonly running: Map<Id, AbortController>
  hook: Hook
}
interface Message {
  readonly id?: Id
  readonly method: string
  readonly params: Readonly<Record<string, unknown>>
}

const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const MAX_BODY = 1024 * 1024
/** Clients give up on an answer that shows no sign of life. The user may take long to agree. */
const SIGN_OF_LIFE = 15_000

/** Where an agent asks before each command. */
const HOOK = '/hook'

const hash = (text: string) => createHash('sha256').update(text).digest()

const messageIn = (body: string): Message | null => {
  try {
    const { id, method, params } = JSON.parse(body)
    if (typeof method !== 'string') return null
    return {
      method,
      ...((typeof id === 'string' || typeof id === 'number') && { id }),
      params: typeof params === 'object' && params !== null ? params : {},
    }
  } catch {
    return null
  }
}

/** Null when it is too long. */
const bodyOf = async (request: IncomingMessage) => {
  const chunks: Array<Buffer> = []
  let size = 0
  for await (const chunk of request) {
    size += chunk.length
    if (size > MAX_BODY) return null
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString()
}

/**
 * The app's own MCP server: streamable HTTP without sessions, as little of the protocol as Claude and Codex need. Any
 * program and web page can reach the port, so every request has to show the token of a running agent. Browsers always
 * send an `Origin` with a POST, and a page that points its own domain at this computer has the wrong `Host`.
 */
export const startMcpServer = async () => {
  /** By the hash of the token. */
  const clients = new Map<string, Admitted>()

  const clientOf = ({ headers }: IncomingMessage) => {
    const given = hash(/^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1] ?? '')
    let found: ReturnType<typeof clients.get>
    // All of them, so that the time says nothing.
    for (const [known, client] of clients) if (timingSafeEqual(Buffer.from(known, 'hex'), given)) found = client
    return found
  }

  const answer = async (request: IncomingMessage, response: ServerResponse) => {
    const refuse = (status: number) => response.writeHead(status).end()
    const { address, port } = server.address() as AddressInfo
    if (request.headers.host !== `${address}:${port}` || request.headers.origin !== undefined) return refuse(403)
    const client = clientOf(request)
    if (!client) return refuse(401)
    // There is nothing to listen to, and no session to end.
    if (request.method !== 'POST') return refuse(405)
    if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) return refuse(415)
    const body = await bodyOf(request)
    if (body === null) return refuse(413)
    if (request.url === HOOK) {
      const said = await client.hook(JSON.parse(body))
      return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(said))
    }
    const message = messageIn(body)
    if (!message) return refuse(400)

    const { id, method, params } = message
    if (id === undefined) {
      if (method === 'notifications/cancelled') client.running.get(params.requestId as Id)?.abort()
      return refuse(202)
    }
    const reply = (outcome: { readonly result: unknown } | { readonly error: object }) =>
      JSON.stringify({ jsonrpc: '2.0', id, ...outcome })
    const send = (outcome: Parameters<typeof reply>[0]) =>
      response.writeHead(200, { 'content-type': 'application/json' }).end(reply(outcome))

    switch (method) {
      case 'initialize': {
        const wanted = String(params.protocolVersion)
        return send({
          result: {
            protocolVersion: VERSIONS.includes(wanted) ? wanted : VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'Hearthside', version: '1' },
          },
        })
      }
      case 'ping':
        return send({ result: {} })
      case 'tools/list':
        return send({ result: { tools: client.tools } })
      case 'tools/call':
        break
      default:
        return send({ error: { code: -32601, message: `Unknown method ${method}` } })
    }

    const name = String(params.name)
    // Its model can still know of one from a session that had it.
    if (!client.tools.some((tool) => tool.name === name))
      return send({ result: { content: [{ type: 'text', text: `There is no ${name}.` }], isError: true } })

    // As events, so that the client gets the headers at once and signs of life while it waits.
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    response.flushHeaders()
    const { progressToken } = (params._meta ?? {}) as { readonly progressToken?: unknown }
    let progress = 0
    const alive = setInterval(() => {
      const told = { jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken, progress: ++progress } }
      response.write(progressToken === undefined ? ': waiting\n\n' : `data: ${JSON.stringify(told)}\n\n`)
    }, SIGN_OF_LIFE)
    const stop = new AbortController()
    client.running.set(id, stop)
    response.once('close', () => stop.abort())
    const result = await client.call(name, params.arguments ?? {}, stop.signal)
    clearInterval(alive)
    client.running.delete(id)
    if (!response.destroyed) response.end(`event: message\ndata: ${reply({ result })}\n\n`)
  }

  const server = createServer((request, response) => {
    answer(request, response).catch(() => response.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { address, port } = server.address() as AddressInfo
  return {
    url: `http://${address}:${port}/mcp`,
    hookUrl: `http://${address}:${port}${HOOK}`,
    /** Returns the client's token, what decides on its commands, and what makes the token worthless. */
    admit: (client: Client) => {
      const token = randomBytes(32).toString('base64url')
      const key = hash(token).toString('hex')
      const running = new Map<Id, AbortController>()
      const admitted: Admitted = { ...client, running, hook: async () => ({}) }
      clients.set(key, admitted)
      return {
        token,
        answerWith: (hook: Hook) => {
          admitted.hook = hook
        },
        dismiss: () => {
          clients.delete(key)
          for (const call of running.values()) call.abort()
        },
      }
    },
    stop: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
