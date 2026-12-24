import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { foldersUpwards } from '../claude/skills.ts'

/** What Codex reads of its own instructions. */
const MAX_LENGTH = 32_768

const textOf = (path: string) =>
  readFile(path, 'utf8')
    .then((text) => text.trim())
    .catch(() => '')
/** Without the line that many use to give Claude the other file. */
const own = (claudeMd: string) => claudeMd.replace(/^@(?:\.\/)?AGENTS\.md\s*$/gim, '').trim()

/** The project's CLAUDE.md files that Codex leaves out, as it reads one file per folder and prefers AGENTS.md. */
export const skippedInstructions = async (cwd: string) => {
  const parts: Array<string> = []
  // Codex reads from the root down, and so does whoever wrote them.
  for (const dir of foldersUpwards(cwd).toReversed()) {
    const [agents, claude] = await Promise.all(['AGENTS.md', 'CLAUDE.md'].map((name) => textOf(join(dir, name))))
    const text = own(claude ?? '')
    if (!agents || text === '' || text === agents) continue
    parts.push(`## ${join(dir, 'CLAUDE.md')}\n${text}`)
  }
  if (parts.length === 0) return ''
  return `# More project instructions\nThey stand next to AGENTS.md and count as much as it does.\n\n${parts.join('\n\n')}`.slice(
    0,
    MAX_LENGTH,
  )
}
