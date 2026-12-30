import { realpath } from 'node:fs/promises'
import { isAbsolute, relative } from 'node:path'
import type { Finding } from '../shared/findings.ts'
import { readContent } from './files/files.ts'
import { isInside, toRead } from './files/paths.ts'

/** Longer than that nobody recognises. */
const LONGEST = 2_000

/** The lines of a file in `folder`. None of one that is outside, also by a link: an agent named it. */
const linesOf = async (folder: string, file: string): Promise<ReadonlyArray<string>> => {
  try {
    const path = isAbsolute(file) ? relative(folder, file) : file
    if (!isInside(await realpath(folder), await toRead(folder, path))) return []
    const content = await readContent(folder, path)
    return content._tag === 'Text' ? content.text.split(/\r\n?|\n/) : []
  } catch {
    return []
  }
}

/** Findings with the line that each names, as that says where it is once the file has changed. */
export const quoted = async (folder: string, findings: ReadonlyArray<Finding>): Promise<ReadonlyArray<Finding>> => {
  const files = new Map<string, ReadonlyArray<string>>()
  for (const { file } of findings) if (!files.has(file)) files.set(file, await linesOf(folder, file))
  return findings.map((finding) => {
    const code = finding.line === null ? '' : (files.get(finding.file)?.[finding.line - 1] ?? '')
    return finding.code !== '' || code.length > LONGEST ? finding : { ...finding, code }
  })
}
