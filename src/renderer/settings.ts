import type { Catalog, Model, Provider, Settings } from '../shared/domain.ts'

/** Fills in what the user never chose with what the agent will use then. */
export const resolve = ({ defaults, models }: Catalog, settings: Settings, provider: Provider) => {
  const id = settings.model ?? defaults.model
  const model = models.find((m) => m.id === id)
  const preset = model?.speeds.find((speed) => speed.id === defaults.speed)?.id
  // Codex has Ultracode instead of an effort, so one that it is sent wins from its config.
  const mayBeUltra = model?.ultracode !== false && !(provider === 'codex' && settings.effort !== null)
  return {
    model,
    shown: {
      model: id,
      effort: settings.effort ?? (settings.model === null ? defaults.effort : null) ?? model?.defaultEffort ?? null,
      speed: settings.speed ?? preset ?? model?.defaultSpeed ?? null,
      ultracode: settings.ultracode ?? (mayBeUltra && defaults.ultracode === true),
    },
    /** What was chosen here, but isn't offered any more. */
    gone: {
      // Claude's "default" is left out of the list when it is one of the others, and still works.
      model: settings.model !== null && settings.model !== 'default' && models.length > 0 && model === undefined,
      effort: settings.effort !== null && model !== undefined && !model.efforts.includes(settings.effort),
    },
  }
}

/** Changes the model and keeps what the new one also has. */
export const withModel = (shown: Settings, model: Model): Settings => ({
  model: model.id,
  effort: shown.effort !== null && model.efforts.includes(shown.effort) ? shown.effort : model.defaultEffort,
  speed: model.speeds.find(({ id }) => id === shown.speed)?.id ?? model.defaultSpeed,
  ultracode: shown.ultracode === true && model.ultracode,
})
