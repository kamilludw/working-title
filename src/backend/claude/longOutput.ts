import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk/core'
import { Effect, Option, Schema } from 'effect'
import { CUT } from './translate.ts'

const Saved = Schema.Struct({
  tool_use_result: Schema.Struct({
    persistedOutputPath: Schema.String,
    /** In bytes, of all the output. Claude doesn't save all of it when it is very large. */
    persistedOutputSize: Schema.optionalKey(Schema.Number),
  }),
})
const saved = Schema.decodeUnknownOption(Saved)

/** In bytes. With the mark below it stays under what a transcript keeps. */
const MOST = 99_000

const readEnd = async (path: string, size: number) => {
  // Without waiting, should it be a pipe.
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile()) return null
    const from = Math.max(0, stat.size - MOST)
    const { buffer, bytesRead } = await file.read(Buffer.alloc(stat.size - from), 0, stat.size - from, from)
    const text = buffer.toString('utf8', 0, bytesRead)
    const cut = stat.size < size ? `\n${CUT}` : ''
    if (from === 0) return text + cut
    const line = text.indexOf('\n') + 1
    // The cut can be in the middle of a character. What is only one line stays, from its first whole character.
    return `[…]\n${line > 0 && line < text.length ? text.slice(line) : text.replace(/^\uFFFD+/, '')}${cut}`
  } finally {
    await file.close()
  }
}

/** The end of a command's output that was too long for Claude, which only passes on the start. Null if it can't be read. */
export const endOfOutput = (message: SDKMessage): Effect.Effect<string | null> =>
  Option.match(saved(message), {
    onNone: () => Effect.succeed(null),
    onSome: ({ tool_use_result: { persistedOutputPath: path, persistedOutputSize: size = 0 } }) =>
      Effect.tryPromise(() => readEnd(path, size)).pipe(
        // What Claude says next waits for this.
        Effect.timeout('2 seconds'),
        Effect.orElseSucceed(() => null),
      ),
  })
