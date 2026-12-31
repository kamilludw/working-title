import { Effect, Option, Schema } from 'effect'
import { type Catalog, type Settings, UNSET } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'

interface Place {
  readonly name: string
  readonly url: string
  /** Tells how much a loaded model takes in. */
  readonly context: string
  /** What its models name as their owner, for a port that many programs use. */
  readonly owner?: string
}
/** Where they listen unless the user moved them. */
const RUNTIMES: ReadonlyArray<Place> = [
  { name: 'Ollama', url: 'http://127.0.0.1:11434', context: '/api/ps' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234', context: '/api/v0/models' },
  { name: 'Splash', url: 'http://127.0.0.1:8000', context: '/v1/models', owner: 'splash' },
]

const Models = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      owned_by: Schema.optionalKey(Schema.Unknown),
      reasoning: Schema.optionalKey(Schema.Unknown),
    }),
  ),
})
/** How long a model of Splash can think. */
const Reasoning = Schema.Struct({
  efforts: Schema.Array(Schema.String),
  default: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const Size = Schema.optionalKey(Schema.Number)
/** Splash has a list `models` too, without sizes, so `data` comes first. */
const Loaded = Schema.Union([
  Schema.Struct({ data: Schema.Array(Schema.Struct({ loaded_context_length: Size, context_length: Size })) }),
  Schema.Struct({ models: Schema.Array(Schema.Struct({ context_length: Size })) }),
])

/**
 * Runtimes cut off what doesn't fit without a word, and then the agent forgets its task. So when the size isn't known
 * yet, a small one makes Codex shorten the conversation itself, in time.
 */
const SMALL_CONTEXT = 32_768

const get = <A>(url: string, schema: Schema.Codec<A, unknown>) =>
  Effect.tryPromise(async (signal) => {
    const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(2000)]) })
    if (!response.ok) throw new Error(`${response.status}`)
    return Schema.decodeUnknownPromise(schema)(await response.json())
  })

export interface LocalModel {
  readonly id: string
  readonly efforts: ReadonlyArray<string>
  /** How long it thinks when nobody says. */
  readonly defaultEffort: string | null
}

export interface Runtime {
  readonly name: string
  readonly url: string
  /** Never empty. */
  readonly models: ReadonlyArray<LocalModel>
  /** In tokens. */
  readonly context: number
}

const decodeReasoning = Schema.decodeUnknownOption(Reasoning)
const modelOf = ({ id, reasoning }: (typeof Models.Type)['data'][number]): LocalModel => {
  const told = Option.getOrNull(decodeReasoning(reasoning))
  if (told === null || told.efforts.length === 0) return { id, efforts: [], defaultEffort: null }
  return { id, efforts: told.efforts, defaultEffort: told.default ?? null }
}

/** The first runtime with a model that can chat. */
export const findRuntime = Effect.fn('findRuntime')(function* (runtimes: ReadonlyArray<Place> = RUNTIMES) {
  let running: string | null = null
  for (const { context, name, owner, url } of runtimes) {
    const list = yield* Effect.orElseSucceed(get(`${url}/v1/models`, Models), () => null)
    const own = list?.data.filter(({ owned_by }) => owner === undefined || owned_by === owner)
    if (!own || (owner !== undefined && own.length === 0)) continue
    running ??= name
    const models = own.filter(({ id }) => !/embed/i.test(id)).map(modelOf)
    if (models.length === 0) continue
    const loaded = yield* Effect.orElseSucceed(get(`${url}${context}`, Loaded), () => null)
    const sizes =
      loaded === null
        ? []
        : 'models' in loaded
          ? loaded.models.map((model) => model.context_length)
          : loaded.data.map(
              (model) => model.loaded_context_length ?? (owner === undefined ? undefined : model.context_length),
            )
    const known = sizes.filter((size): size is number => size !== undefined && size > 0)
    return { name, url, models, context: Math.min(...(known.length === 0 ? [SMALL_CONTEXT] : known)) } satisfies Runtime
  }
  return yield* new ProviderError({
    message:
      running === null
        ? 'No local models found. Start Ollama, LM Studio or Splash, then try again.'
        : `${running} has no models yet. Download one there, then try again.`,
  })
})

export const catalogOf = ({ models }: Runtime): Catalog => ({
  models: models.map(({ defaultEffort, efforts, id }) => ({
    id,
    name: id,
    efforts,
    defaultEffort,
    speeds: [],
    defaultSpeed: 'default',
    ultracode: false,
  })),
  defaults: { ...UNSET, model: models[0]?.id ?? null },
})

/** With the level that the app shows. Without one, Codex takes that of the user's config, which is for OpenAI's models. */
export const withLevel = ({ models }: Runtime, settings: Settings): Settings => {
  const model = settings.model === null ? models[0] : models.find(({ id }) => id === settings.model)
  return { ...settings, effort: settings.effort ?? model?.defaultEffort ?? null }
}

/** Makes a conversation of Codex use the runtime instead of OpenAI. */
export const runtimeConfig = ({ context, name, url }: Runtime) => ({
  model_provider: 'local',
  model_providers: { local: { name, base_url: `${url}/v1`, wire_api: 'responses', requires_openai_auth: false } },
  model_context_window: context,
  // OpenAI's servers do the searching.
  web_search: 'disabled',
})
