import { existsSync } from 'node:fs'
import { mkdir, readdir, readlink, realpath, rm, symlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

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

/** `.agents/skills` folders that apply to `cwd`, nearest first, and the user's own last. */
const skillFolders = (cwd: string, home: string) =>
  [...new Set([...foldersUpwards(cwd), home])].map((dir) => join(dir, '.agents/skills'))

const orNull = <A>(promise: Promise<A>) => promise.catch(() => null)
const unless = (code: string) => (error: NodeJS.ErrnoException) => {
  if (error.code !== code) throw error
}

/** The shared skills that apply to `cwd`, nearest first. */
export const findSkills = async (cwd: string, home: string) => {
  const found: Array<{ readonly name: string; readonly folder: string }> = []
  for (const folder of skillFolders(cwd, home))
    for (const name of (await orNull(readdir(folder))) ?? [])
      if (existsSync(join(folder, name, 'SKILL.md'))) found.push({ name, folder })
  return found
}

/**
 * Claude only looks for skills in `.claude/skills`, so this makes one that links to the shared skills. One link per
 * skill: Claude loads the skills twice when the whole folder is a link. Returns what the user should know.
 */
export const linkSkills = async (paths: {
  readonly bridge: string
  readonly cwd: string
  readonly home: string
  /** Where this Claude keeps its own skills. */
  readonly claudeHome: string
}): Promise<ReadonlyArray<string>> => {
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
