import { Effect, Schema } from 'effect'
import { type Catalog, type Model, type Settings, UNSET } from '../../shared/domain.ts'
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
      if (model.isDefault) preset = model.model
      models.push({
        id: model.model,
        name: model.displayName,
        efforts: (model.supportedReasoningEfforts ?? []).map((option) => option.reasoningEffort),
        defaultEffort: model.defaultReasoningEffort ?? null,
        speeds: speeds.length === 0 ? [] : [NORMAL_SPEED, ...speeds],
        defaultSpeed: model.defaultServiceTier ?? NORMAL_SPEED.id,
        ultracode: false,
      })
    }
    cursor = page.nextCursor ?? null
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
