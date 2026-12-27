import { existsSync } from 'node:fs'
import { mkdir, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { readSkill } from '../skillFile.ts'

/** `cwd` and the folders above it, nearest first, up to the root of its repo. */
export const foldersUpwards = (cwd: string) => {
  const upwards = [cwd]
  for (let dir = cwd; !existsSync(join(dir, '.git')); dir = dirname(dir)) {
    if (dir === dirname(dir)) {
      upwards.length = 1
      break
    }
    upwards.push(dirname(dir))
  }
  return upwards
}

const orNull = <A>(promise: Promise<A>) => promise.catch(() => null)
const unless = (code: string) => (error: NodeJS.ErrnoException) => {
  if (error.code !== code) throw error
}

interface FoundSkill {
  readonly name: string
  readonly folder: string
}
const skillsIn = async (folders: ReadonlyArray<string>) => {
  const found: Array<FoundSkill> = []
  for (const folder of new Set(folders))
    for (const name of (await orNull(readdir(folder))) ?? [])
      if (existsSync(join(folder, name, 'SKILL.md'))) found.push({ name, folder })
  return found
}

/**
 * The shared skills that apply to `cwd`, nearest first, and the user's own last. Here and below, `cwd` is null where the
 * code is a stranger's: only the user's own count then.
 */
export const findSkills = (cwd: string | null, home: string) =>
  skillsIn([...(cwd === null ? [] : foldersUpwards(cwd)), home].map((dir) => join(dir, '.agents/skills')))

/** The skills in Claude's own folders that aren't shared ones, one of each name, for agents that don't look there. */
export const findClaudeSkills = async (cwd: string | null, home: string, withUsers: boolean) => {
  const known = new Set((await findSkills(cwd, home)).map(({ name }) => name))
  const folders = [...(cwd === null ? [] : foldersUpwards(cwd)), ...(withUsers ? [home] : [])]
  const own = await skillsIn(folders.map((dir) => join(dir, '.claude/skills')))
  // Adds each name as it goes.
  return own.filter(({ name }) => !known.has(name) && known.add(name))
}

/** These go into Codex's instructions, where a project's file must not say anything else. */
const isPlain = (name: string) => /^[\p{L}\p{M}\p{N}_.:-]+$/u.test(name)

/**
 * The skills that have Claude's mark for “only when the user asks”, but not Codex's: what to call them to Codex, and the
 * folders of those that can't be named there.
 */
export const askedOnlyInClaude = async (cwd: string | null, home: string, withUsers: boolean) => {
  const skills = [...(await findSkills(cwd, home)), ...(await findClaudeSkills(cwd, home, withUsers))]
  const named = new Set<string>()
  const unnamed: Array<string> = []
  for (const skill of skills) {
    const { name, onlyWhenAsked } = await readSkill(join(skill.folder, skill.name))
    if (!onlyWhenAsked.claude || onlyWhenAsked.codex) continue
    if (isPlain(name || skill.name)) named.add(name || skill.name)
    // Codex sees the path of each skill.
    else if (isPlain(skill.name)) named.add(`the one in the folder ${skill.name}`)
    else unnamed.push(skill.name)
  }
  return { named: [...named], unnamed }
}

interface ClaudeFolders {
  /** Has the links to the shared skills. */
  readonly bridge: string
  readonly cwd: string
  readonly home: string
  /** Where this Claude keeps its own skills. */
  readonly claudeHome: string
}

/** The other way round, by the name that Claude has for them. */
export const askedOnlyInCodex = async ({ bridge, claudeHome, cwd, home }: ClaudeFolders) => {
  // Of two with one name, Claude takes the user's own, then the nearest.
  const folders = [claudeHome, ...foldersUpwards(cwd).map((dir) => join(dir, '.claude'))]
  const own = await skillsIn(folders.map((dir) => join(dir, 'skills')))
  const isOwn = new Set(own.map(({ name }) => name))
  const shared = (await findSkills(cwd, home)).map((skill) => ({
    ...skill,
    called: isOwn.has(skill.name) ? `${basename(bridge)}:${skill.name}` : skill.name,
  }))
  const found: Array<string> = []
  const seen = new Set<string>()
  for (const { called, folder, name } of [...own.map((skill) => ({ ...skill, called: skill.name })), ...shared]) {
    if (seen.has(called)) continue
    seen.add(called)
    if ((await readSkill(join(folder, name))).onlyWhenAsked.codex) found.push(called)
  }
  return found
}

/**
 * Claude only looks for skills in `.claude/skills`, so this makes one that links to the shared skills. One link per
 * skill: Claude loads the skills twice when the whole folder is a link. Returns what the user should know.
 */
export const linkSkills = async (paths: ClaudeFolders): Promise<ReadonlyArray<string>> => {
  const wanted = new Map<string, string>()
  const notices: Array<string> = []
  for (const { folder, name } of await findSkills(paths.cwd, paths.home)) {
    const skill = join(folder, name)
    const native = await orNull(realpath(join(paths.claudeHome, 'skills', name)))
    if (native !== null && native === (await realpath(skill))) continue
    if (wanted.has(name)) notices.push(`Skill "${name}" in ${folder} skipped: the project has one with that name.`)
    else wanted.set(name, skill)
  }

  const links = join(paths.bridge, '.claude/skills')
  await mkdir(links, { recursive: true })
  // Other sessions of the project share these links, so only touch what changed.
  for (const name of await readdir(links))
    if ((await orNull(readlink(join(links, name)))) !== wanted.get(name)) await rm(join(links, name), { force: true })
  for (const [name, skill] of wanted) await symlink(skill, join(links, name)).catch(unless('EEXIST'))
  return notices
}
