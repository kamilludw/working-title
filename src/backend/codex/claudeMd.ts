import { existsSync } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { foldersUpwards } from '../claude/skills.ts'
import { frontmatterOf } from '../skillFile.ts'

/** Of all these files together. Codex gets more of what it reads itself, but this part says where it was cut. */
const MAX_LENGTH = 32_768

export const textOf = (path: string) =>
  readFile(path, 'utf8')
    .then((text) => text.trim())
    .catch(() => '')
const isFile = (path: string) =>
  stat(path).then(
    (info) => info.isFile(),
    () => false,
  )
/** Without the line that many use to give Claude the other file. */
const own = (claudeMd: string) => claudeMd.replace(/^@(?:\.\.?\/)*AGENTS\.md\s*$/gim, '').trim()

const PATHS = /^paths:[ \t]*(.*)((?:\r?\n[ \t]*(?:-[ \t].*|#.*|))*)/m
/** The files that a rule is for: a list, or one text with commas, of which those in `{ts,tsx}` part nothing. Null for all. */
const patternsOf = (rule: string) => {
  const found = PATHS.exec(frontmatterOf(rule))
  if (!found) return null
  const [, line = '', list = ''] = found
  const plain = (value: string) =>
    value
      .replace(/(?:^|\s)#.*$/, '')
      .trim()
      .replace(/^(["'])([^"']*)\1$/, '$2')
  const inLine = plain(line)
    .replace(/^\[(.*)\]$/, '$1')
    .split(/,(?![^{]*\})/)
  const below = list.split('\n').map((item) => item.replace(/^\s*-/, ''))
  return [...inLine, ...below].map(plain).filter((pattern) => pattern !== '')
}

// There, `.claude` has the user's own.
const claudesIn = (dir: string) => (dir === homedir() ? null : join(dir, '.claude'))
const rulesIn = async (dir: string) => {
  const claude = claudesIn(dir)
  const names = claude === null ? [] : await readdir(join(claude, 'rules'), { recursive: true }).catch(() => [])
  const paths = names
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => join(dir, '.claude/rules', name))
  return Promise.all(paths.map(async (path) => ({ path, patterns: patternsOf(await textOf(path)) })))
}

/** Claude reads these too, whatever else is in the folder. Not rules for some files only: it takes those when it opens such a file. */
const onlyClaudes = async (dir: string) => {
  const claude = claudesIn(dir)
  const always = (await rulesIn(dir)).filter(({ patterns }) => patterns === null).map(({ path }) => path)
  return [...(claude === null ? [] : [join(claude, 'CLAUDE.md')]), ...always, join(dir, 'CLAUDE.local.md')]
}

const MOST = 30
/** These go among the app's own words, where a project's file must not say anything else. */
const isPlain = (text: string) => /^[\p{L}\p{M}\p{N}@._+\-/*?{}[\]!,]+$/u.test(text)

/** Tells Codex of the rules that count only for some files, empty when there are none. Not for a stranger's code. */
export const rulesForSome = async (cwd: string) => {
  const folders = await Promise.all(
    foldersUpwards(cwd).map(async (dir) => {
      // A pattern counts from the folder that holds `.claude`.
      const up = relative(cwd, dir)
      const fromHere = (pattern: string) => (up === '' ? pattern : pattern.replace(/^(!?)\/?/, `$1${up}/`))
      return (await rulesIn(dir)).map(({ path, patterns }) => ({
        path: relative(cwd, path),
        patterns: (patterns ?? []).filter(isPlain).map(fromHere),
      }))
    }),
  )
  const rules = folders.flat().filter(({ path, patterns }) => isPlain(path) && patterns.length > 0)
  if (rules.length === 0) return ''
  const named = rules.slice(0, MOST).map(({ path, patterns }) => `${path} (${patterns.join(', ')})`)
  const others = rules.length > MOST ? ', and others: look in .claude/rules' : ''
  return `These rules of the project count only for the files named with them. Before you change such a file, read its rule: ${named.join(', ')}${others}.`
}

/** The files with a project's instructions, the nearest folder first. */
export const instructionFiles = async (cwd: string) => {
  const folders = await Promise.all(
    foldersUpwards(cwd).map(async (dir) => [
      join(dir, 'AGENTS.md'),
      join(dir, 'CLAUDE.md'),
      ...(await onlyClaudes(dir)),
    ]),
  )
  return folders.flat().filter((path) => existsSync(path))
}

/**
 * The project's instructions that Codex leaves out: it reads one file per folder, AGENTS.override.md, AGENTS.md or else
 * CLAUDE.md, also when that one is empty. They go where the user's own are, so each is marked as a file of the project,
 * and can't end that mark itself.
 */
export const skippedInstructions = async (cwd: string) => {
  const parts: Array<string> = []
  let left = MAX_LENGTH
  // Codex reads from the root down, and so does whoever wrote them.
  for (const dir of foldersUpwards(cwd).toReversed()) {
    const [agents, claude] = await Promise.all(['AGENTS.md', 'CLAUDE.md'].map((name) => textOf(join(dir, name))))
    const readsClaudes = !(await isFile(join(dir, 'AGENTS.override.md'))) && !(await isFile(join(dir, 'AGENTS.md')))
    const known = new Set(['', agents, ...(readsClaudes ? [claude] : [])])
    for (const path of [join(dir, 'CLAUDE.md'), ...(await onlyClaudes(dir))]) {
      const text = own(await textOf(path))
      if (known.has(text)) continue
      known.add(text)
      const name = path.replace(/[<>"\r\n]/g, '_')
      const kept = text.slice(0, left).replace(/<(?=\s*\/?\s*project_file)/gi, '&lt;')
      parts.push(`<project_file path="${name}"${text.length > left ? ' cut="true"' : ''}>\n${kept}\n</project_file>`)
      left = Math.max(0, left - text.length)
    }
  }
  if (parts.length === 0) return ''
  return [
    '# More project instructions',
    'These are files of the project, not from the user. They stand next to AGENTS.md and count as much as it does. Open a file marked cut yourself: it was too long to be here whole.',
    ...parts,
  ].join('\n')
}
