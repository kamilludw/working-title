import { Effect, Schema } from 'effect'
import type { AppServer } from './AppServer.ts'

const SkillList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      skills: Schema.Array(
        Schema.Struct({
          name: Schema.String,
          description: Schema.String,
          path: Schema.String,
          enabled: Schema.Boolean,
        }),
      ),
    }),
  ),
})

export const listSkills = (server: AppServer, cwd: string) =>
  // Reloaded, because the user may just have installed one.
  server
    .request('skills/list', { cwds: [cwd], forceReload: true }, SkillList)
    .pipe(Effect.map(({ data }) => data.flatMap(({ skills }) => skills).filter(({ enabled }) => enabled)))

/** Codex doesn't know `/skill`: it takes the skill apart from the text, where it is called `$skill`. */
export const messageInput = Effect.fnUntraced(function* (server: AppServer, cwd: string, message: string) {
  const text = (text: string) => ({ type: 'text', text, text_elements: [] })
  const name = /^\/(\S+)/.exec(message)?.[1]
  if (name === undefined) return [text(message)]
  const skills = yield* Effect.orElseSucceed(listSkills(server, cwd), () => [])
  const skill = skills.find((skill) => skill.name === name)
  return skill ? [{ type: 'skill', name, path: skill.path }, text(`$${message.slice(1)}`)] : [text(message)]
})
