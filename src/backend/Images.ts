import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context, Effect, Layer } from 'effect'
import { ImageId, type ThreadId } from '../shared/domain.ts'
import { IMAGE_TYPES, type ImageExtension, type ImageType, MAX_KEPT } from '../shared/images.ts'
import { Rejected } from '../shared/rejected.ts'

/** What a file really is, whatever anybody says about it. */
const extensionOf = (bytes: Buffer): ImageExtension | null => {
  const text = bytes.toString('latin1', 0, 12)
  if (text.startsWith('\x89PNG\r\n\x1a\n')) return 'png'
  if (text.startsWith('\xff\xd8\xff')) return 'jpg'
  if (/^GIF8[79]a/.test(text)) return 'gif'
  if (/^RIFF.{4}WEBP/s.test(text)) return 'webp'
  return null
}

export const imageTypeOf = (path: string): ImageType =>
  IMAGE_TYPES[path.slice(path.lastIndexOf('.') + 1) as ImageExtension]

/** The images in the user's messages, sent or not, and those that tools returned. Each thread has a folder of its own, which goes when it goes. */
export class Images extends Context.Service<
  Images,
  {
    readonly add: (thread: ThreadId, base64: string) => Effect.Effect<ImageId, Rejected>
    /** As a `data:` URL. */
    readonly read: (thread: ThreadId, id: ImageId) => Effect.Effect<string, Rejected>
    readonly pathOf: (thread: ThreadId, id: ImageId) => string
    readonly remove: (thread: ThreadId, id: ImageId) => Effect.Effect<void>
    /** For a fork: its messages show the same images. */
    readonly copyAll: (from: ThreadId, to: ThreadId) => Effect.Effect<void>
    readonly deleteAll: (thread: ThreadId) => Effect.Effect<void>
  }
>()('hearthside/backend/Images') {
  static readonly layer = (folder: string) =>
    Layer.succeed(Images, {
      add: Effect.fn('Images.add')(function* (thread, base64) {
        const bytes = Buffer.from(base64, 'base64')
        const extension = extensionOf(bytes)
        if (extension === null) return yield* new Rejected({ message: 'This is not a PNG, JPEG, GIF or WebP image.' })
        if (bytes.length > MAX_KEPT) return yield* new Rejected({ message: 'This image is too large.' })
        const id = ImageId.make(`${randomUUID()}.${extension}`)
        yield* Effect.tryPromise({
          try: async () => {
            await mkdir(join(folder, thread), { recursive: true, mode: 0o700 })
            await writeFile(join(folder, thread, id), bytes, { mode: 0o600 })
          },
          catch: (error) => new Rejected({ message: `The image could not be saved: ${String(error)}` }),
        })
        return id
      }),
      read: Effect.fn('Images.read')(function* (thread, id) {
        const bytes = yield* Effect.tryPromise({
          try: () => readFile(join(folder, thread, id)),
          catch: () => new Rejected({ message: 'This image is no longer there.' }),
        })
        return `data:${imageTypeOf(id)};base64,${bytes.toString('base64')}`
      }),
      pathOf: (thread, id) => join(folder, thread, id),
      remove: (thread, id) =>
        Effect.promise(() => rm(join(folder, thread, id), { force: true })).pipe(
          Effect.catchDefect((error) => Effect.logError('an image could not be deleted', error)),
        ),
      copyAll: (from, to) =>
        Effect.promise(async () => {
          if (existsSync(join(folder, from))) await cp(join(folder, from), join(folder, to), { recursive: true })
        }).pipe(Effect.catchDefect((error) => Effect.logError('images could not be copied', error))),
      deleteAll: (thread) =>
        Effect.promise(() => rm(join(folder, thread), { recursive: true, force: true })).pipe(
          Effect.catchDefect((error) => Effect.logError('images could not be deleted', error)),
        ),
    })
}
