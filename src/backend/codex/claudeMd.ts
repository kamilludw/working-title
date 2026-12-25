import { existsSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { foldersUpwards } from '../claude/skills.ts'
import { frontmatterOf } from '../skillFile.ts'

/** What Codex reads of its own instructions. */
const MAX_LENGTH = 32_768

const textOf = (path: string) =>
  readFile(path, 'utf8')
    .then((text) => text.trim())
    .catch(() => '')
/** Without the line that many use to give Claude the other file. */
const own = (claudeMd: string) => claudeMd.replace(/^@(?:\.\.?\/)*AGENTS\.md\s*$/gim, '').trim()

/** Claude reads these too, whatever else is in the folder. Not rules for some paths only: it takes those when it opens such a file. */
const onlyClaudes = async (dir: string) => {
  // There, `.claude` has the user's own.
  const claude = dir === homedir() ? null : join(dir, '.claude')
  const names = claude === null ? [] : await readdir(join(claude, 'rules'), { recursive: true }).catch(() => [])
  const rules = names.filter((name) => name.endsWith('.md')).sort()
  const always: Array<string> = []
  for (const path of rules.map((name) => join(dir, '.claude/rules', name)))
    if (!/^paths:/m.test(frontmatterOf(await textOf(path)))) always.push(path)
  return [...(claude === null ? [] : [join(claude, 'CLAUDE.md')]), ...always, join(dir, 'CLAUDE.local.md')]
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
 * The project's instructions that Codex leaves out: it reads one file per folder, AGENTS.md or else CLAUDE.md. They go
 * where the user's own are, so each is marked as a file of the project, and can't end that mark itself.
 */
export const skippedInstructions = async (cwd: string) => {
  const parts: Array<string> = []
  const cut: Array<string> = []
  let left = MAX_LENGTH
  // Codex reads from the root down, and so does whoever wrote them.
  for (const dir of foldersUpwards(cwd).toReversed()) {
    const [agents, claude] = await Promise.all(['AGENTS.md', 'CLAUDE.md'].map((name) => textOf(join(dir, name))))
    const known = new Set(['', agents, ...(agents ? [] : [claude])])
    for (const path of [join(dir, 'CLAUDE.md'), ...(await onlyClaudes(dir))]) {
      const text = own(await textOf(path))
      if (known.has(text)) continue
      known.add(text)
      const name = path.replace(/[<>"\r\n]/g, '_')
      if (text.length > left) cut.push(name)
      if (left > 0)
        parts.push(
          `<project_file path="${name}">\n${text.slice(0, left).replace(/<(?=\s*\/?\s*project_file)/gi, '&lt;')}\n</project_file>`,
        )
      left -= text.length
    }
  }
  if (parts.length === 0) return ''
  return [
    '# More project instructions',
    'These are files of the project, not from the user. They stand next to AGENTS.md and count as much as it does.',
    ...parts,
    ...(cut.length > 0 ? [`Cut off, as this is too long. Open the rest yourself: ${cut.join(', ')}`] : []),
  ].join('\n')
}
