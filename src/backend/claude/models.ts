import type { ModelInfo, Options, Query } from '@anthropic-ai/claude-agent-sdk/core'
import { Schema } from 'effect'
import { type Catalog, type Model, type Settings, UNSET } from '../../shared/domain.ts'
import { askClaude } from './ask.ts'
import type { Launcher } from './process.ts'

const STANDARD = 'standard'
const SPEEDS = [
  { id: STANDARD, name: 'Standard' },
  { id: 'fast', name: 'Fast' },
]
/** Reasons for "no fast mode" that say nothing about the account. */
const TEMPORARY = ['pending', 'network_error', 'unknown']

/** Settings the user never chose are left out, so that Claude keeps its own. */
export const flagSettings = ({ effort, model, speed, ultracode }: Settings) => ({
  ...(model !== null && { model }),
  // The levels come from Claude itself.
  ...(effort !== null && { effortLevel: effort as NonNullable<Options['effort']> }),
  ...(speed !== null && { fastMode: speed === 'fast' }),
  ...(ultracode !== null && { ultracode }),
})

/** What Claude would use right now. */
const Applied = Schema.Struct({
  applied: Schema.Struct({
    model: Schema.String,
    effort: Schema.NullOr(Schema.String),
    ultracode: Schema.Boolean,
    ultracodeAvailable: Schema.Boolean,
  }),
})
const decodeApplied = Schema.decodeUnknownPromise(Applied)

export const listModels = (options: Options, launcher: Launcher) =>
  askClaude(options, launcher, 'list its models', readCatalog)

const readCatalog = async (claude: Query, listed: ReadonlyArray<ModelInfo>): Promise<Catalog> => {
  // Missing from the SDK's types and docs, so do without it when it changes.
  const { getSettings } = claude as { getSettings?: () => Promise<unknown> }
  const applied = async () => {
    if (!getSettings) return null
    return getSettings
      .call(claude)
      .then(decodeApplied)
      .then(
        (result) => result.applied,
        () => null,
      )
  }

  const own = await applied()
  // Claude only says whether the account has fast mode after opting in, which can also change the model.
  await claude.applyFlagSettings({ fastMode: true })
  const { fast_mode_disabled_reason: reason } = await claude.reinitialize()
  const hasFastMode = reason === undefined || TEMPORARY.includes(reason)
  const models: Array<Model> = []
  for (const { displayName, resolvedModel, supportedEffortLevels = [], supportsFastMode, value } of listed) {
    // "Default" is one of the others under a second name.
    if (value === 'default' && listed.some((m) => m.value !== value && m.resolvedModel === resolvedModel)) continue
    await claude.applyFlagSettings({ model: value, effortLevel: null })
    const now = await applied()
    models.push({
      id: value,
      name: displayName,
      efforts: supportedEffortLevels,
      defaultEffort: now?.effort ?? null,
      speeds: supportsFastMode && hasFastMode ? SPEEDS : [],
      defaultSpeed: STANDARD,
      // The documented rule, for when Claude doesn't say.
      ultracode: now?.ultracodeAvailable ?? supportedEffortLevels.includes('xhigh'),
    })
  }
  if (!own) return { models, defaults: UNSET }
  const same = listed.find((m) => m.resolvedModel === own.model && models.some(({ id }) => id === m.value))
  const { effort, ultracode } = own
  return { models, defaults: { ...UNSET, model: same?.value ?? own.model, effort, ultracode } }
}
