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

const AND = new Intl.ListFormat('en-GB')
/** As tried with 0.171.0. */
const MENTION = /\$([a-z][\w:-]*)/gi
/** The skills that Codex takes out of a text by itself, also where it is code. Of two with one name it takes neither. */
const mentionedIn = (text: string, skills: ReadonlyArray<{ readonly name: string }>) => {
  const mentions = new Set([...text.matchAll(MENTION)].map(([, name]) => name))
  const names = skills.map(({ name }) => name)
  return names.filter((name) => mentions.has(name) && names.indexOf(name) === names.lastIndexOf(name))
}

/** Codex doesn't know `/skill`: it takes the skill apart from the text, where it is called `$skill`. */
export const messageInput = Effect.fnUntraced(function* (
  server: AppServer,
  cwd: string,
  message: string,
  tell: (notice: string) => Effect.Effect<unknown>,
) {
  const text = (text: string) => ({ type: 'text', text, text_elements: [] })
  const name = /^\/(\S+)/.exec(message)?.[1]
  if (name === undefined && message.search(MENTION) === -1) return [text(message)]
  const skills = yield* Effect.catchTag(listSkills(server, cwd), 'ProviderError', () =>
    // One with a slash is a path.
    Effect.as(
      name === undefined || name.includes('/')
        ? Effect.void
        : tell(`The skills could not be read, so /${name} was sent as plain text.`),
      [],
    ),
  )
  const also = mentionedIn(message, skills).filter((it) => it !== name)
  if (also.length > 0) {
    const words = AND.format(also.map((it) => `$${it}`))
    yield* tell(
      `Codex also gets the skill${also.length > 1 ? 's' : ''} ${AND.format(also)}, because your message has ${words}.`,
    )
  }
  const skill = skills.find((skill) => skill.name === name)
  return skill ? [{ type: 'skill', name, path: skill.path }, text(`$${message.slice(1)}`)] : [text(message)]
})
