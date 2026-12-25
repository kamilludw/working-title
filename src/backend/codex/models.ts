import { Effect, Schema } from 'effect'
import type { Catalog, Model, Settings } from '../../shared/domain.ts'
import type { AppServer } from './AppServer.ts'
import { eachOf } from './each.ts'
import { requireSignIn } from './signIn.ts'

const Optional = Schema.optionalKey(Schema.NullOr(Schema.String))
const list = <S extends Schema.Constraint>(schema: S) => Schema.optionalKey(Schema.NullOr(Schema.Array(schema)))
const ModelList = Schema.Struct({ data: Schema.Array(Schema.Unknown), nextCursor: Optional })
const CodexModel = Schema.Struct({
  model: Schema.String,
  displayName: Schema.String,
  supportedReasoningEfforts: list(Schema.Struct({ reasoningEffort: Schema.String })),
  defaultReasoningEffort: Optional,
  serviceTiers: list(Schema.Struct({ id: Schema.String, name: Schema.String })),
  defaultServiceTier: Optional,
  isDefault: Schema.optionalKey(Schema.Boolean),
})
const Config = Schema.Struct({
  config: Schema.Struct({ model: Optional, model_reasoning_effort: Optional, service_tier: Optional }),
})

/** Among the efforts, but it is what Claude calls Ultracode: as much thought as there is, and many subagents. */
const ULTRA = 'ultra'
/** With Ultracode, the chosen effort only counts again once that is off. */
export const effortOf = ({ effort, ultracode }: Settings) => (ultracode ? ULTRA : effort)

/** Codex's own id for normal speed. Leaving the tier out keeps the last one. */
const NORMAL_SPEED = { id: 'default', name: 'Standard' }

export const listModels = Effect.fnUntraced(function* (server: AppServer, cwd: string) {
  yield* requireSignIn(server)
  const models: Array<Model> = []
  let preset: string | null = null
  let cursor: string | null = null
  do {
    const page: typeof ModelList.Type = yield* server.request('model/list', { cursor }, ModelList)
    for (const model of yield* eachOf('models', CodexModel, page.data)) {
      const speeds = model.serviceTiers ?? []
      const efforts = (model.supportedReasoningEfforts ?? []).map((option) => option.reasoningEffort)
      if (model.isDefault) preset = model.model
      models.push({
        id: model.model,
        name: model.displayName,
        efforts: efforts.filter((effort) => effort !== ULTRA),
        defaultEffort: model.defaultReasoningEffort ?? null,
        speeds: speeds.length === 0 ? [] : [NORMAL_SPEED, ...speeds],
        defaultSpeed: model.defaultServiceTier ?? NORMAL_SPEED.id,
        ultracode: efforts.includes(ULTRA),
      })
    }
    cursor = page.nextCursor ?? null
  } while (cursor !== null)

  const { config } = yield* server.request('config/read', { cwd, includeLayers: false }, Config)
  const model = config.model ?? preset
  const own = models.find(({ id }) => id === model)
  const effort = config.model_reasoning_effort
  // The config also takes a tier's name, such as "fast" for "priority".
  const tier = config.service_tier?.toLowerCase()
  const speed = models.flatMap((m) => m.speeds).find(({ id, name }) => id === tier || name.toLowerCase() === tier)
  const defaults: Settings = {
    model,
    effort: (effort === ULTRA ? null : effort) ?? own?.defaultEffort ?? null,
    speed: speed?.id ?? null,
    ultracode: (effort === ULTRA && own?.ultracode) || null,
  }
  return { models, defaults } satisfies Catalog
})

/** Codex keeps these for later turns too, so they only have to be right when a turn starts. */
export const turnSettings = (settings: Settings) => {
  const { model, speed } = settings
  const effort = effortOf(settings)
  return {
    ...(model !== null && { model }),
    ...(effort !== null && { effort }),
    ...(speed !== null && { serviceTier: speed }),
  }
}
