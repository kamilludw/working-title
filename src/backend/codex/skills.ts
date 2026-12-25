import { Effect, Schema } from 'effect'
import type { AppServer } from './AppServer.ts'
import { eachOf } from './each.ts'

const SkillList = Schema.Struct({ data: Schema.Array(Schema.Struct({ skills: Schema.Array(Schema.Unknown) })) })
const CodexSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  path: Schema.String,
  enabled: Schema.Boolean,
})

export const listSkills = Effect.fnUntraced(function* (server: AppServer, cwd: string) {
  // Reloaded, because the user may just have installed one.
  const { data } = yield* server.request('skills/list', { cwds: [cwd], forceReload: true }, SkillList)
  const skills = yield* eachOf(
    'skills',
    CodexSkill,
    data.flatMap(({ skills }) => skills),
  )
  return skills
    .filter(({ enabled }) => enabled)
    .map(({ description, ...skill }) => ({ ...skill, description: description ?? '' }))
})

/** Codex doesn't know `/skill`: it takes the skill apart from the text, where it is called `$skill`. */
export const messageInput = Effect.fnUntraced(function* (
  server: AppServer,
  cwd: string,
  message: string,
  tell: (notice: string) => Effect.Effect<unknown>,
) {
  const text = (text: string) => ({ type: 'text', text, text_elements: [] })
  const name = /^\/(\S+)/.exec(message)?.[1]
  if (name === undefined) return [text(message)]
  const skills = yield* Effect.catchTag(listSkills(server, cwd), 'ProviderError', () =>
    // One with a slash is a path.
    Effect.as(
      name.includes('/') ? Effect.void : tell(`The skills could not be read, so /${name} was sent as plain text.`),
      [],
    ),
  )
  const skill = skills.find((skill) => skill.name === name)
  return skill ? [{ type: 'skill', name, path: skill.path }, text(`$${message.slice(1)}`)] : [text(message)]
})
