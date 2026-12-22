import { Effect, Schema } from 'effect'
import { type Catalog, type Model, type Settings, UNSET } from '../../shared/domain.ts'
import type { AppServer } from './AppServer.ts'
import { requireSignIn } from './signIn.ts'

const ModelList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      model: Schema.String,
      displayName: Schema.String,
      supportedReasoningEfforts: Schema.Array(Schema.Struct({ reasoningEffort: Schema.String })),
      defaultReasoningEffort: Schema.String,
      serviceTiers: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
      defaultServiceTier: Schema.optionalKey(Schema.NullOr(Schema.String)),
      isDefault: Schema.Boolean,
    }),
  ),
  nextCursor: Schema.NullOr(Schema.String),
})

const Optional = Schema.optionalKey(Schema.NullOr(Schema.String))
const Config = Schema.Struct({
  config: Schema.Struct({ model: Optional, model_reasoning_effort: Optional, service_tier: Optional }),
})

/** Codex's own id for normal speed. Leaving the tier out keeps the last one. */
const NORMAL_SPEED = { id: 'default', name: 'Standard' }

export const listModels = Effect.fnUntraced(function* (server: AppServer, cwd: string) {
  yield* requireSignIn(server)
  const models: Array<Model> = []
  let preset: string | null = null
  let cursor: string | null = null
  do {
    const page: typeof ModelList.Type = yield* server.request('model/list', { cursor }, ModelList)
    for (const model of page.data) {
      if (model.isDefault) preset = model.model
      models.push({
        id: model.model,
        name: model.displayName,
        efforts: model.supportedReasoningEfforts.map((option) => option.reasoningEffort),
        defaultEffort: model.defaultReasoningEffort,
        speeds: model.serviceTiers.length === 0 ? [] : [NORMAL_SPEED, ...model.serviceTiers],
        defaultSpeed: model.defaultServiceTier ?? NORMAL_SPEED.id,
        ultracode: false,
      })
    }
    cursor = page.nextCursor
  } while (cursor !== null)

  const { config } = yield* server.request('config/read', { cwd, includeLayers: false }, Config)
  const model = config.model ?? preset
  // The config also takes a tier's name, such as "fast" for "priority".
  const tier = config.service_tier?.toLowerCase()
  const speed = models.flatMap((m) => m.speeds).find(({ id, name }) => id === tier || name.toLowerCase() === tier)
  return {
    models,
    defaults: {
      ...UNSET,
      model,
      effort: config.model_reasoning_effort ?? models.find(({ id }) => id === model)?.defaultEffort ?? null,
      speed: speed?.id ?? null,
    },
  } satisfies Catalog
})

/** Codex keeps these for later turns too, so they only have to be right when a turn starts. */
export const turnSettings = ({ effort, model, speed }: Settings) => ({
  ...(model !== null && { model }),
  ...(effort !== null && { effort }),
  ...(speed !== null && { serviceTier: speed }),
})
