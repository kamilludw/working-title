import type { Item, ThreadId } from '../../shared/domain.ts'
import type { Written } from '../../shared/rpc/files.ts'
import { isCode } from '../editor.ts'
import { parseLocation } from './find.ts'
import { fromHome, homeOf, nameOf } from './tabs.ts'

export interface Location {
  /** Relative. */
  readonly path: string
  readonly line: number | undefined
}

/** `path` without `.` and `..`, relative to `folder`. Null when it is somewhere else. */
export const relativeTo = (folder: string, path: string): string | null => {
  const inside = path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : path
  if (inside.startsWith('/')) return null
  const parts: Array<string> = []
  for (const part of inside.split('/')) {
    if (part === '..' && parts.pop() === undefined) return null
    if (part !== '' && part !== '.' && part !== '..') parts.push(part)
  }
  return parts.length === 0 ? null : parts.join('/')
}

const replaceStart = (text: string, folder: string, short: string) =>
  text.replaceAll(new RegExp(`(?<![^\\s"'=:(])${folder.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')}/`, 'g'), short)

/**
 * A text with the paths in `folder` relative to it, and others in the same home folder from `~`: what they start with
 * is the same for all, and hides the rest.
 */
export const shorten = (folder: string, text: string) => {
  if (folder === '') return text
  const home = homeOf(folder)
  const short = replaceStart(text, folder, '')
  return home === null ? short : replaceStart(short, home, '~/')
}

/**
 * Whether a word in an agent's text can only mean a file: `src/a.ts`, `a.ts:12` or `/tmp/shop/a.ts`, not `a.map`. An
 * address can have any name.
 */
export const fileIn = (folder: string, text: string, isAddress = false): Location | null => {
  const { line, path } = parseLocation(text)
  if (/:\/\/|\/$/.test(path)) return null
  const home = path.startsWith('~/') ? homeOf(folder) : ''
  if (home === null) return null
  const relative = relativeTo(folder, home === '' ? path : `${home}${path.slice(1)}`)
  if (relative === null) return null
  const name = nameOf(relative)
  // Not of the whole path, as the folder itself can be in `My work`. With parentheses it is a call, such as `render()`,
  // but folders may have them.
  if (!isAddress && (/[\s*?<>|"'`$={},;\\]/.test(relative) || /[()]/.test(name))) return null
  // `map` is JSON to the editor, but nearly always a function here, and `.zshrc` the one in the home folder.
  const isOther = /\.map$|^\.(?:zsh|bash|z?profile)/.test(name)
  // `0.5` could be a page of a manual, and `.ts` is only an ending.
  const isPart = /\.\d+$/.test(name) || (/^\.\w+$/.test(name) && isCode(`x${name}`))
  const isFile = isCode(name) && !isOther && !isPart
  const known = path.includes('/') ? line !== undefined || /.\.\w{1,12}$|^\.\w/.test(name) || isFile : isFile
  return known ? { path: relative, line } : null
}

/**
 * The files that `path` can mean: agents often leave out the first folders. Only itself when no file is known by that
 * name: it may be one that git ignores.
 */
export const candidates = (files: ReadonlyArray<string>, path: string): ReadonlyArray<string> => {
  if (files.includes(path)) return [path]
  const ends = files.filter((file) => file.endsWith(`/${path}`))
  return ends.length === 0 ? [path] : ends
}

/** Files by absolute path, each with the change that wrote it last. The newest is at the end. */
export type WrittenFiles = ReadonlyMap<string, Written>

const normal = (path: string) => `/${relativeTo('', path)}`
export const writtenBy = (items: ReadonlyArray<Item>, threadId: ThreadId): WrittenFiles => {
  const all = new Map<string, Written>()
  for (const { content, id, status } of items) {
    if (content._tag !== 'FileChange' || status !== 'completed') continue
    for (const [index, { kind, path }] of content.changes.entries()) {
      if (!path.startsWith('/')) continue
      all.delete(normal(path))
      if (kind !== 'delete') all.set(normal(path), { threadId, itemId: id, index })
    }
  }
  return all
}

/** The file outside `folder` whose path a text is, if it was written. */
export const writtenAt = (files: WrittenFiles, folder: string, text: string) => {
  const { path } = parseLocation(text)
  const isFromHome = path.startsWith('~/')
  const full = isFromHome ? relativeTo('', path) : normal(path.startsWith('/') ? path : `${folder}/${path}`)
  for (const [path, of] of files)
    if ((isFromHome ? fromHome(path) : path) === full && relativeTo(folder, path) === null) return { path, of }
  return null
}
/** The newest of that name outside `folder`. */
export const writtenNamed = (files: WrittenFiles, folder: string, name: string) =>
  [...files].findLast(([path]) => nameOf(path) === name && relativeTo(folder, path) === null)?.[1] ?? null
