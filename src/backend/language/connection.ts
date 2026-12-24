import type { Readable, Writable } from 'node:stream'

type Id = number | string
interface Message {
  readonly id?: Id
  readonly method?: string
  readonly params?: unknown
  readonly result?: unknown
  readonly error?: { readonly message?: string }
}

/** Where the first message in `buffer` starts and ends, which may be further than has come yet. */
const frameIn = (buffer: Buffer) => {
  const header = buffer.indexOf('\r\n\r\n')
  if (header < 0) return null
  const length = Number(/^content-length: *(\d+)/im.exec(buffer.toString('latin1', 0, header))?.[1])
  if (Number.isNaN(length))
    throw new Error('It doesn’t answer as a language server should. Update it, then restart it.')
  return { start: header + 4, end: header + 4 + length }
}

export interface Request {
  readonly answer: Promise<unknown>
  /** The answer is no longer needed. It then fails with this. */
  readonly cancel: (why: string) => void
}
export interface Connection {
  readonly request: (method: string, params: unknown) => Request
  readonly notify: (method: string, params: unknown) => void
  /** Every open request fails with this, and later ones too. */
  readonly end: (why: string) => void
}

/** JSON-RPC as language servers speak it. */
export const connect = (
  output: Readable,
  input: Writable,
  handle: {
    readonly notification: (method: string, params: unknown) => void
    /** Undefined for what isn't supported. */
    readonly request: (method: string, params: unknown) => unknown
    /** The other side said something that makes no sense. */
    readonly broken: (why: string) => void
  },
): Connection => {
  const waiting = new Map<Id, { readonly resolve: (result: unknown) => void; readonly reject: (why: Error) => void }>()
  let nextId = 1
  let ended: string | null = null

  const send = (message: object) => {
    if (ended !== null) return
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }))
    input.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body]))
  }
  const receive = ({ error, id, method, params, result }: Message) => {
    if (method === undefined) {
      const request = id === undefined ? undefined : waiting.get(id)
      if (!request || id === undefined) return
      waiting.delete(id)
      if (error) request.reject(new Error(error.message ?? 'The language server failed.'))
      else request.resolve(result)
      return
    }
    if (id === undefined) return handle.notification(method, params)
    const answer = handle.request(method, params)
    send(
      answer === undefined
        ? { id, error: { code: -32601, message: `${method} is not supported` } }
        : { id, result: answer },
    )
  }

  /** What came of a message that isn't whole yet. Only joined when it could be: a long one comes in many pieces. */
  let pieces: Array<Buffer> = []
  let size = 0
  let needed = 0
  output.on('data', (piece: Buffer) => {
    if (ended !== null) return
    pieces.push(piece)
    size += piece.length
    if (size < needed) return
    let buffer = Buffer.concat(pieces)
    try {
      let frame = frameIn(buffer)
      while (frame !== null && frame.end <= buffer.length) {
        const message = JSON.parse(buffer.toString('utf8', frame.start, frame.end)) as Message
        buffer = buffer.subarray(frame.end)
        receive(message)
        frame = frameIn(buffer)
      }
      needed = frame?.end ?? 0
    } catch (error) {
      return handle.broken((error as Error).message)
    }
    pieces = [buffer]
    size = buffer.length
  })
  // It may have ended, which its process tells.
  input.on('error', () => {})

  return {
    request: (method, params) => {
      const id = nextId++
      const answer = new Promise<unknown>((resolve, reject) => {
        if (ended !== null) return reject(new Error(ended))
        waiting.set(id, { resolve, reject })
        send({ id, method, params })
      })
      return {
        answer,
        cancel: (why) => {
          const request = waiting.get(id)
          if (!request) return
          waiting.delete(id)
          send({ method: '$/cancelRequest', params: { id } })
          request.reject(new Error(why))
        },
      }
    },
    notify: (method, params) => send({ method, params }),
    end: (why) => {
      if (ended !== null) return
      ended = why
      for (const { reject } of waiting.values()) reject(new Error(why))
      waiting.clear()
    },
  }
}
