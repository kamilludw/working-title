import { createHash } from 'node:crypto'

const sha1 = (text: string) => createHash('sha1').update(text).digest('hex')
const blobId = (text: string | null) => (text === null ? null : sha1(`blob ${Buffer.byteLength(text)}\0${text}`))
/** The diff of two texts, with git's names for them. */
export const textDiff = (before: string | null, after: string | null) => ({
  ...{ _tag: 'Text' as const, before, after },
  ids: { before: blobId(before), after: blobId(after) },
  version: sha1(`${blobId(before) ?? ''} ${blobId(after) ?? ''}`).slice(0, 16),
})
