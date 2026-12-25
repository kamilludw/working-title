import { basename, dirname } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Position } from '../../shared/rpc/language.ts'
import { tryGit } from '../git/git.ts'

/** Many more would take a server minutes, and gigabytes. */
const MAX_FILES = 300
const SCRIPTS = ['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx']

export const nameAt = (text: string, { character, line }: Position) => {
  const all = text.split('\n', line + 1)[line] ?? ''
  const before = /[\p{ID_Continue}$]*$/u.exec(all.slice(0, character))?.[0] ?? ''
  const after = /^[\p{ID_Continue}$]*/u.exec(all.slice(character))?.[0] ?? ''
  return before + after
}

/** Whether what is defined there can only be used in the same file: a parameter, or a constant in a function. */
export const isLocal = (text: string, { character, line }: Position) => {
  const before = (text.split('\n', line + 1)[line] ?? '').slice(0, character)
  // Nothing with braces: the names in those are also of a property.
  return /(?:^\s+|\(\s*)(?:const|let)\s+$|\((?:[^(){}]*,)?\s*(?:\.{3})?$/.test(before) && !/\bdeclare\b/.test(text)
}

/** Whether a file exports what is there under another name, by which others then know it. */
export const isExportedAs = (lines: ReadonlyArray<string>, { character, line }: Position) => {
  const at = lines[line] ?? ''
  const before = [...lines.slice(Math.max(0, line - 50), line), at.slice(0, character)].join('\n')
  if (/\bexport\s+default\s+(?:(?:abstract|async|class|function|interface)\b[\s*]*)*$/.test(before)) return true
  return /^[\p{ID_Continue}$]*\s+as\b/u.test(at.slice(character)) && /\bexport\s+(?:type\s+)?\{[^}]*$/.test(before)
}

/**
 * The first of each folder, then the others: files in one folder are nearly always in the same package. `cut` when
 * there are more than a server can take.
 */
export const spread = (files: ReadonlyArray<string>, max = MAX_FILES) => {
  const folders = new Set<string>()
  const [first, others]: [Array<string>, Array<string>] = [[], []]
  for (const file of files) {
    ;(folders.has(dirname(file)) ? others : first).push(file)
    folders.add(dirname(file))
  }
  return { files: [...first, ...others].slice(0, max), cut: files.length > max }
}

/** The scripts that git finds something in, but not those it ignores. */
const scriptsWith = Effect.fnUntraced(function* (cwd: string, find: ReadonlyArray<string>) {
  const inGit = (yield* tryGit(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0
  const { code, stderr, stdout } = yield* tryGit(
    [
      ...['grep', '-l', '-z', '-I', '--no-full-name', '--no-color'],
      ...(inGit ? ['--untracked', '--no-recurse-submodules'] : ['--no-index', '--exclude-standard']),
      ...[...find, '--', ...SCRIPTS.map((extension) => `*.${extension}`), ':(exclude,glob)**/node_modules/**'],
    ],
    { cwd },
  )
  // 1 means that nothing was found.
  if (code > 1) return yield* new Rejected({ message: stderr.trim() })
  return stdout.split('\0').filter(Boolean)
})

/** Whether TypeScript has more than one package here. */
export const hasPackages = Effect.fnUntraced(function* (cwd: string) {
  const args = ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', 'tsconfig.json', '*/tsconfig.json']
  const { code, stdout } = yield* tryGit(args, { cwd })
  return code !== 0 || stdout.split('\0').filter(Boolean).length > 1
})

export const filesNaming = (root: string, names: ReadonlyArray<string>) =>
  scriptsWith(root, ['-w', '-F', ...names.flatMap((name) => ['-e', name])])

/** Those that may import the file or folder at `path`. */
export const filesImporting = (root: string, path: string) => {
  const name = basename(path).replace(/(\.d)?\.\w+$/, '')
  const names = (name === 'index' ? [name, basename(dirname(path))] : [name]).map((one) =>
    one.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
  )
  return scriptsWith(root, ['-E', '-e', `["'/](${names.join('|')})(\\.[a-z]+)*["'/]`])
}
