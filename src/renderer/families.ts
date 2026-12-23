import type { Model } from '../shared/domain.ts'

/** "Opus 5.6" is version 5.6 of Opus, "GPT-6.3-Astra" version 6.3 of Astra. A name without a number has no version. */
const split = (name: string) => {
  // Local models have no set way to name versions: "qwen3.8:27b", "openai/gpt-oss-20b".
  if (/[:/]/.test(name)) return { family: name, version: null }
  const [, before = '', number, after = ''] = /^(.*?)[\s-]*(\d+(?:\.\d+)*)[\s-]*(.*)$/.exec(name) ?? []
  if (number === undefined) return { family: name, version: null }
  if (after !== '' && (before === '' || before === 'GPT')) return { family: after, version: number }
  return { family: before || name, version: `${number} ${after}`.trim() }
}

export interface Family {
  readonly name: string
  readonly versions: ReadonlyArray<{ readonly version: string | null; readonly model: Model }>
}

/** Most capable first. No agent reports this, so it follows how they describe their models. */
const ORDER = ['Fable', 'Opus', 'Sonnet', 'Haiku', 'Astra', 'Sol', 'Terra', 'Luna']
const rank = ({ name }: Family) => (ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length)

/** Versions, and families missing above, keep the order of the agent's own list, which has the newest first. */
export const families = (models: ReadonlyArray<Model>): ReadonlyArray<Family> =>
  [...Map.groupBy(models, (model) => split(model.name).family)]
    .map(([name, members]) => ({
      name,
      versions: members.map((model) => ({ version: split(model.name).version, model })),
    }))
    .sort((a, b) => rank(a) - rank(b))
