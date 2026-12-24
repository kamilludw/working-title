import type { Options } from '@anthropic-ai/claude-agent-sdk/core'
import type { DraftRequest } from '../Driver.ts'
import { askClaude } from './ask.ts'
import { flagSettings } from './models.ts'
import type { Launcher } from './process.ts'
import { failureOf } from './translate.ts'

export const writeDraft = (
  options: Options & { readonly cwd: string },
  launcher: Launcher,
  { instructions, settings, text }: DraftRequest,
) => {
  const { effortLevel, model } = flagSettings(settings)
  return askClaude(
    {
      ...options,
      ...(model && { model }),
      ...(effortLevel && { effort: effortLevel }),
      systemPrompt: instructions,
      // Neither the user's instructions nor their plugins belong in this.
      settingSources: [],
      skills: [],
      tools: [],
      permissionMode: 'dontAsk',
      maxTurns: 1,
    },
    launcher,
    'write a draft',
    async (claude) => {
      for await (const message of claude) {
        if (message.type !== 'result') continue
        const failure = failureOf(message)
        if (failure !== null || message.subtype !== 'success') throw new Error(failure ?? 'It stopped early.')
        return message.result
      }
      throw new Error('It stopped early.')
    },
    text,
  )
}
