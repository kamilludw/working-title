import type { Skill } from '../shared/domain.ts'

/** The app's own commands. They win from a skill with the same name. */
const OWN: ReadonlyArray<Skill> = [{ name: 'rename', description: 'Rename this chat' }]

/** The commands that contain `query`, those that start with it first. */
export const matching = (skills: ReadonlyArray<Skill>, query: string) => {
  const wanted = query.toLowerCase()
  const known = new Set(OWN.map(({ name }) => name))
  const others = skills.filter(({ name }) => !known.has(name) && known.add(name))
  const found = [...OWN, ...others.sort((a, b) => a.name.localeCompare(b.name))].filter(({ name }) =>
    name.toLowerCase().includes(wanted),
  )
  const starts = ({ name }: Skill) => name.toLowerCase().startsWith(wanted)
  return [...found.filter(starts), ...found.filter((skill) => !starts(skill))]
}

/**
 * Where the mark is: on `moved`, the command the user moved it to, or else on the first one if it starts with `query`.
 * Not if that only contains it: `query` may be one of the agent's own commands, which aren't listed.
 */
export const markedIn = (commands: ReadonlyArray<Skill>, query: string, moved: string | null) => {
  const index = commands.findIndex(({ name }) => name === moved)
  return index === -1 && commands[0]?.name.toLowerCase().startsWith(query.toLowerCase()) ? 0 : index
}
