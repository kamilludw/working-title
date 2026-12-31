import { realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { Effect, Schema } from 'effect'
import { findClaudeSkills, findSkills } from '../claude/skills.ts'
import { agentsDir, whyCodexLacks } from '../context/sharedDocs.ts'
import type { AppServer } from './AppServer.ts'
import type { ThreadParams } from './config.ts'
import { each, eachOf } from './each.ts'

const SkillList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({ skills: Schema.Array(Schema.Unknown), errors: Schema.optionalKey(Schema.Unknown) }),
  ),
})
const CodexSkill = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.NullOr(Schema.String)),
  path: Schema.String,
  enabled: Schema.Boolean,
  /** `repo` for the project's. */
  scope: Schema.optionalKey(Schema.String),
})
/** Of a `SKILL.md` that Codex leaves out. */
const SkillError = Schema.Struct({ path: Schema.String, message: Schema.String })

const readSkills = Effect.fnUntraced(function* (server: AppServer, cwd: string, leavesOut: boolean) {
  // Reloaded, because the user may just have installed one.
  const { data } = yield* server.request('skills/list', { cwds: [cwd], forceReload: true }, SkillList)
  const skills = yield* eachOf(
    'skills',
    CodexSkill,
    data.flatMap(({ skills }) => skills),
  )
  const isTheirs = ({ scope }: typeof CodexSkill.Type) => leavesOut && scope === 'repo'
  return {
    skills: skills
      .filter((skill) => skill.enabled && !isTheirs(skill))
      .map(({ description, ...skill }) => ({ ...skill, description: description ?? '' })),
    /** The names of the project's, where those are left out. */
    theirs: skills.filter(isTheirs).map(({ name }) => name),
    errors: data.flatMap(({ errors }) => (Array.isArray(errors) ? each(SkillError, errors) : [])),
  }
})
export const listSkills = (server: AppServer, cwd: string, leavesOut: boolean) =>
  Effect.map(readSkills(server, cwd, leavesOut), ({ skills }) => skills)

/**
 * Keeps the project's skills from a conversation: Codex loads a repo's own also when told that it is `untrusted`. They are
 * switched off one by one, or a `$name` in a message would still bring one. A commit can add more at any time, so the
 * model gets no list at all, and the user names their own.
 */
export const withoutRepos = <Params extends ThreadParams>(server: AppServer, params: Params) =>
  listSkills(server, params.cwd, false).pipe(
    Effect.map((skills) => skills.filter(({ scope }) => scope === 'repo')),
    Effect.orElseSucceed(() => []),
    Effect.map((repos) => {
      const config = repos.map(({ path }) => ({ path, enabled: false }))
      return { ...params, config: { ...params.config, skills: { include_instructions: false, config } } }
    }),
  )

/** Which of these skills Codex can't read, in words. It names each by its real path. */
const refusalsOf = async (
  errors: ReadonlyArray<typeof SkillError.Type>,
  skills: ReadonlyArray<{ readonly name: string; readonly folder: string }>,
) => {
  const real = (path: string) => realpath(path).catch(() => path)
  const reasons = new Map(await Promise.all(errors.map(async (it) => [await real(it.path), it.message] as const)))
  const found = await Promise.all(
    skills.map(async ({ folder, name }) => {
      const reason = reasons.get(await real(join(folder, name, 'SKILL.md')))
      // The rest is about how the parser got there. Its lines count from the one after the first `---`.
      const text = `Codex can’t use the skill ${name}. It says of its header: ${reason?.split(', ')[0]}.`
      return reason === undefined ? [] : [{ folder, name, text }]
    }),
  )
  return found.flat()
}

/** What a new chat says of the shared skills and the project's that Codex can't read, unless Settings knows the reason. */
export const refusedSkills = Effect.fnUntraced(function* (server: AppServer, cwd: string, leavesOut: boolean) {
  const { errors } = yield* readSkills(server, cwd, leavesOut)
  if (errors.length === 0) return []
  return yield* Effect.promise(async () => {
    const from = leavesOut ? null : cwd
    const skills = [...(await findSkills(from, homedir())), ...(await findClaudeSkills(from, homedir(), false))]
    const told = (await refusalsOf(errors, skills)).map(async ({ folder, name, text }) => {
      const isShown = folder === join(agentsDir(), 'skills') && (await whyCodexLacks(join(folder, name)))
      return isShown ? [] : [text]
    })
    return (await Promise.all(told)).flat()
  })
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
  leavesOut: boolean,
  message: string,
  tell: (notice: string) => Effect.Effect<unknown>,
) {
  const text = (text: string) => ({ type: 'text', text, text_elements: [] })
  const name = /^\/(\S+)/.exec(message)?.[1]
  if (name === undefined && message.search(MENTION) === -1) return [text(message)]
  const { errors, skills, theirs } = yield* Effect.catchTag(readSkills(server, cwd, leavesOut), 'ProviderError', () =>
    // One with a slash is a path.
    Effect.as(
      name === undefined || name.includes('/')
        ? Effect.void
        : tell(`The skills could not be read, so /${name} was sent as plain text.`),
      { errors: [], skills: [], theirs: [] },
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
  if (!skill && errors.length > 0) {
    const from = leavesOut ? null : cwd
    const all = yield* Effect.promise(async () => [
      ...(await findSkills(from, homedir())),
      ...(await findClaudeSkills(from, homedir(), true)),
    ])
    const named = all.filter((it) => it.name === name)
    const [refused] = yield* Effect.promise(() => refusalsOf(errors, named))
    if (refused) yield* tell(`${refused.text} So /${name} was sent as plain text.`)
  }
  if (!skill && leavesOut && name !== undefined) {
    // Codex isn't told of the folders for Claude there.
    const claudes = yield* Effect.promise(() => findClaudeSkills(cwd, homedir(), false))
    if ([...theirs, ...claudes.map((it) => it.name)].includes(name))
      yield* tell(
        `The skill ${name} is the project’s, which Codex leaves out on this branch. /${name} was sent as plain text.`,
      )
  }
  return skill ? [{ type: 'skill', name, path: skill.path }, text(`$${message.slice(1)}`)] : [text(message)]
})
