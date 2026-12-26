import type { Skill } from '../shared/domain.ts'
import type { Template } from '../shared/rpc/start.ts'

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

/** Something that the menu offers. The id of a skill is its name. */
export interface Command {
  readonly id: string
  readonly name: string
  readonly detail: string
  readonly template: Template | null
}
/** What is typed after `/` ends at a space, so in a name they count as `-`. */
const asTyped = (name: string) => name.trim().toLowerCase().replace(/\s+/g, '-')

/** Puts the user's templates that contain `query` with the skills that do: before them when they start with it. */
export const withTemplates = (
  skills: ReadonlyArray<Skill>,
  templates: ReadonlyArray<Template>,
  query: string,
): ReadonlyArray<Command> => {
  const wanted = query.toLowerCase()
  const found = templates.filter(({ name }) => asTyped(name).includes(wanted))
  const starts = ({ name }: Template) => asTyped(name).startsWith(wanted)
  const commands = (some: ReadonlyArray<Template>) =>
    some.map((template) => ({ ...template, detail: template.text.replace(/\s+/g, ' ').trim(), template }))
  return [
    ...commands(found.filter(starts)),
    ...skills.map(({ description, name }) => ({ id: name, name, detail: description, template: null })),
    ...commands(found.filter((template) => !starts(template))),
  ]
}

/**
 * Where the mark is: on `moved`, the command the user moved it to, or else on the skill that is called `query`, or else
 * on the first one if it starts with that.
 * Not if that only contains it: `query` may be one of the agent's own commands, which aren't listed.
 */
export const markedIn = (
  commands: ReadonlyArray<Pick<Command, 'id' | 'name'>>,
  query: string,
  moved: string | null,
) => {
  const at = (wanted: string | null) => commands.findIndex(({ id }) => id === wanted)
  const index = at(moved) === -1 ? at(query) : at(moved)
  return index === -1 && commands[0] && asTyped(commands[0].name).startsWith(query.toLowerCase()) ? 0 : index
}

/**
 * Whether Enter has to wait for the rest of the list. What is marked by itself isn't what was meant if a skill is called
 * exactly `query`.
 */
export const isTooEarly = (menu: {
  readonly choice: Pick<Command, 'id'> | undefined
  readonly isLoading: boolean
  readonly moved: string | null
  readonly query: string | null
}) => menu.isLoading && (!menu.choice || (menu.moved === null && menu.choice.id !== menu.query))
