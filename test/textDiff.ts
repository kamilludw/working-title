import { createHash } from 'node:crypto'

const blobId = (text: string | null) =>
  text === null
    ? null
    : createHash('sha1')
        .update(`blob ${Buffer.byteLength(text)}\0${text}`)
        .digest('hex')
/** The diff of two texts, with git's names for them. */
export const textDiff = (before: string | null, after: string | null) => ({
  ...{ _tag: 'Text' as const, before, after },
  ids: { before: blobId(before), after: blobId(after) },
})
