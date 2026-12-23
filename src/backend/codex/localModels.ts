import { Effect, Schema } from 'effect'
import { type Catalog, UNSET } from '../../shared/domain.ts'
import { ProviderError } from '../Driver.ts'

/** Where they listen unless the user moved them. `context` tells how much a loaded model takes in. */
const RUNTIMES = [
  { name: 'Ollama', url: 'http://127.0.0.1:11434', context: '/api/ps' },
  { name: 'LM Studio', url: 'http://127.0.0.1:1234', context: '/api/v0/models' },
]

const Models = Schema.Struct({ data: Schema.Array(Schema.Struct({ id: Schema.String })) })
const Size = Schema.optionalKey(Schema.Number)
const Loaded = Schema.Union([
  Schema.Struct({ models: Schema.Array(Schema.Struct({ context_length: Size })) }),
  Schema.Struct({ data: Schema.Array(Schema.Struct({ loaded_context_length: Size })) }),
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

export interface Runtime {
  readonly name: string
  readonly url: string
  /** Never empty. */
  readonly models: ReadonlyArray<string>
  /** In tokens. */
  readonly context: number
}

/** The first runtime with a model that can chat. */
export const findRuntime = Effect.fn('findRuntime')(function* (
  runtimes: ReadonlyArray<{ readonly name: string; readonly url: string; readonly context: string }> = RUNTIMES,
) {
  let running: string | null = null
  for (const { context, name, url } of runtimes) {
    const list = yield* Effect.orElseSucceed(get(`${url}/v1/models`, Models), () => null)
    if (list === null) continue
    running ??= name
    const models = list.data.map(({ id }) => id).filter((id) => !/embed/i.test(id))
    if (models.length === 0) continue
    const loaded = yield* Effect.orElseSucceed(get(`${url}${context}`, Loaded), () => null)
    const sizes =
      loaded === null
        ? []
        : 'models' in loaded
          ? loaded.models.map((model) => model.context_length)
          : loaded.data.map((model) => model.loaded_context_length)
    const known = sizes.filter((size): size is number => size !== undefined && size > 0)
    return { name, url, models, context: Math.min(...(known.length === 0 ? [SMALL_CONTEXT] : known)) } satisfies Runtime
  }
  return yield* new ProviderError({
    message:
      running === null
        ? 'No local models found. Start Ollama or LM Studio, then try again.'
        : `${running} has no models yet. Download one there, then try again.`,
  })
})

export const catalogOf = ({ models }: Runtime): Catalog => ({
  models: models.map((id) => ({
    id,
    name: id,
    efforts: [],
    defaultEffort: null,
    speeds: [],
    defaultSpeed: 'default',
    ultracode: false,
  })),
  defaults: { ...UNSET, model: models[0] ?? null },
})

/** Makes a conversation of Codex use the runtime instead of OpenAI. */
export const runtimeConfig = ({ context, name, url }: Runtime) => ({
  model_provider: 'local',
  model_providers: { local: { name, base_url: `${url}/v1`, wire_api: 'responses', requires_openai_auth: false } },
  model_context_window: context,
  // OpenAI's servers do the searching.
  web_search: 'disabled',
})
