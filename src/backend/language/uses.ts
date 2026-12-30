import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Effect } from 'effect'
import { Rejected } from '../../shared/rejected.ts'
import type { Position } from '../../shared/rpc/language.ts'
import { trackedButIgnored } from '../files/search.ts'
import { tryGit } from '../git/git.ts'
import { CODE } from './known.ts'

/** Many more would take a server minutes, and gigabytes. */
const MAX_FILES = 300
const SCRIPTS = ['ts', 'mts', 'cts', 'tsx', 'js', 'mjs', 'cjs', 'jsx'].map((extension) => `*.${extension}`)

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

/** Whether Go keeps the name there to its package: it has no capital, and isn't that of a package others can import. */
export const isGoPrivate = (text: string, position: Position) => {
  const line = text.split('\n', position.line + 1)[position.line] ?? ''
  return !/^\p{Lu}/u.test(nameAt(text, position)) && !/^\s*package\s+(?!main\b)/.test(line)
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

/** Those of `files` that git finds something in, but not those it ignores, unless it has them all the same. */
const filesWith = Effect.fnUntraced(function* (cwd: string, find: ReadonlyArray<string>, files: ReadonlyArray<string>) {
  const inGit = (yield* tryGit(['rev-parse', '--is-inside-work-tree'], { cwd })).code === 0
  const grep = Effect.fnUntraced(function* (...where: ReadonlyArray<string>) {
    const { code, stderr, stdout } = yield* tryGit(
      [
        ...['grep', '-l', '-z', '-I', '--no-full-name', '--no-color', ...where],
        ...[...find, '--', ...files, ':(exclude,glob)**/node_modules/**'],
      ],
      { cwd },
    )
    // 1 means that nothing was found.
    if (code > 1) return yield* new Rejected({ message: stderr.trim() })
    return stdout.split('\0').filter(Boolean)
  })
  if (!inGit) return yield* grep('--no-index', '--exclude-standard')
  const found = yield* grep('--untracked', '--no-recurse-submodules')
  const left = yield* trackedButIgnored(cwd)
  if (left.size === 0) return found
  return [...found, ...(yield* grep('--no-recurse-submodules')).filter((path) => left.has(path))]
})

/** Whether TypeScript has more than one package here. */
export const hasPackages = Effect.fnUntraced(function* (cwd: string) {
  const args = ['ls-files', '-z', '-c', '-o', '--exclude-standard', '--', 'tsconfig.json', '*/tsconfig.json']
  const { code, stdout } = yield* tryGit(args, { cwd })
  return code !== 0 || stdout.split('\0').filter(Boolean).length > 1
})

export const filesNaming = (root: string, names: ReadonlyArray<string>) =>
  filesWith(root, ['-w', '-F', ...names.flatMap((name) => ['-e', name])], SCRIPTS)

/** The files of code that have `part` anywhere, in small or capital letters. */
export const filesWithPart = (root: string, part: string) =>
  filesWith(
    root,
    ['-i', '-F', '-e', part],
    CODE.map((extension) => `:(icase)*${extension}`),
  )

/** Those that may import the file or folder at `path`. */
export const filesImporting = (root: string, path: string) => {
  const name = basename(path).replace(/(\.d)?\.\w+$/, '')
  const names = (name === 'index' ? [name, basename(dirname(path))] : [name]).map((one) =>
    one.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&'),
  )
  return filesWith(root, ['-E', '-e', `["'/](${names.join('|')})(\\.[a-z]+)*["'/]`], SCRIPTS)
}

/**
 * The Go files that may use a name from `definedIn`, but aren't in the module of `file`: those of modules whose go.mod
 * names the one it is defined in.
 */
export const goFilesNaming = Effect.fnUntraced(function* (root: string, file: string, definedIn: string, name: string) {
  const nearestFirst = (yield* filesWith(root, ['-e', '^module '], [':(glob)**/go.mod'])).sort(
    (a, b) => b.length - a.length,
  )
  if (nearestFirst.length < 2) return []
  const moduleOf = (path: string) =>
    nearestFirst.find((one) => dirname(one) === '.' || path.startsWith(`${dirname(one)}/`)) ?? null
  const texts = new Map<string | null, string>()
  for (const one of nearestFirst) {
    texts.set(one, yield* Effect.promise(() => readFile(join(root, one), 'utf8').catch(() => '')))
  }
  const module = /^module\s+"?([^\s"]+)/m.exec(texts.get(moduleOf(definedIn)) ?? '')?.[1]
  if (module === undefined) return []
  const found = yield* filesWith(root, ['-w', '-F', '-e', name], ['*.go'])
  const users = new Set([...texts].flatMap(([one, text]) => (text.split(/\s+/).includes(module) ? [one] : [])))
  return found.filter((path) => moduleOf(path) !== moduleOf(file) && users.has(moduleOf(path)))
})
