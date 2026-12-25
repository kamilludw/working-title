import { lstat, readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** One value of the frontmatter, as far as it is plain. Empty when there is none. */
const plainValue = (frontmatter: string, key: string) => {
  const found = new RegExp(`^${key}:[ \\t]*(.*)(?:\\r?\\n[ \\t]+(\\S.*))?`, 'm').exec(frontmatter)
  const value = (found?.[1] ?? '').replace(/(?:^|\s)#.*$/, '').trim() || (found?.[2] ?? '')
  return /^(?:null|~)$/.test(value) ? '' : value.replace(/^(["'])(.*)\1$/, '$2')
}

/** Empty when the text has none that is complete. */
export const frontmatterOf = (text: string) =>
  /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1] ?? ''

/** What the `SKILL.md` in a folder says about itself. One that can't be read says nothing. */
export const readSkill = async (folder: string) => {
  const path = join(folder, 'SKILL.md')
  const [text, codex, info] = await Promise.all([
    readFile(path, 'utf8').catch(() => ''),
    readFile(join(folder, 'agents/openai.yaml'), 'utf8').catch(() => ''),
    lstat(path).catch(() => null),
  ])
  const frontmatter = frontmatterOf(text)
  return {
    name: plainValue(frontmatter, 'name'),
    description: plainValue(frontmatter, 'description'),
    isLink: info?.isSymbolicLink() ?? false,
    /** Whether an agent may only use it when the user names it. Each agent has its own mark, and ignores the other's. */
    onlyWhenAsked: {
      claude: plainValue(frontmatter, 'disable-model-invocation') === 'true',
      codex: /^\s+allow_implicit_invocation:\s*false\b/m.test(codex),
    },
  }
}
