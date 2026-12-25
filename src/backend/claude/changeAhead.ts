import { readFile, stat } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import type { FileChange } from '../../shared/domain.ts'
import { patchOf } from '../../shared/lineDiff.ts'
import { contentOf } from '../files/content.ts'
import { editInput, writeInput } from './translate.ts'

const LARGEST = 1024 * 1024
/** A question must not wait for a disk that doesn't answer. */
const PATIENCE = 1_000
const COMPARING = 200

/** What `edit` makes of a text, or null when only Claude can tell: it also takes quotes that are written otherwise. */
const edited = (text: string, edit: NonNullable<ReturnType<typeof editInput>>) => {
  const { new_string: now, old_string: old, replace_all: all } = edit
  if (old === '') return text === '' ? now : null
  if (!text.includes(old)) return null
  // Claude takes the end of the line too when it deletes the rest of it.
  const gone = now === '' && !old.endsWith('\n') && text.includes(`${old}\n`) ? `${old}\n` : old
  return all ? text.replaceAll(gone, () => now) : text.replace(gone, () => now)
}

const read = async (path: string) => {
  try {
    const file = await stat(path)
    // Anything else, such as a pipe, could keep it waiting.
    return file.isFile() && file.size <= LARGEST ? await readFile(path) : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none'
    throw error
  }
}

const compare = async (name: string, input: unknown): Promise<FileChange | null> => {
  const edit = name === 'Edit' ? editInput(input) : null
  const write = name === 'Write' ? writeInput(input) : null
  const path = (edit ?? write)?.file_path
  if (path === undefined || !isAbsolute(path)) return null
  const bytes = await read(path)
  if (bytes === null) return null
  if (bytes === 'none') {
    const content = edit ? edited('', edit) : write?.content
    return content === undefined || content === null ? null : { path, kind: 'add', diff: content }
  }
  const content = contentOf(path, bytes)
  if (content._tag !== 'Text') return null
  const after = edit ? edited(content.text, edit) : (write?.content ?? null)
  if (after === null) return null
  const diff = patchOf(content.text, after, COMPARING)
  // Other line endings, for example, which a diff doesn't show.
  if (diff === null || (diff === '' && !bytes.equals(Buffer.from(after)))) return null
  return { path, kind: 'update', diff }
}

/** What a tool would change in a file as it is now, for the user to decide. Null when that can't be told. */
export const changeAhead = (name: string, input: unknown): Promise<FileChange | null> => {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(resolve, PATIENCE, null)
  })
  return Promise.race([compare(name, input).catch(() => null), late]).finally(() => clearTimeout(timer))
}
