import { createHash } from 'node:crypto'
import { extname } from 'node:path'
import { type FileContent, type FileStyle, FileVersion, styleAfter } from '../../shared/rpc/files.ts'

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

const crlfIn = (raw: string) => {
  if (raw.includes('\r')) return /(^|[^\r])\n|\r(?!\n)/.test(raw) ? null : true
  return raw.includes('\n') ? false : null
}
const styleOf = (raw: string, mode: number | null): FileStyle => ({
  bom: raw === '' ? null : raw.startsWith(BOM),
  crlf: crlfIn(raw),
  mode,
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

export const contentOf = (path: string, bytes: Buffer, mode: number | null = null): FileContent => {
  const type = imageType(path)
  if (type) return { _tag: 'Image', url: `data:${type};base64,${bytes.toString('base64')}` }
  const binary = { _tag: 'Unreadable', why: 'Not a text file.' } as const
  if (bytes.includes(0)) return binary
  const raw = decoded(bytes)
  if (raw === null) {
    if (isBinary(bytes)) return binary
    return { _tag: 'ReadOnly', text: older.decode(bytes).replaceAll('\r\n', '\n'), why: 'Not UTF-8, so only to read.' }
  }
  const style = styleOf(raw, mode)
  const plain = style.bom ? raw.slice(1) : raw
  const text = style.crlf ? plain.replaceAll('\r\n', '\n') : plain
  if (bytes.length > CHANGED) return { _tag: 'ReadOnly', text, why: 'Larger than 2 MB, so only to read.' }
  return { _tag: 'Text', text, version: versionOf(bytes), style }
}

/** The bytes for `text` in place of `old`, with its byte order mark and line endings, or those that it had `before`. */
export const encode = (text: string, old: Buffer, before: FileStyle) => {
  const style = styleOf(old.toString('utf8'), null)
  const { bom, crlf } = styleAfter(style, before)
  // It comes from a file with several kinds, and has them.
  const isMixed = style.crlf === null && text.includes('\r')
  return Buffer.from((bom ? BOM : '') + (crlf && !isMixed ? text.replace(/\r?\n/g, '\r\n') : text))
}
