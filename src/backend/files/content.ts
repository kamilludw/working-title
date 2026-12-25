import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { type FileContent, FileVersion } from '../../shared/rpc/files.ts'

const MB = 1024 * 1024
/** Not SVG: that is text, and the window can draw it from there. */
const IMAGES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
}
export const imageType = (path: string) => IMAGES[extname(path).toLowerCase()]

/** Images and texts up to this size can be seen, texts up to the other one be changed too. */
const SEEN = 20 * MB
const CHANGED = 2 * MB
/** Why a file of this size isn't worth reading, or null. */
export const tooLarge = (size: number): FileContent | null =>
  size > SEEN ? { _tag: 'Unreadable', why: 'Larger than 20 MB.' } : null

const BOM = '\uFEFF'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
/** What Excel writes in Western Europe and America. It has a letter for every byte. */
const older = new TextDecoder('windows-1252')
/** No text has these control characters, whatever its letters are. */
const isBinary = (bytes: Buffer) => bytes.some((byte) => byte < 32 && ![9, 10, 12, 13, 27].includes(byte))

/** What has to come back when a text is saved. A file with several kinds of line endings keeps them in its text. */
const formatOf = (raw: string) => ({
  bom: raw.startsWith(BOM),
  crlf: raw.includes('\r\n') && !/(^|[^\r])\n|\r(?!\n)/.test(raw),
})

export const versionOf = (bytes: Uint8Array) => FileVersion.make(createHash('sha1').update(bytes).digest('base64'))

/** Null when it isn't UTF-8. */
const decoded = (bytes: Buffer) => {
  try {
    return decoder.decode(bytes)
  } catch {
    return null
  }
}

export const contentOf = (path: string, bytes: Buffer): FileContent => {
  const type = imageType(path)
  if (type) return { _tag: 'Image', url: `data:${type};base64,${bytes.toString('base64')}` }
  const binary = { _tag: 'Unreadable', why: 'Not a text file.' } as const
  if (bytes.includes(0)) return binary
  const raw = decoded(bytes)
  if (raw === null) {
    if (isBinary(bytes)) return binary
    return { _tag: 'ReadOnly', text: older.decode(bytes).replaceAll('\r\n', '\n'), why: 'Not UTF-8, so only to read.' }
  }
  const { bom, crlf } = formatOf(raw)
  const plain = bom ? raw.slice(1) : raw
  const text = crlf ? plain.replaceAll('\r\n', '\n') : plain
  if (bytes.length > CHANGED) return { _tag: 'ReadOnly', text, why: 'Larger than 2 MB, so only to read.' }
  return { _tag: 'Text', text, version: versionOf(bytes) }
}

/** The bytes for `text` in place of `old`, with its byte order mark and line endings. */
export const encode = (text: string, old: Buffer) => {
  const { bom, crlf } = formatOf(old.toString('utf8'))
  return Buffer.from((bom ? BOM : '') + (crlf ? text.replace(/\r?\n/g, '\r\n') : text))
}
