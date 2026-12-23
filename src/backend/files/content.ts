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
const imageType = (path: string) => IMAGES[extname(path).toLowerCase()]

/** Why a file of this size isn't worth reading, or null. */
export const tooLarge = (path: string, size: number): FileContent | null => {
  const limit = imageType(path) ? 20 : 2
  return size > limit * MB ? { _tag: 'Unreadable', why: `Larger than ${limit} MB.` } : null
}

const BOM = '\uFEFF'
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** What has to come back when a text is saved. A file with several kinds of line endings keeps them in its text. */
const formatOf = (raw: string) => ({
  bom: raw.startsWith(BOM),
  crlf: raw.includes('\r\n') && !/(^|[^\r])\n|\r(?!\n)/.test(raw),
})

export const versionOf = (bytes: Uint8Array) => FileVersion.make(createHash('sha1').update(bytes).digest('base64'))

export const contentOf = (path: string, bytes: Buffer): FileContent => {
  const type = imageType(path)
  if (type) return { _tag: 'Image', url: `data:${type};base64,${bytes.toString('base64')}` }
  const binary = { _tag: 'Unreadable', why: 'Not a text file.' } as const
  if (bytes.includes(0)) return binary
  try {
    const raw = decoder.decode(bytes)
    const { bom, crlf } = formatOf(raw)
    const text = bom ? raw.slice(1) : raw
    return { _tag: 'Text', text: crlf ? text.replaceAll('\r\n', '\n') : text, version: versionOf(bytes) }
  } catch {
    return binary
  }
}

/** The bytes for `text` in place of `old`, with its byte order mark and line endings. */
export const encode = (text: string, old: Buffer) => {
  const { bom, crlf } = formatOf(old.toString('utf8'))
  return Buffer.from((bom ? BOM : '') + (crlf ? text.replace(/\r?\n/g, '\r\n') : text))
}
