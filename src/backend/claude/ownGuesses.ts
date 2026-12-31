import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Option, Schema } from 'effect'
import type { Env } from '../LoginEnv.ts'

const decode = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ promptSuggestionEnabled: Schema.optionalKey(Schema.Unknown) })),
)

/** Whether the user's own Claude settings turn guesses of the next message off. The variable wins, as in Claude. */
export const hasGuessesOff = async (claudeHome: string, env: Env) => {
  const set = env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION?.trim().toLowerCase()
  if (set) return /^(0|false|no|off)$/.test(set)
  const settings = decode(await readFile(join(claudeHome, 'settings.json'), 'utf8').catch(() => ''))
  return Option.isSome(settings) && settings.value.promptSuggestionEnabled === false
}
